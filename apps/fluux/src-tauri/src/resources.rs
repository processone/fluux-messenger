//! `[Resources]` memory lines for the log file.
//!
//! Slowness reports on Linux and Windows usually lack the one fact that explains them: the machine
//! was out of memory. A line at start, every ten minutes, and beside a slow line from the webview
//! (at most one a minute) records this process's resident memory, the webview's processes, the
//! system's available memory, and the swap or page file in use.
//!
//! Everything is read from `/proc` (Linux) or the Win32 APIs (Windows), off the UI thread. A
//! reading that fails produces no line: a diagnostic must never be a source of errors. Only Linux
//! and Windows builds compile this module.

use std::collections::HashMap;
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const SAMPLE_EVERY: Duration = Duration::from_secs(10 * 60);
/// Least spacing of a sample asked for by a slow line.
const SLOW_LINE_SPACING: Duration = Duration::from_secs(60);
/// Webview lines that report slowness, as the frontend writes them.
const SLOW_LINES: [&str; 4] = ["[ScrollGesture]", "[LongFrame]", "[SlowStage]", "[MainThreadStall]"];

/// One reading, in kibibytes. A field the platform cannot give is `None` and is left out of the line.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct MemorySnapshot {
    pub process_rss_kib: Option<u64>,
    /// Linux only.
    pub process_swap_kib: Option<u64>,
    /// Name and resident memory of each webview process descended from this one.
    pub web_processes: Vec<(String, u64)>,
    pub system_total_kib: Option<u64>,
    pub system_available_kib: Option<u64>,
    /// Swap (Linux) or page file (Windows).
    pub swap_total_kib: Option<u64>,
    pub swap_used_kib: Option<u64>,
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
    parts.push(format!("webProcesses={}", s.web_processes.len()));
    if !s.web_processes.is_empty() {
        let mut names: Vec<&str> = s.web_processes.iter().map(|(name, _)| name.as_str()).collect();
        names.sort_unstable();
        names.dedup();
        parts.push(format!("webProcessNames={}", names.join(",")));
        push(&mut parts, "webProcessesRss", Some(s.web_processes.iter().map(|(_, rss)| rss).sum()));
    }
    push(&mut parts, "systemTotal", s.system_total_kib);
    push(&mut parts, "systemAvailable", s.system_available_kib);
    push(&mut parts, "swapTotal", s.swap_total_kib);
    push(&mut parts, "swapUsed", s.swap_used_kib);
    format!("[Resources] {}", parts.join(" "))
}

/// The processes below `root`, given each process's parent.
fn descendants(parent_of: &HashMap<u32, u32>, root: u32) -> Vec<u32> {
    parent_of
        .keys()
        .copied()
        .filter(|&pid| {
            let mut current = pid;
            // A torn read could make the chain loop, so the walk is bounded.
            for _ in 0..64 {
                match parent_of.get(&current) {
                    Some(&p) if p == root => return true,
                    Some(&p) if p > 1 => current = p,
                    _ => return false,
                }
            }
            false
        })
        .collect()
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
/// Command name and parent process id from `/proc/<pid>/stat`. The name is parenthesised and may
/// itself contain spaces and parentheses, so it ends at the LAST `)`.
fn name_and_parent(stat: &str) -> Option<(&str, u32)> {
    let end = stat.rfind(')')?;
    let name = &stat[stat.find('(')? + 1..end];
    let parent = stat[end + 1..].split_whitespace().nth(1)?.parse().ok()?;
    Some((name, parent))
}

#[cfg(any(target_os = "linux", test))]
pub fn read_proc_snapshot(proc_root: &std::path::Path, own_pid: u32) -> Option<MemorySnapshot> {
    use std::fs;

    let status = fs::read_to_string(proc_root.join(own_pid.to_string()).join("status")).ok()?;
    let meminfo = fs::read_to_string(proc_root.join("meminfo")).ok()?;

    let mut parent_of: HashMap<u32, u32> = HashMap::new();
    let mut name_of: HashMap<u32, String> = HashMap::new();
    if let Ok(entries) = fs::read_dir(proc_root) {
        for entry in entries.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else {
                continue;
            };
            let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            if let Some((name, parent)) = name_and_parent(&stat) {
                parent_of.insert(pid, parent);
                // WebKitGTK's helpers are WebKitWebProcess, WebKitNetworkProcess and the like,
                // which the kernel truncates to 15 characters.
                if name.starts_with("WebKit") {
                    name_of.insert(pid, name.to_string());
                }
            }
        }
    }
    // A process that exits between listing and reading simply drops out.
    let web_processes = descendants(&parent_of, own_pid)
        .into_iter()
        .filter_map(|pid| {
            let name = name_of.get(&pid)?.clone();
            let status = fs::read_to_string(proc_root.join(pid.to_string()).join("status")).ok()?;
            Some((name, kib_field(&status, "VmRSS")?))
        })
        .collect();

    let swap_total = kib_field(&meminfo, "SwapTotal");
    Some(MemorySnapshot {
        process_rss_kib: kib_field(&status, "VmRSS"),
        process_swap_kib: kib_field(&status, "VmSwap"),
        web_processes,
        system_total_kib: kib_field(&meminfo, "MemTotal"),
        system_available_kib: kib_field(&meminfo, "MemAvailable"),
        swap_total_kib: swap_total,
        swap_used_kib: swap_total
            .zip(kib_field(&meminfo, "SwapFree"))
            .map(|(total, free)| total.saturating_sub(free)),
    })
}

