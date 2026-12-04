//! `[Resources]` memory lines for the log file.
//!
//! Slowness reports on Linux and Windows usually lack the one fact that explains them: the machine
//! was out of memory. A line every five minutes records this process's resident memory, the web
//! engine's helper processes (Linux; Windows reports this process only), and the system's available memory and swap, so a log read
//! later shows whether the system was paging.
//!
//! Everything is read from `/proc` (Linux) or the Win32 memory APIs (Windows). A reading that
//! fails produces no line: a diagnostic must never be a source of errors. Only Linux and Windows
//! builds compile this module.

use std::time::Duration;

/// Delay before the first line, so startup work is not competing with the read.
const FIRST_SAMPLE_AFTER: Duration = Duration::from_secs(30);
/// Spacing of later lines.
const SAMPLE_EVERY: Duration = Duration::from_secs(5 * 60);

/// One reading, in kibibytes. A field the platform cannot give is `None` and is left out of the line.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct MemorySnapshot {
    pub process_rss_kib: Option<u64>,
    /// Linux only.
    pub process_swap_kib: Option<u64>,
    /// Windows only: committed private memory, resident or not. It is not an amount swapped out.
    pub process_private_kib: Option<u64>,
    /// Resident memory of this process's descendants: the web engine's renderer and network processes.
    pub children_rss_kib: Option<u64>,
    pub children_count: Option<usize>,
    pub system_total_kib: Option<u64>,
    pub system_available_kib: Option<u64>,
    pub swap_total_kib: Option<u64>,
    pub swap_free_kib: Option<u64>,
}

fn mib(kib: u64) -> u64 {
    kib / 1024
}

pub fn format_resources_line(s: &MemorySnapshot) -> String {
    let mut parts: Vec<String> = Vec::new();
    fn push(parts: &mut Vec<String>, name: &str, value: Option<u64>) {
        if let Some(kib) = value {
            parts.push(format!("{name}={}MiB", mib(kib)));
        }
    }
    push(&mut parts, "processRss", s.process_rss_kib);
    push(&mut parts, "processSwap", s.process_swap_kib);
    push(&mut parts, "processPrivate", s.process_private_kib);
    push(&mut parts, "webProcessesRss", s.children_rss_kib);
    if let Some(count) = s.children_count {
        parts.push(format!("webProcesses={count}"));
    }
    push(&mut parts, "systemTotal", s.system_total_kib);
    push(&mut parts, "systemAvailable", s.system_available_kib);
    push(&mut parts, "swapTotal", s.swap_total_kib);
    push(&mut parts, "swapFree", s.swap_free_kib);
    format!("[Resources] {}", parts.join(" "))
}

#[cfg(any(target_os = "linux", test))]
/// Value of a `Key:   123 kB` line in `/proc/<pid>/status` or `/proc/meminfo`.
fn kib_field(text: &str, key: &str) -> Option<u64> {
    text.lines().find_map(|line| {
        let rest = line.strip_prefix(key)?.strip_prefix(':')?;
        rest.split_whitespace().next()?.parse().ok()
    })
}

#[cfg(any(target_os = "linux", test))]
/// Parent process id from `/proc/<pid>/stat`. The command name is parenthesised and may itself
/// contain spaces and parentheses, so fields are counted after the LAST `)`.
fn parent_pid(stat: &str) -> Option<u32> {
    let after = &stat[stat.rfind(')')? + 1..];
    after.split_whitespace().nth(1)?.parse().ok()
}

#[cfg(any(target_os = "linux", test))]
pub fn read_proc_snapshot(proc_root: &std::path::Path, own_pid: u32) -> Option<MemorySnapshot> {
    use std::collections::HashMap;
    use std::fs;

    let status = fs::read_to_string(proc_root.join(own_pid.to_string()).join("status")).ok()?;
    let meminfo = fs::read_to_string(proc_root.join("meminfo")).ok()?;

    let mut parent_of: HashMap<u32, u32> = HashMap::new();
    if let Ok(entries) = fs::read_dir(proc_root) {
        for entry in entries.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else {
                continue;
            };
            if let Some(ppid) = fs::read_to_string(entry.path().join("stat"))
                .ok()
                .and_then(|stat| parent_pid(&stat))
            {
                parent_of.insert(pid, ppid);
            }
        }
    }
    // A process that exits between listing and reading simply drops out of the sum.
    let descendants: Vec<u32> = parent_of
        .keys()
        .copied()
        .filter(|&pid| {
            let mut current = pid;
            // A pid chain cannot loop, but bound the walk so a torn read cannot hang the thread.
            for _ in 0..64 {
                match parent_of.get(&current) {
                    Some(&p) if p == own_pid => return true,
                    Some(&p) if p > 1 => current = p,
                    _ => return false,
                }
            }
            false
        })
        .collect();
    let mut children_rss = 0u64;
    let mut counted = 0usize;
    for pid in descendants {
        if let Some(rss) = fs::read_to_string(proc_root.join(pid.to_string()).join("status"))
            .ok()
            .and_then(|text| kib_field(&text, "VmRSS"))
        {
            children_rss += rss;
            counted += 1;
        }
    }

    Some(MemorySnapshot {
        process_rss_kib: kib_field(&status, "VmRSS"),
        process_swap_kib: kib_field(&status, "VmSwap"),
        process_private_kib: None,
        children_rss_kib: Some(children_rss),
        children_count: Some(counted),
        system_total_kib: kib_field(&meminfo, "MemTotal"),
        system_available_kib: kib_field(&meminfo, "MemAvailable"),
        swap_total_kib: kib_field(&meminfo, "SwapTotal"),
        swap_free_kib: kib_field(&meminfo, "SwapFree"),
    })
}

