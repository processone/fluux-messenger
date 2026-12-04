//! Support diagnostics: the one `[Environment]` line written to `fluux.log` at
//! each desktop start, and the "Save diagnostics…" export that bundles that line
//! with the last seven days of the log, chat addresses replaced.
//!
//! Nothing here uploads: the export is written to a file the person picks.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

/// Days of `fluux.YYYY-MM-DD.log` included in an export, today counted.
pub const EXPORT_DAYS: i64 = 7;
/// A single day's log is cut to its newest bytes beyond this size so one
/// runaway file cannot make the export unmanageable.
const MAX_DAY_BYTES: usize = 16 * 1024 * 1024;

/// Facts only the native side can read.
#[derive(Debug, Clone, Default)]
pub struct NativeFacts {
    pub version: String,
    pub commit: String,
    pub package: String,
    pub os: String,
    pub arch: String,
    pub processors: Option<usize>,
    pub memory_mib: Option<u64>,
    pub webview: Option<String>,
    pub session: Option<String>,
    pub graphics: Vec<(String, String)>,
}

/// Facts the webview reports once it has loaded; each value is already text.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebFacts {
    pub pixel_ratio: Option<String>,
    pub window: Option<String>,
    pub displays: Option<u32>,
    pub webgl: Option<String>,
    pub virtualization: Option<String>,
    pub stores: Option<String>,
}

/// Quote a value when it holds a space or a quote, so the line stays one
/// `key=value` pair per field.
fn field(key: &str, value: &str) -> String {
    let clean: String = value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if clean.is_empty() || clean.contains(' ') || clean.contains('"') {
        format!("{key}=\"{}\"", clean.replace('"', "'"))
    } else {
        format!("{key}={clean}")
    }
}

pub fn format_environment_line(native: &NativeFacts, web: Option<&WebFacts>) -> String {
    let mut parts = vec![
        "[Environment]".to_string(),
        field("app", &native.version),
        field("commit", &native.commit),
        field("package", &native.package),
        field("os", &native.os),
        field("arch", &native.arch),
        field(
            "processors",
            &native
                .processors
                .map_or("unknown".into(), |n| n.to_string()),
        ),
        field(
            "memory_mib",
            &native
                .memory_mib
                .map_or("unknown".into(), |n| n.to_string()),
        ),
        field("webview", native.webview.as_deref().unwrap_or("unknown")),
    ];
    if let Some(session) = &native.session {
        parts.push(field("session", session));
    }
    if !native.graphics.is_empty() {
        let flags: Vec<String> = native
            .graphics
            .iter()
            .map(|(k, v)| format!("{k}:{v}"))
            .collect();
        parts.push(field("graphics", &flags.join(",")));
    }
    if let Some(web) = web {
        if let Some(v) = &web.displays {
            parts.push(field("displays", &v.to_string()));
        }
        if let Some(v) = &web.pixel_ratio {
            parts.push(field("pixel_ratio", v));
        }
        if let Some(v) = &web.window {
            parts.push(field("window", v));
        }
        if let Some(v) = &web.webgl {
            parts.push(field("webgl", v));
        }
        if let Some(v) = &web.virtualization {
            parts.push(field("virtualization", v));
        }
        if let Some(v) = &web.stores {
            parts.push(field("stores", v));
        }
    }
    parts.join(" ")
}

/// How this copy of Fluux was installed, from what the launcher exposes.
pub fn package_kind() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("APPIMAGE").is_some() {
            return "appimage";
        }
        if std::env::var_os("FLATPAK_ID").is_some() || Path::new("/.flatpak-info").exists() {
            return "flatpak";
        }
        if std::env::var_os("SNAP").is_some() {
            return "snap";
        }
        "system"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(target_os = "macos")]
    {
        "app-bundle"
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        "other"
    }
}

#[cfg(target_os = "linux")]
fn os_build() -> String {
    let kernel = std::fs::read_to_string("/proc/sys/kernel/osrelease")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let distro = std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|text| parse_os_release_name(&text))
        .unwrap_or_else(|| "Linux".to_string());
    format!("{distro} kernel {kernel}")
}