#[cfg(target_os = "linux")]
fn read_snapshot() -> Option<MemorySnapshot> {
    read_proc_snapshot(std::path::Path::new("/proc"), std::process::id())
}

#[cfg(target_os = "windows")]
fn working_set_kib(process: windows::Win32::Foundation::HANDLE) -> Option<u64> {
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};

    let mut counters = PROCESS_MEMORY_COUNTERS::default();
    let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    // SAFETY: the struct is valid for writes of its declared size and outlives the call.
    unsafe { GetProcessMemoryInfo(process, &mut counters, size).ok()? };
    Some(counters.WorkingSetSize as u64 / 1024)
}

/// The WebView2 processes descended from this one, with their working sets.
#[cfg(target_os = "windows")]
fn webview_processes() -> Vec<(String, u64)> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    const WEBVIEW_EXE: &str = "msedgewebview2.exe";
    let mut parent_of = HashMap::new();
    let mut webviews = Vec::new();
    // SAFETY: `entry` is valid for writes of its declared size; the snapshot handle is closed once.
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return Vec::new();
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            parent_of.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            let length = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
            if String::from_utf16_lossy(&entry.szExeFile[..length]).eq_ignore_ascii_case(WEBVIEW_EXE) {
                webviews.push(entry.th32ProcessID);
            }
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
    }
    descendants(&parent_of, std::process::id())
        .into_iter()
        .filter(|pid| webviews.contains(pid))
        .filter_map(|pid| {
            // SAFETY: the handle is used only while open and closed once.
            unsafe {
                let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
                let rss = working_set_kib(process);
                let _ = CloseHandle(process);
                Some((WEBVIEW_EXE.to_string(), rss?))
            }
        })
        .collect()
}

/// Size and use of all page files, in KiB. `GlobalMemoryStatusEx` reports commit limits, which
/// do not say how much of a page file is in use.
#[cfg(target_os = "windows")]
fn page_file_kib() -> Option<(u64, u64)> {
    use windows::core::{BOOL, PCWSTR};
    use windows::Win32::System::ProcessStatus::{EnumPageFilesW, ENUM_PAGE_FILE_INFORMATION};
    use windows::Win32::System::SystemInformation::{GetSystemInfo, SYSTEM_INFO};

    unsafe extern "system" fn add(
        context: *mut core::ffi::c_void,
        info: *mut ENUM_PAGE_FILE_INFORMATION,
        _name: PCWSTR,
    ) -> BOOL {
        // SAFETY: `context` is the `(u64, u64)` passed below; `info` is valid during the call.
        unsafe {
            let totals = &mut *context.cast::<(u64, u64)>();
            totals.0 += (*info).TotalSize as u64;
            totals.1 += (*info).TotalInUse as u64;
        }
        true.into()
    }

    let mut pages = (0u64, 0u64);
    let mut system = SYSTEM_INFO::default();
    // SAFETY: both out-values outlive their calls, and the callback runs only inside the call.
    unsafe {
        EnumPageFilesW(Some(add), (&mut pages as *mut (u64, u64)).cast()).ok()?;
        GetSystemInfo(&mut system);
    }
    let page_kib = u64::from(system.dwPageSize) / 1024;
    Some((pages.0 * page_kib, pages.1 * page_kib))
}