#[cfg(target_os = "windows")]
fn read_snapshot() -> Option<MemorySnapshot> {
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::GetCurrentProcess;

    let mut counters = PROCESS_MEMORY_COUNTERS_EX::default();
    counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    let mut status = MEMORYSTATUSEX::default();
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    // SAFETY: both structs are valid for writes of their declared size and outlive the calls.
    unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
            counters.cb,
        )
        .ok()?;
        GlobalMemoryStatusEx(&mut status).ok()?;
    }
    Some(MemorySnapshot {
        process_rss_kib: Some(counters.WorkingSetSize as u64 / 1024),
        process_swap_kib: None,
        process_private_kib: Some(counters.PrivateUsage as u64 / 1024),
        children_rss_kib: None,
        children_count: None,
        system_total_kib: Some(status.ullTotalPhys / 1024),
        system_available_kib: Some(status.ullAvailPhys / 1024),
        swap_total_kib: Some(status.ullTotalPageFile.saturating_sub(status.ullTotalPhys) / 1024),
        swap_free_kib: Some(status.ullAvailPageFile.saturating_sub(status.ullAvailPhys) / 1024),
    })
}

#[cfg(target_os = "linux")]
fn read_snapshot() -> Option<MemorySnapshot> {
    read_proc_snapshot(std::path::Path::new("/proc"), std::process::id())
}

/// Write a `[Resources]` line now and then for the life of the process.
pub fn start_logging() {
    let _ = std::thread::Builder::new()
        .name("resources-log".into())
        .spawn(|| {
            std::thread::sleep(FIRST_SAMPLE_AFTER);
            loop {
                if let Some(snapshot) = read_snapshot() {
                    tracing::info!(target: "fluux::resources", "{}", format_resources_line(&snapshot));
                }
                std::thread::sleep(SAMPLE_EVERY);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reads_status_fields_from_a_real_proc_status_excerpt() {
        let status = "Name:\tfluux\nVmPeak:\t 2000000 kB\nVmRSS:\t  412344 kB\nVmSwap:\t   20480 kB\nThreads:\t24\n";
        assert_eq!(kib_field(status, "VmRSS"), Some(412344));
        assert_eq!(kib_field(status, "VmSwap"), Some(20480));
        assert_eq!(kib_field(status, "VmHWM"), None);
        // A key that merely starts with the wanted name must not match.
        assert_eq!(kib_field("VmRSSExtra:\t5 kB\n", "VmRSS"), None);
    }

    #[test]
    fn parent_pid_survives_a_command_name_with_spaces_and_parentheses() {
        let stat = "4242 (Web Content (sandbox)) S 1717 4242 4242 0 -1 4194560";
        assert_eq!(parent_pid(stat), Some(1717));
    }

    #[test]
    fn snapshot_sums_descendants_and_reads_system_memory_from_a_proc_tree() {
        let dir = tempfile_dir("proc-tree");
        let write = |rel: &str, body: &str| {
            let path = dir.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        };
        write("meminfo", "MemTotal:       16000000 kB\nMemAvailable:    3000000 kB\nSwapTotal:       4000000 kB\nSwapFree:        1000000 kB\n");
        write("100/status", "VmRSS:\t  200000 kB\nVmSwap:\t   10000 kB\n");
        write("100/stat", "100 (fluux) S 1 100 100 0");
        // Child and grandchild count; an unrelated process does not.
        write("101/status", "VmRSS:\t  300000 kB\n");
        write("101/stat", "101 (WebKitWebProcess) S 100 100 100 0");
        write("102/status", "VmRSS:\t   50000 kB\n");
        write("102/stat", "102 (helper (x)) S 101 100 100 0");
        write("200/status", "VmRSS:\t  999999 kB\n");
        write("200/stat", "200 (other) S 1 200 200 0");

        let snapshot = read_proc_snapshot(&dir, 100).unwrap();
        assert_eq!(snapshot.process_rss_kib, Some(200000));
        assert_eq!(snapshot.process_swap_kib, Some(10000));
        assert_eq!(snapshot.children_rss_kib, Some(350000));
        assert_eq!(snapshot.children_count, Some(2));
        assert_eq!(snapshot.system_available_kib, Some(3000000));
        assert_eq!(
            format_resources_line(&snapshot),
            "[Resources] processRss=195MiB processSwap=9MiB webProcessesRss=341MiB webProcesses=2 systemTotal=15625MiB systemAvailable=2929MiB swapTotal=3906MiB swapFree=976MiB"
        );
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn an_unreadable_proc_gives_no_snapshot_instead_of_an_error() {
        assert_eq!(read_proc_snapshot(std::path::Path::new("/nonexistent-proc"), 1), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_real_proc_of_this_test_process_reports_resident_memory_and_system_memory() {
        let snapshot = read_snapshot().expect("/proc is readable on Linux");
        assert!(snapshot.process_rss_kib.unwrap() > 0);
        assert!(snapshot.system_total_kib.unwrap() >= snapshot.system_available_kib.unwrap());
    }

    fn tempfile_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fluux-resources-{name}-{}", std::process::id()));
        fs::remove_dir_all(&dir).ok();
        fs::create_dir_all(&dir).unwrap();
        dir
    }
}