#[cfg(not(target_os = "linux"))]
fn os_build() -> String {
    format!(
        "{} {}",
        tauri_plugin_os::platform(),
        tauri_plugin_os::version()
    )
}

#[cfg(any(target_os = "linux", test))]
fn parse_os_release_name(text: &str) -> Option<String> {
    text.lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))
        .map(|v| v.trim().trim_matches('"').to_string())
        .filter(|v| !v.is_empty())
}

#[cfg(any(target_os = "linux", test))]
fn parse_meminfo_total_mib(text: &str) -> Option<u64> {
    let kib: u64 = text
        .lines()
        .find_map(|line| line.strip_prefix("MemTotal:"))?
        .trim()
        .trim_end_matches("kB")
        .trim()
        .parse()
        .ok()?;
    Some(kib / 1024)
}

fn total_memory_mib() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        return parse_meminfo_total_mib(&std::fs::read_to_string("/proc/meminfo").ok()?);
    }
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut status = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        // SAFETY: `status` is a live MEMORYSTATUSEX with dwLength set, as the API requires.
        return unsafe { GlobalMemoryStatusEx(&mut status) }
            .ok()
            .map(|_| status.ullTotalPhys / (1024 * 1024));
    }
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("sysctl")
            .args(["-n", "hw.memsize"])
            .output()
            .ok()?;
        let bytes: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
        return Some(bytes / (1024 * 1024));
    }
    #[allow(unreachable_code)]
    None
}

/// Display server and graphics switches that change how the webview paints.
#[cfg(target_os = "linux")]
fn linux_session_and_graphics() -> (Option<String>, Vec<(String, String)>) {
    let get = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let session = linux_session_kind(
        get("XDG_SESSION_TYPE").as_deref(),
        get("WAYLAND_DISPLAY").is_some(),
        get("DISPLAY").is_some(),
        get("GDK_BACKEND").as_deref(),
    );
    let graphics = [
        "GDK_BACKEND",
        "GDK_SCALE",
        "WEBKIT_DISABLE_DMABUF_RENDERER",
        "WEBKIT_DISABLE_COMPOSITING_MODE",
        "WEBKIT_FORCE_SANDBOX",
        "LIBGL_ALWAYS_SOFTWARE",
        "FLUUX_DISABLE_GPU",
    ]
    .iter()
    .filter_map(|name| get(name).map(|v| (name.to_string(), v)))
    .collect();
    (Some(session), graphics)
}

/// `GDK_BACKEND` wins because it decides which display server GTK opens;
/// the session type only says which one the desktop runs.
#[cfg(any(target_os = "linux", test))]
fn linux_session_kind(
    session_type: Option<&str>,
    has_wayland_display: bool,
    has_x_display: bool,
    gdk_backend: Option<&str>,
) -> String {
    let session = match session_type {
        Some(s) => s.to_string(),
        None if has_wayland_display => "wayland".into(),
        None if has_x_display => "x11".into(),
        None => "unknown".into(),
    };
    match gdk_backend {
        Some(backend) => format!("{session} (GTK backend {backend})"),
        None => session,
    }
}

pub fn collect_native_facts(webview: Option<String>) -> NativeFacts {
    #[cfg(target_os = "linux")]
    let (session, graphics) = linux_session_and_graphics();
    #[cfg(not(target_os = "linux"))]
    let (session, graphics): (Option<String>, Vec<(String, String)>) = (None, Vec::new());
    NativeFacts {
        version: env!("CARGO_PKG_VERSION").to_string(),
        commit: env!("GIT_HASH").to_string(),
        package: package_kind().to_string(),
        os: os_build(),
        arch: std::env::consts::ARCH.to_string(),
        processors: std::thread::available_parallelism().ok().map(|n| n.get()),
        memory_mib: total_memory_mib(),
        webview,
        session,
        graphics,
    }
}

/// The line as written at start, kept so the export can start with exactly it.
static LOGGED_LINE: OnceLock<String> = OnceLock::new();
static NATIVE: Mutex<Option<NativeFacts>> = Mutex::new(None);

pub fn remember_native(facts: NativeFacts) {
    *NATIVE.lock().unwrap_or_else(|e| e.into_inner()) = Some(facts);
}