#[cfg(target_os = "windows")]
fn read_snapshot() -> Option<MemorySnapshot> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::GetCurrentProcess;

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: the struct is valid for writes of its declared size and outlives the call.
    unsafe { GlobalMemoryStatusEx(&mut status).ok()? };
    let page_file = page_file_kib();
    // SAFETY: the pseudo-handle of the current process needs no closing.
    let process_rss_kib = working_set_kib(unsafe { GetCurrentProcess() });
    Some(MemorySnapshot {
        process_rss_kib,
        process_swap_kib: None,
        web_processes: webview_processes(),
        system_total_kib: Some(status.ullTotalPhys / 1024),
        system_available_kib: Some(status.ullAvailPhys / 1024),
        swap_total_kib: page_file.map(|(total, _)| total),
        swap_used_kib: page_file.map(|(_, used)| used),
    })
}

static SLOW_LINE: OnceLock<SyncSender<()>> = OnceLock::new();

fn is_slow_line(message: &str) -> bool {
    SLOW_LINES.iter().any(|prefix| message.starts_with(prefix))
}

fn slow_line_samples(since_last: Duration) -> bool {
    since_last >= SLOW_LINE_SPACING
}

/// Ask for a reading beside a slow line. Never blocks the caller.
pub fn note_webview_line(message: &str) {
    if is_slow_line(message) {
        if let Some(sender) = SLOW_LINE.get() {
            let _ = sender.try_send(());
        }
    }
}

/// Write a `[Resources]` line now and then for the life of the process.
pub fn start_logging() {
    let (sender, slow_lines) = sync_channel(1);
    if SLOW_LINE.set(sender).is_err() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("resources-log".into())
        .spawn(move || loop {
            if let Some(snapshot) = read_snapshot() {
                tracing::info!(target: "fluux::resources", "{}", format_resources_line(&snapshot));
            }
            let sampled = Instant::now();
            loop {
                match slow_lines.recv_timeout(SAMPLE_EVERY.saturating_sub(sampled.elapsed())) {
                    Ok(()) if !slow_line_samples(sampled.elapsed()) => continue,
                    Ok(()) | Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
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
    fn the_command_name_may_hold_spaces_and_parentheses() {
        let stat = "4242 (Web Content (sandbox)) S 1717 4242 4242 0 -1 4194560";
        assert_eq!(name_and_parent(stat), Some(("Web Content (sandbox)", 1717)));
    }

    #[test]
    fn snapshot_names_the_webkit_descendants_and_reads_system_memory_from_a_proc_tree() {
        let dir = tempfile_dir("proc-tree");
        let write = |rel: &str, body: &str| {
            let path = dir.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        };
        write("meminfo", "MemTotal:       16000000 kB\nMemAvailable:    3000000 kB\nSwapTotal:       4000000 kB\nSwapFree:        1000000 kB\n");
        write("100/status", "VmRSS:\t  200000 kB\nVmSwap:\t   10000 kB\n");
        write("100/stat", "100 (fluux) S 1 100 100 0");
        // WebKit child and grandchild count; a helper of another kind and an unrelated WebKit do not.
        write("101/status", "VmRSS:\t  300000 kB\n");
        write("101/stat", "101 (WebKitWebProces) S 100 100 100 0");
        write("102/status", "VmRSS:\t   50000 kB\n");
        write("102/stat", "102 (WebKitNetworkPr) S 101 100 100 0");
        write("103/status", "VmRSS:\t   70000 kB\n");
        write("103/stat", "103 (gst-plugin-scan) S 100 100 100 0");
        write("200/status", "VmRSS:\t  999999 kB\n");
        write("200/stat", "200 (WebKitWebProces) S 1 200 200 0");

        let snapshot = read_proc_snapshot(&dir, 100).unwrap();
        assert_eq!(snapshot.process_swap_kib, Some(10000));
        assert_eq!(snapshot.web_processes.len(), 2);
        assert_eq!(snapshot.swap_used_kib, Some(3000000));
        assert_eq!(
            format_resources_line(&snapshot),
            "[Resources] processRss=195MiB processSwap=9MiB webProcesses=2 webProcessNames=WebKitNetworkPr,WebKitWebProces webProcessesRss=341MiB systemTotal=15625MiB systemAvailable=2929MiB swapTotal=3906MiB swapUsed=2929MiB"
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

    #[test]
    fn a_slow_line_asks_for_a_reading_at_most_once_a_minute() {
        assert!(is_slow_line("[ScrollGesture] durationMs=400"));
        assert!(is_slow_line("[MainThreadStall] main thread blocked"));
        assert!(!is_slow_line("[ScrollSummary] gestures=3"));
        assert!(!slow_line_samples(Duration::from_secs(59)));
        assert!(slow_line_samples(Duration::from_secs(60)));
    }

    fn tempfile_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fluux-resources-{name}-{}", std::process::id()));
        fs::remove_dir_all(&dir).ok();
        fs::create_dir_all(&dir).unwrap();
        dir
    }
}