/// Write the `[Environment]` line once per process. Later calls (a reload of
/// the webview) return the same line without a second log entry.
pub fn log_environment_once(web: Option<&WebFacts>) -> String {
    if let Some(line) = LOGGED_LINE.get() {
        return line.clone();
    }
    let native = NATIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_default();
    let line = format_environment_line(&native, web);
    if LOGGED_LINE.set(line.clone()).is_ok() {
        tracing::info!(target: "fluux", "{line}");
    }
    line
}

/// The line for an export: the logged one, or a native-only one when the
/// webview never reported.
pub fn environment_line_for_export() -> String {
    if let Some(line) = LOGGED_LINE.get() {
        return line.clone();
    }
    let native = NATIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_default();
    format_environment_line(&native, None)
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

fn is_jid_local(c: char) -> bool {
    c.is_alphanumeric() || "._%+-=~!$&'*#^`|{}".contains(c)
}

fn is_jid_domain(c: char) -> bool {
    c.is_alphanumeric() || c == '.' || c == '-'
}

/// Replaces chat addresses (`local@domain`, with or without `/resource`) with
/// tokens numbered in order of first appearance. One address keeps one token
/// for the whole export, so a reader can still follow a conversation. A
/// resource, which may be a nickname or device name, is dropped.
#[derive(Default)]
pub struct AddressScrubber {
    tokens: HashMap<String, usize>,
}

impl AddressScrubber {
    pub fn scrub(&mut self, text: &str) -> String {
        let chars: Vec<(usize, char)> = text.char_indices().collect();
        let mut out = String::with_capacity(text.len());
        let mut i = 0;
        let mut copied_to = 0;
        while i < chars.len() {
            if chars[i].1 != '@' {
                i += 1;
                continue;
            }
            let mut start = i;
            while start > 0 && is_jid_local(chars[start - 1].1) {
                start -= 1;
            }
            let mut end = i + 1;
            while end < chars.len() && is_jid_domain(chars[end].1) {
                end += 1;
            }
            // A domain needs a character and may not end on the dot that closes a sentence.
            let mut domain_end = end;
            while domain_end > i + 1 && chars[domain_end - 1].1 == '.' {
                domain_end -= 1;
            }
            if start == i || domain_end == i + 1 || start < copied_to {
                i += 1;
                continue;
            }
            let mut stop = domain_end;
            if stop == end && stop < chars.len() && chars[stop].1 == '/' {
                stop += 1;
                while stop < chars.len()
                    && !chars[stop].1.is_whitespace()
                    && !"\"'<>,;)]}".contains(chars[stop].1)
                {
                    stop += 1;
                }
            }
            let byte_of = |idx: usize| chars.get(idx).map_or(text.len(), |&(b, _)| b);
            let bare: String = text[byte_of(start)..byte_of(domain_end)].to_lowercase();
            let next = self.tokens.len() + 1;
            let n = *self.tokens.entry(bare).or_insert(next);
            out.push_str(&text[byte_of(copied_to)..byte_of(start)]);
            out.push_str(&format!("<address-{n}>"));
            copied_to = stop;
            i = stop;
        }
        out.push_str(&text[byte_of_or_len(&chars, copied_to, text.len())..]);
        out
    }
}

fn byte_of_or_len(chars: &[(usize, char)], idx: usize, len: usize) -> usize {
    chars.get(idx).map_or(len, |&(b, _)| b)
}

/// `(year, month, day)` of a count of days since 1970-01-01 (proleptic Gregorian).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

pub fn date_string(days_since_epoch: i64) -> String {
    let (y, m, d) = civil_from_days(days_since_epoch);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Log files in `dir` named `fluux.YYYY-MM-DD.log` whose date lies in the
/// `EXPORT_DAYS` days ending at `today`, oldest first.
pub fn log_files_in_window(dir: &Path, today_days: i64) -> Vec<(String, std::path::PathBuf)> {
    let oldest = date_string(today_days - (EXPORT_DAYS - 1));
    let newest = date_string(today_days);
    let mut files: Vec<(String, std::path::PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let date = name
                .strip_prefix("fluux.")?
                .strip_suffix(".log")?
                .to_string();
            let well_formed = date.len() == 10
                && date.bytes().enumerate().all(|(i, b)| {
                    if i == 4 || i == 7 {
                        b == b'-'
                    } else {
                        b.is_ascii_digit()
                    }
                });
            (well_formed && date >= oldest && date <= newest).then(|| (date, entry.path()))
        })
        .collect();
    files.sort();
    files
}

fn tail_text(bytes: Vec<u8>) -> String {
    if bytes.len() <= MAX_DAY_BYTES {
        return String::from_utf8_lossy(&bytes).into_owned();
    }
    let cut = bytes.len() - MAX_DAY_BYTES;
    let from = bytes[cut..]
        .iter()
        .position(|&b| b == b'\n')
        .map_or(cut, |p| cut + p + 1);
    format!(
        "[earlier lines of this day omitted]\n{}",
        String::from_utf8_lossy(&bytes[from..])
    )
}

/// The text of an export: the environment line, then each day's log under a
/// heading, every chat address replaced by a token that exists only in this file.
pub fn build_export(
    environment_line: &str,
    dir: &Path,
    today_days: i64,
    export_note: &str,
) -> String {
    let mut scrubber = AddressScrubber::default();
    let mut out = String::new();
    out.push_str("Fluux diagnostics\n");
    out.push_str("Chat addresses are replaced by <address-N> tokens that are valid only in this file. Nothing was uploaded.\n\n");
    out.push_str(environment_line);
    out.push('\n');
    if !export_note.is_empty() {
        out.push_str(&scrubber.scrub(export_note));
        out.push('\n');
    }
    for (date, path) in log_files_in_window(dir, today_days) {
        out.push_str(&format!("\n===== fluux.{date}.log =====\n"));
        match std::fs::read(&path) {
            Ok(bytes) => out.push_str(&scrubber.scrub(&tail_text(bytes))),
            Err(error) => out.push_str(&format!("[could not read this file: {}]\n", error.kind())),
        }
    }
    out
}

pub fn today_days() -> i64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    secs.div_euclid(86_400)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_native() -> NativeFacts {
        NativeFacts {
            version: "0.19.0".into(),
            commit: "e130147".into(),
            package: "appimage".into(),
            os: "Ubuntu 24.04.1 LTS kernel 6.8.0-45-generic".into(),
            arch: "x86_64".into(),
            processors: Some(8),
            memory_mib: Some(15_890),
            webview: Some("2.44.3".into()),
            session: Some("wayland".into()),
            graphics: vec![("WEBKIT_DISABLE_DMABUF_RENDERER".into(), "1".into())],
        }
    }

    #[test]
    fn environment_line_names_every_fact_on_one_line() {
        let web = WebFacts {
            pixel_ratio: Some("1.5".into()),
            window: Some("1280x800".into()),
            displays: Some(2),
            webgl: Some("Mesa Intel(R) UHD Graphics 620".into()),
            virtualization: Some("on".into()),
            stores: Some("conversations:12,rooms:3,contacts:40".into()),
        };
        assert_eq!(
            format_environment_line(&sample_native(), Some(&web)),
            "[Environment] app=0.19.0 commit=e130147 package=appimage \
             os=\"Ubuntu 24.04.1 LTS kernel 6.8.0-45-generic\" arch=x86_64 processors=8 \
             memory_mib=15890 webview=2.44.3 session=wayland \
             graphics=WEBKIT_DISABLE_DMABUF_RENDERER:1 displays=2 pixel_ratio=1.5 window=1280x800 \
             webgl=\"Mesa Intel(R) UHD Graphics 620\" virtualization=on \
             stores=conversations:12,rooms:3,contacts:40"
        );
    }

    #[test]
    fn environment_line_marks_missing_facts_unknown() {
        let line = format_environment_line(&NativeFacts::default(), None);
        assert!(line.contains("processors=unknown memory_mib=unknown webview=unknown"));
        assert!(!line.contains('\n'));
    }

    #[test]
    fn newline_in_a_value_cannot_split_the_line() {
        let mut facts = sample_native();
        facts.os = "Odd\nOS".into();
        assert!(!format_environment_line(&facts, None).contains('\n'));
    }

    #[test]
    fn parses_distribution_and_memory_from_proc_files() {
        let os_release = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nID=ubuntu\n";
        assert_eq!(
            parse_os_release_name(os_release).as_deref(),
            Some("Ubuntu 24.04.1 LTS")
        );
        let meminfo = "MemTotal:       16273408 kB\nMemFree:         1000 kB\n";
        assert_eq!(parse_meminfo_total_mib(meminfo), Some(15_892));
    }

    #[test]
    fn session_kind_prefers_gtk_backend_note_and_falls_back_to_displays() {
        assert_eq!(
            linux_session_kind(Some("wayland"), true, true, None),
            "wayland"
        );
        assert_eq!(
            linux_session_kind(Some("wayland"), true, true, Some("x11")),
            "wayland (GTK backend x11)"
        );
        assert_eq!(linux_session_kind(None, false, true, None), "x11");
        assert_eq!(linux_session_kind(None, false, false, None), "unknown");
    }

    #[test]
    fn scrubber_replaces_bare_full_and_room_addresses_with_stable_tokens() {
        let mut s = AddressScrubber::default();
        let log = "recv from alice@example.org/phone, room dev@conference.example.org/Bob \
                   and Alice@Example.org again; server example.org is kept.";
        assert_eq!(
            s.scrub(log),
            "recv from <address-1>, room <address-2> and <address-1> again; server example.org is kept."
        );
    }

    #[test]
    fn scrubber_keeps_text_without_addresses_and_trailing_sentence_dots() {
        let mut s = AddressScrubber::default();
        assert_eq!(
            s.scrub("no address here @ all, 12:00 ünïcode"),
            "no address here @ all, 12:00 ünïcode"
        );
        assert_eq!(s.scrub("mail bob@example.org."), "mail <address-1>.");
        assert_eq!(s.scrub("ünï@exämple.org/ré done"), "<address-2> done");
    }

    #[test]
    fn scrubber_tokens_differ_between_exports() {
        let mut first = AddressScrubber::default();
        let mut second = AddressScrubber::default();
        first.scrub("x@a.org");
        assert_eq!(first.scrub("y@b.org"), "<address-2>");
        assert_eq!(second.scrub("y@b.org"), "<address-1>");
    }

    #[test]
    fn civil_date_matches_known_days() {
        assert_eq!(date_string(0), "1970-01-01");
        assert_eq!(date_string(20_453), "2025-12-31");
        assert_eq!(date_string(20_484), "2026-01-31");
        assert_eq!(date_string(20_542), "2026-03-30");
    }

    fn write(dir: &Path, name: &str, text: &str) {
        std::fs::write(dir.join(name), text).unwrap();
    }

    #[test]
    fn export_starts_with_environment_then_last_seven_days_oldest_first_scrubbed() {
        let dir = std::env::temp_dir().join(format!("fluux-diag-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let today = 20_542; // 2026-03-30; window is 2026-03-24..=2026-03-30
        write(&dir, "fluux.2026-03-30.log", "new bob@example.org\n");
        write(&dir, "fluux.2026-03-24.log", "edge alice@example.org\n");
        write(&dir, "fluux.2026-03-23.log", "too old carol@example.org\n");
        write(&dir, "fluux.2026-03-31.log", "future\n");
        write(&dir, "other.log", "not ours\n");
        write(&dir, "fluux.bad-date.log", "bad\n");

        let text = build_export("[Environment] app=0.19.0", &dir, today, "");
        std::fs::remove_dir_all(&dir).unwrap();

        let env_at = text.find("[Environment] app=0.19.0").unwrap();
        let old_at = text.find("===== fluux.2026-03-24.log").unwrap();
        let new_at = text.find("===== fluux.2026-03-30.log").unwrap();
        assert!(env_at < old_at && old_at < new_at);
        assert!(text.contains("edge <address-1>") && text.contains("new <address-2>"));
        for absent in ["carol", "future", "not ours", "bad\n", "alice", "bob@"] {
            assert!(!text.contains(absent), "{absent} leaked into the export");
        }
    }
}
