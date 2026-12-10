//! Support diagnostics: the one `[Environment]` line written to `fluux.log` at
//! each desktop start, and the "Save diagnostics…" export that bundles that line
//! with the last seven days of the log, chat addresses replaced.
//!
//! Nothing here uploads: the export is written to a file the person picks.

use regex::Regex;
use std::collections::hash_map::RandomState;
use std::collections::HashSet;
use std::fs::File;
use std::hash::BuildHasher;
use std::io::{self, BufRead, BufReader, Read, Seek, Write};
use std::net::IpAddr;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, OnceLock};
use time::{Duration, OffsetDateTime};

/// Days of `fluux.YYYY-MM-DD.log` included in an export, today counted.
pub const EXPORT_DAYS: i64 = 7;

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
    pub available_memory_mib: Option<u64>,
    pub webview: Option<String>,
    pub displays: Option<usize>,
    /// What the desktop session says it runs.
    pub session: Option<String>,
    /// The display server the app's GTK window actually opened on.
    pub gtk_backend: Option<String>,
    pub graphics: Vec<(String, String)>,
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

fn known<T: ToString>(value: Option<T>) -> String {
    value.map_or_else(|| "unknown".into(), |v| v.to_string())
}

/// A version number the export would take for an IPv4 address, such as a
/// four-part kernel release, is written with `_` before its fourth part. The
/// export replaces addresses in every line of the log, earlier launches' setup
/// lines included, and nothing in a line proves it is one, so the difference is
/// made here.
fn version_notation(value: &str) -> String {
    IP_V4
        .replace_all(value, |captures: &regex::Captures| {
            let found = captures.get(0).expect("a match has a whole group");
            if !is_remote_ip(value, found.start(), found.end()) {
                return found.as_str().to_string();
            }
            let (head, last) = found.as_str().rsplit_once('.').expect("four parts");
            format!("{head}_{last}")
        })
        .into_owned()
}

pub fn format_environment_line(native: &NativeFacts) -> String {
    let mut parts = vec![
        "[Environment]".to_string(),
        field("app", &native.version),
        field("commit", &native.commit),
        field("package", &native.package),
        field("os", &version_notation(&native.os)),
        field("arch", &native.arch),
        field("processors", &known(native.processors)),
        field("memory_mib", &known(native.memory_mib)),
        field("available_memory_mib", &known(native.available_memory_mib)),
        field(
            "webview",
            &version_notation(native.webview.as_deref().unwrap_or("unknown")),
        ),
        field("displays", &known(native.displays)),
    ];
    if let Some(session) = &native.session {
        parts.push(field("session", session));
    }
    if let Some(backend) = &native.gtk_backend {
        parts.push(field("gtk_backend", backend));
    }
    if !native.graphics.is_empty() {
        let flags: Vec<String> = native
            .graphics
            .iter()
            .map(|(k, v)| format!("{k}:{v}"))
            .collect();
        parts.push(field("graphics", &flags.join(",")));
    }
    parts.join(" ")
}

/// What the running process shows about how it was installed. `bundle` is the
/// marker the Tauri bundler patches into packaged binaries.
#[derive(Debug, Default)]
pub struct PackageEvidence {
    pub appimage: bool,
    pub flatpak: bool,
    pub snap: bool,
    pub bundle: Option<&'static str>,
}

pub fn package_kind(evidence: &PackageEvidence) -> &'static str {
    if evidence.appimage {
        "appimage"
    } else if evidence.flatpak {
        "flatpak"
    } else if evidence.snap {
        "snap"
    } else {
        evidence.bundle.unwrap_or("unknown")
    }
}

fn package_evidence() -> PackageEvidence {
    use tauri::utils::{config::BundleType, platform::bundle_type};
    let bundle = match bundle_type() {
        Some(BundleType::Deb) => Some("deb"),
        Some(BundleType::Rpm) => Some("rpm"),
        Some(BundleType::AppImage) => Some("appimage"),
        Some(BundleType::Msi) => Some("msi"),
        Some(BundleType::Nsis) => Some("nsis"),
        // Tauri answers `App` for every macOS binary, bundled or not.
        Some(BundleType::App) => std::env::current_exe()
            .ok()
            .filter(|exe| exe.to_string_lossy().contains(".app/Contents/MacOS/"))
            .map(|_| "app-bundle"),
        _ => None,
    };
    #[cfg(target_os = "linux")]
    {
        PackageEvidence {
            appimage: std::env::var_os("APPIMAGE").is_some(),
            flatpak: crate::linux_deep_link::is_flatpak(),
            snap: std::env::var_os("SNAP").is_some(),
            bundle,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        PackageEvidence {
            bundle,
            ..Default::default()
        }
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

/// `(total, available)` MiB.
#[cfg(any(target_os = "linux", test))]
fn parse_meminfo_mib(text: &str) -> (Option<u64>, Option<u64>) {
    let read = |key: &str| -> Option<u64> {
        let kib: u64 = text
            .lines()
            .find_map(|line| line.strip_prefix(key))?
            .trim()
            .trim_end_matches("kB")
            .trim()
            .parse()
            .ok()?;
        Some(kib / 1024)
    };
    (read("MemTotal:"), read("MemAvailable:"))
}

fn memory_mib() -> (Option<u64>, Option<u64>) {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/meminfo")
            .map(|text| parse_meminfo_mib(&text))
            .unwrap_or_default()
    }
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut status = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        // SAFETY: `status` is a live MEMORYSTATUSEX with dwLength set, as the API requires.
        match unsafe { GlobalMemoryStatusEx(&mut status) } {
            Ok(()) => (
                Some(status.ullTotalPhys / (1024 * 1024)),
                Some(status.ullAvailPhys / (1024 * 1024)),
            ),
            Err(_) => (None, None),
        }
    }
    #[cfg(target_os = "macos")]
    {
        let total = std::process::Command::new("sysctl")
            .args(["-n", "hw.memsize"])
            .output()
            .ok()
            .and_then(|out| {
                String::from_utf8_lossy(&out.stdout)
                    .trim()
                    .parse::<u64>()
                    .ok()
            })
            .map(|bytes| bytes / (1024 * 1024));
        (total, None)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        (None, None)
    }
}

/// Display-server session and graphics switches that change how the webview paints.
#[cfg(target_os = "linux")]
fn linux_session_and_graphics() -> (Option<String>, Vec<(String, String)>) {
    let get = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let session = linux_session_kind(
        get("XDG_SESSION_TYPE").as_deref(),
        get("WAYLAND_DISPLAY").is_some(),
        get("DISPLAY").is_some(),
    );
    let graphics = [
        "GDK_BACKEND",
        "GDK_SCALE",
        "WEBKIT_DISABLE_DMABUF_RENDERER",
        "WEBKIT_DISABLE_COMPOSITING_MODE",
        "LIBGL_ALWAYS_SOFTWARE",
        "FLUUX_DISABLE_GPU",
    ]
    .iter()
    .filter_map(|name| get(name).map(|v| (name.to_string(), v)))
    .collect();
    (Some(session), graphics)
}

#[cfg(any(target_os = "linux", test))]
fn linux_session_kind(
    session_type: Option<&str>,
    has_wayland_display: bool,
    has_x_display: bool,
) -> String {
    match session_type {
        Some(s) => s.to_string(),
        None if has_wayland_display => "wayland".into(),
        None if has_x_display => "x11".into(),
        None => "unknown".into(),
    }
}

/// `gtk_backend` is the type name of the window's GTK screen.
#[cfg(any(target_os = "linux", test))]
pub fn gtk_backend_name(screen_type: Option<&str>) -> &'static str {
    match screen_type {
        Some("GdkX11Screen") => "x11",
        Some("GdkWaylandScreen") => "wayland",
        _ => "unknown",
    }
}

pub fn collect_native_facts(
    webview: Option<String>,
    displays: Option<usize>,
    gtk_backend: Option<&str>,
) -> NativeFacts {
    #[cfg(target_os = "linux")]
    let (session, graphics) = linux_session_and_graphics();
    #[cfg(not(target_os = "linux"))]
    let (session, graphics): (Option<String>, Vec<(String, String)>) = (None, Vec::new());
    let (memory_mib, available_memory_mib) = memory_mib();
    NativeFacts {
        version: env!("CARGO_PKG_VERSION").to_string(),
        commit: env!("GIT_HASH").to_string(),
        package: package_kind(&package_evidence()).to_string(),
        os: os_build(),
        arch: std::env::consts::ARCH.to_string(),
        processors: std::thread::available_parallelism().ok().map(|n| n.get()),
        memory_mib,
        available_memory_mib,
        webview,
        displays,
        session,
        gtk_backend: gtk_backend.map(str::to_string),
        graphics,
    }
}

/// The line as written at start, kept so the export can start with exactly it.
static LOGGED_LINE: OnceLock<String> = OnceLock::new();

pub fn log_environment(facts: &NativeFacts) {
    let line = format_environment_line(facts);
    if LOGGED_LINE.set(line.clone()).is_ok() {
        tracing::info!(target: "fluux", "{line}");
    }
}

pub fn logged_environment_line() -> String {
    LOGGED_LINE
        .get()
        .cloned()
        .unwrap_or_else(|| "[Environment] not recorded".into())
}

// ---------------------------------------------------------------------------
// Address replacement
// ---------------------------------------------------------------------------

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("diagnostics pattern")
}

/// Contact, room and chat routes as `location.hash` writes them, percent-encoded.
static ROUTE: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"(#/(?:messages|rooms|contacts)/)([^\s"'<>()?]+)"#));
/// `local@domain`, `@` possibly percent-encoded. The localpart excludes what
/// RFC 7622 forbids and the punctuation log lines put around a value.
static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
    regex(r#"([^\s"&'/:<>@(),;=?#\[\]]+?)(?:@|%40)([\p{L}\p{N}_\-]+(?:\.[\p{L}\p{N}_\-]+)*)"#)
});
/// The rest of a raw server value: a bracketed IPv6 host and its port, or
/// everything up to the punctuation that ends it.
macro_rules! authority {
    () => {
        r#"(\[[0-9A-Fa-f:.]+\](?::\d+)?|[^\s"'()\[\]<>{},;=\\/?#]+)"#
    };
}
/// Values holding what a person or a record named as the server, port included
/// when there is one: URLs, and the proxy's and the app's server-input lines.
static SERVER_INPUT: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [
        regex(concat!(
            r"(?i)\b(?:wss?|https?|tcp|tls|xmpps?)://",
            authority!()
        )),
        regex(concat!(
            r#"(?:(?i:\b(?:server|server_input|peer)=(?:Some\()?"?)|\bServer: |start\(\) \()"#,
            r"(?:[A-Za-z]+://)?",
            authority!()
        )),
    ]
});
/// Values the app's and the proxy's log lines print as a host.
static SERVER_HOST: LazyLock<Regex> = LazyLock::new(|| {
    regex(concat!(
        r#"(?:(?i:\b(?:domain|host|srv|tls_name)=(?:Some\()?"?)|MUC service: |HTTP Upload service: |component\(s\) on |TLS handshake failed with |internationalized domain name '|DnsName\(\\?")"#,
        r"(?:[A-Za-z]+://)?",
        authority!()
    ))
});
/// `host:port` the proxy prints without a field name, in its DNS and connect
/// errors and in each entry of the failed-endpoint list.
static ENDPOINT: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [
        regex(
            r#"(?:TCP connect failed to |DNS resolution failed for |no addresses resolved for )([^\s"'()\[\],;\\]+):\d{1,5}\b"#,
        ),
        regex(r#"- ([^\s"'()\[\],;\\]+):\d{1,5} \((?:DirectTls|Tcp)\)"#),
    ]
});
/// Candidate IP literals; [`is_remote_ip`] decides which are addresses.
static IP_V4: LazyLock<Regex> = LazyLock::new(|| regex(r"\d{1,3}(?:\.\d{1,3}){3}"));
static IP_V6: LazyLock<Regex> =
    LazyLock::new(|| regex(r"[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?:(?:\.\d{1,3}){3})?"));
static HOSTNAME: LazyLock<Regex> =
    LazyLock::new(|| regex(r"[\p{L}\p{N}_\-]+(?:\.[\p{L}\p{N}_\-]+)+"));

fn is_local_name(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "[::1]" | "tauri.localhost" | "ipc.localhost"
    ) || host
        .parse::<IpAddr>()
        .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

/// Whether an emitter wrote the whole `value` to say there is no server: an
/// absent `Option` field, or the SDK's connection-failure fallback. The same
/// words with a port, in a query or anywhere else are server names.
fn marks_absence(before: &str, value: &str, after: &str) -> bool {
    let ends_field = after.is_empty() || after.starts_with(char::is_whitespace);
    ends_field
        && ((value == "None" && before.ends_with(" domain="))
            || (value == "unknown" && before.ends_with("Server: ")))
}

/// Where the host lies within a raw value, splitting off a port as
/// `parse_server_input` does. `is_input` is false where the value is already a
/// host, so a whole IPv6 address there has no port to split off.
fn host_in(value: &str, is_input: bool) -> Range<usize> {
    let mut value = value.trim_end_matches('.');
    if !value.ends_with("::") {
        value = value.strip_suffix(':').unwrap_or(value);
    }
    if let Some(end) = value.strip_prefix('[').and_then(|v| v.find(']')) {
        return 1..end + 1;
    }
    let is_ip = |text: &str| text.parse::<IpAddr>().is_ok();
    match value.rsplit_once(':') {
        Some((host, port))
            if port.parse::<u16>().is_ok()
                && (is_input || !is_ip(value))
                && (!host.contains(':') || is_ip(host)) =>
        {
            0..host.len()
        }
        _ => 0..value.len(),
    }
}

/// Every server name or address a line labels, found on the line as written so
/// that no rule reads what another has already rewritten. Sorted, no overlaps.
fn labelled_hosts(line: &str) -> Vec<Range<usize>> {
    let mut hosts: Vec<Range<usize>> = Vec::new();
    for endpoint in ENDPOINT.iter().flat_map(|p| p.captures_iter(line)) {
        hosts.extend(endpoint.get(1).map(|m| m.range()));
    }
    let inputs = SERVER_INPUT.iter().map(|p| (p, true));
    for (pattern, is_input) in inputs.chain([(&*SERVER_HOST, false)]) {
        for value in pattern.captures_iter(line).filter_map(|c| c.get(1)) {
            let text = value.as_str();
            // The scheme of a URL, which the URL rule reads.
            if line[value.end()..].starts_with("//")
                || marks_absence(&line[..value.start()], text, &line[value.end()..])
            {
                continue;
            }
            let host = host_in(text, is_input);
            hosts.push(value.start() + host.start..value.start() + host.end);
        }
    }
    hosts.retain(|range| {
        let host = &line[range.clone()];
        !host.is_empty() && !is_local_name(host)
    });
    hosts.sort_by_key(|range| (range.start, usize::MAX - range.end));
    let mut copied = 0;
    hosts.retain(|range| {
        let first = range.start >= copied;
        if first {
            copied = range.end;
        }
        first
    });
    hosts
}

/// Whether `line[start..end]` is an IP address that names another machine.
fn is_remote_ip(line: &str, start: usize, end: usize) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    let mut before = line[..start].chars().rev();
    let previous = before.next();
    // `fs::add` is a Rust path, and `Chrome/130.0.0.0` a product version.
    if previous.is_some_and(word)
        || line[end..].starts_with(word)
        || (previous == Some('/') && before.next().is_some_and(word))
    {
        return false;
    }
    line[start..end]
        .parse::<IpAddr>()
        .is_ok_and(|ip| !ip.is_loopback() && !ip.is_unspecified())
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%')
            .then(|| text.get(i + 1..i + 3))
            .flatten()
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Replaces chat and server addresses with `addr:` plus eight hex characters.
/// The key is random per export, so a token follows one address through one
/// file and means nothing in another. A resource, which may be a nickname or a
/// device name, is dropped.
///
/// Server names are also printed alone, so every line is first given to
/// [`learn`](Self::learn): a domain seen anywhere, and its subdomains, is then
/// replaced everywhere.
pub struct AddressScrubber {
    key: RandomState,
    domains: HashSet<String>,
}

impl AddressScrubber {
    pub fn new(key: RandomState) -> Self {
        Self {
            key,
            domains: HashSet::new(),
        }
    }

    fn token(&self, address: &str) -> String {
        // Every spelling of one IP address gets one token.
        let bare = address.trim_matches(['[', ']']);
        let canonical = bare
            .parse::<IpAddr>()
            .map_or_else(|_| bare.to_lowercase(), |ip| ip.to_string());
        format!("addr:{:08x}", self.key.hash_one(canonical) as u32)
    }

    fn remember(&mut self, domain: &str) {
        // A letter keeps version numbers such as `pkg@1.0` out of the set.
        if domain.contains('.') && domain.chars().any(char::is_alphabetic) && !is_local_name(domain)
        {
            self.domains.insert(domain.to_lowercase());
        }
    }

    pub fn learn(&mut self, line: &str) {
        for route in ROUTE.captures_iter(line) {
            let decoded = percent_decode(&route[2]);
            let bare = decoded.split('/').next().unwrap_or_default();
            self.remember(bare.rsplit('@').next().unwrap_or_default());
        }
        for address in ADDRESS.captures_iter(line) {
            let end = address.get(0).map_or(0, |m| m.end());
            if !line[end..].starts_with("://") {
                self.remember(&address[2]);
            }
        }
        for host in labelled_hosts(line) {
            self.remember(&line[host]);
        }
    }

    /// Every rule reads the line as written. What each replaces is kept beside
    /// the text, so no rule can take a character of the line for its own mark.
    pub fn scrub(&self, line: &str) -> String {
        let mut spans = Spans::default();
        for route in ROUTE.captures_iter(line) {
            let id = route.get(2).expect("a route names an id");
            let decoded = percent_decode(id.as_str());
            let bare = decoded.split('/').next().unwrap_or_default();
            spans.claim(id.range(), self.token(bare));
        }
        self.claim_addresses(line, &mut spans);
        for host in labelled_hosts(line) {
            let token = self.token(&line[host.clone()]);
            spans.claim(host, token);
        }
        // What no label introduces: socket addresses in lists and free text.
        self.claim_ips(&IP_V6, line, &mut spans);
        self.claim_ips(&IP_V4, line, &mut spans);
        for name in HOSTNAME.find_iter(line) {
            let lower = name.as_str().to_lowercase();
            let learned = lower
                .match_indices('.')
                .map(|(i, _)| &lower[i + 1..])
                .chain([lower.as_str()])
                .any(|suffix| self.domains.contains(suffix));
            if learned {
                spans.claim(name.range(), self.token(&lower));
            }
        }
        spans.apply(line)
    }

    fn claim_ips(&self, pattern: &Regex, line: &str, spans: &mut Spans) {
        for found in pattern.find_iter(line) {
            let text = found.as_str();
            // A colon after an address, as in `…::7: timed out`, is not part of it.
            let trimmed = match text.strip_suffix(':') {
                Some(rest) if !rest.ends_with(':') => rest,
                _ => text,
            };
            let end = found.start() + trimmed.len();
            if is_remote_ip(line, found.start(), end) {
                spans.claim(found.start()..end, self.token(trimmed));
            }
        }
    }

    fn claim_addresses(&self, line: &str, spans: &mut Spans) {
        let mut claimed = 0;
        for c in ADDRESS.captures_iter(line) {
            let whole = c.get(0).expect("a match has a whole group");
            // `fn@tauri://…` is a stack frame, not an address.
            if whole.start() < claimed || line[whole.end()..].starts_with("://") {
                continue;
            }
            claimed = whole.end() + resource_length(&line[..whole.start()], &line[whole.end()..]);
            let token = self.token(&format!("{}@{}", &c[1], &c[2]));
            spans.claim(whole.start()..claimed, token);
        }
    }
}

/// The parts of one line to replace, none overlapping another.
#[derive(Default)]
struct Spans(Vec<(Range<usize>, String)>);

impl Spans {
    /// A span enclosing earlier ones replaces them, so none of it stays around
    /// the smaller span. One that starts in an earlier span is left alone.
    fn claim(&mut self, mut range: Range<usize>, token: String) {
        if self.0.iter().any(|(taken, _)| taken.contains(&range.start)) {
            return;
        }
        let end = range.end;
        self.0.retain(|(taken, _)| {
            let inside = taken.start >= range.start && taken.start < end;
            if inside {
                range.end = range.end.max(taken.end);
            }
            !inside
        });
        self.0.push((range, token));
    }

    fn apply(mut self, line: &str) -> String {
        self.0.sort_by_key(|(range, _)| range.start);
        let mut out = String::with_capacity(line.len());
        let mut copied = 0;
        for (range, token) in self.0 {
            out.push_str(&line[copied..range.start]);
            out.push_str(&token);
            copied = range.end;
        }
        out.push_str(&line[copied..]);
        out
    }
}

/// Bytes of `rest` that are the address's `/resource`. A quoted address may
/// carry a resource with spaces, which runs to the closing quote.
fn resource_length(before: &str, rest: &str) -> usize {
    if !(rest.starts_with('/') || rest.starts_with("%2F") || rest.starts_with("%2f")) {
        return 0;
    }
    if let Some(quote @ ('"' | '\'')) = before.chars().next_back() {
        let escaped = before[..before.len() - 1].ends_with('\\');
        let closing = if escaped {
            format!("\\{quote}")
        } else {
            quote.to_string()
        };
        // An apostrophe inside a word, as in `Ann's phone`, closes nothing.
        let close = rest
            .match_indices(&closing)
            .map(|(i, _)| i)
            .find(|i| !rest[i + closing.len()..].starts_with(char::is_alphanumeric));
        if let Some(end) = close {
            return end;
        }
    }
    let end = rest
        .find(|c: char| c.is_whitespace() || "\"'<>,;)]}".contains(c))
        .unwrap_or(rest.len());
    rest[..end].trim_end_matches([':', '.']).len()
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/// The date of a `fluux.YYYY-MM-DD.log` file name.
fn log_date(name: &str) -> Option<&str> {
    let date = name.strip_prefix("fluux.")?.strip_suffix(".log")?;
    let well_formed = date.len() == 10
        && date.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        });
    well_formed.then_some(date)
}

/// The date of a name Fluux writes a day's log under: the dated one, or the
/// `.kept.log` one used where it cannot protect the dated file.
fn source_date(name: &str) -> Option<&str> {
    match name.strip_suffix(".kept.log") {
        Some(stem) => stem
            .strip_prefix("fluux.")
            .filter(|date| log_date(&format!("fluux.{date}.log")).is_some()),
        None => log_date(name),
    }
}

/// A log folder held open for reading only, so that what is found out about it
/// stays true of the files read from it, whatever comes to bear its name
/// meanwhile. Reading an export asks no permission to write in the folder.
///
/// Unix opens each name against the held folder. Windows has no such call, so a
/// held folder cannot be renamed or removed, and each folder or log opened below
/// it is refused unless the system places it there.
struct SourceFolder {
    /// Windows only keeps it open.
    #[cfg_attr(windows, allow(dead_code))]
    handle: File,
    /// Where the handle itself is.
    #[cfg(windows)]
    path: PathBuf,
    /// The link that led here, held so that the folder holding it stays that one.
    #[cfg(windows)]
    _link: Option<File>,
}

/// A point at which a test changes what is on disk.
#[derive(Clone, Copy, PartialEq)]
enum Moment {
    BeforeChildHold,
    LinkSeen,
    BeforeLogsOpen,
}

#[cfg(test)]
type Interference = (Moment, Box<dyn FnOnce()>);

#[cfg(test)]
thread_local! {
    static INTERFERENCE: std::cell::RefCell<Option<Interference>> =
        const { std::cell::RefCell::new(None) };
}

fn reached(_moment: Moment) {
    #[cfg(test)]
    if let Some((_, interfere)) =
        INTERFERENCE.with_borrow_mut(|set| set.take_if(|(at, _)| *at == _moment))
    {
        interfere();
    }
}

#[cfg(unix)]
impl SourceFolder {
    /// Holds `name`, a folder in `parent`, or a path of its own without one. A
    /// link is followed, and the second value says so.
    fn hold(parent: Option<&Self>, name: &Path) -> io::Result<(Self, bool)> {
        use rustix::fs::{Mode, OFlags};
        use rustix::io::Errno;
        use std::os::fd::AsFd;
        let at = parent.map_or(rustix::fs::CWD, |parent| parent.handle.as_fd());
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
        let (handle, linked) =
            match rustix::fs::openat(at, name, flags | OFlags::NOFOLLOW, Mode::empty()) {
                Ok(handle) => (handle, false),
                Err(Errno::NOTDIR | Errno::LOOP) => {
                    reached(Moment::LinkSeen);
                    // One call follows and opens. A plain folder put there
                    // meanwhile is taken for a link, which gives less of it.
                    (rustix::fs::openat(at, name, flags, Mode::empty())?, true)
                }
                Err(error) => return Err(error.into()),
            };
        Ok((Self { handle: handle.into() }, linked))
    }

    fn is_same(&self, other: &Self) -> io::Result<bool> {
        use std::os::unix::fs::MetadataExt;
        let (one, other) = (self.handle.metadata()?, other.handle.metadata()?);
        Ok((one.dev(), one.ino()) == (other.dev(), other.ino()))
    }

    fn names(&self) -> io::Result<Vec<std::ffi::OsString>> {
        use std::os::unix::ffi::OsStrExt;
        rustix::fs::Dir::read_from(&self.handle)?
            .map(|entry| {
                Ok(std::ffi::OsStr::from_bytes(entry?.file_name().to_bytes()).to_os_string())
            })
            .collect()
    }

    /// Whether the folder has no entry of that name at all, not even a link
    /// that leads nowhere.
    fn lacks(&self, name: &Path) -> bool {
        matches!(
            rustix::fs::statat(&self.handle, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW),
            Err(rustix::io::Errno::NOENT)
        )
    }

    fn is_link(&self, name: &str) -> bool {
        rustix::fs::statat(&self.handle, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW)
            .is_ok_and(|stat| rustix::fs::FileType::from_raw_mode(stat.st_mode).is_symlink())
    }

    fn open_file(&self, name: &str) -> io::Result<File> {
        use rustix::fs::{Mode, OFlags};
        // A pipe opens at once only when asked not to wait.
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        Ok(rustix::fs::openat(&self.handle, name, flags, Mode::empty())?.into())
    }
}

/// Opens a link or junction itself, not where it leads.
#[cfg(windows)]
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Where an open file or folder is, by the system's own account.
#[cfg(windows)]
fn final_path(file: &File) -> io::Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED};
    // The longest path Windows has.
    let mut buffer = vec![0u16; 32_768];
    // SAFETY: the handle is open for as long as `file` is borrowed, and the
    // call writes no further than the slice it is given.
    let length = unsafe {
        GetFinalPathNameByHandleW(
            HANDLE(file.as_raw_handle()),
            &mut buffer,
            FILE_NAME_NORMALIZED,
        )
    } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(io::Error::last_os_error());
    }
    Ok(std::ffi::OsString::from_wide(&buffer[..length]).into())
}

#[cfg(windows)]
fn replaced() -> io::Error {
    io::Error::other("a log folder was replaced")
}

#[cfg(windows)]
impl SourceFolder {
    /// Holds `name`, a folder in `parent`, or a path of its own without one. A
    /// link or junction is followed, and the second value says so.
    fn hold(parent: Option<&Self>, name: &Path) -> io::Result<(Self, bool)> {
        use std::os::windows::fs::OpenOptionsExt;
        let path = parent.map_or_else(|| name.to_path_buf(), |parent| parent.path.join(name));
        let open = |flags: u32| {
            // Needed to open a folder at all.
            const BACKUP_SEMANTICS: u32 = 0x0200_0000;
            // Not deletion: while held, it cannot be renamed or removed.
            const SHARE_READ_AND_WRITE: u32 = 0x1 | 0x2;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(SHARE_READ_AND_WRITE)
                .custom_flags(BACKUP_SEMANTICS | flags)
                .open(&path)
        };
        let entry = open(OPEN_REPARSE_POINT)?;
        if let Some(parent) = parent {
            if final_path(&entry)?.parent() != Some(&parent.path) {
                return Err(replaced());
            }
        }
        let linked = entry.metadata()?.is_symlink();
        let (handle, link) = if linked {
            reached(Moment::LinkSeen);
            (open(0)?, Some(entry))
        } else {
            (entry, None)
        };
        if !handle.metadata()?.is_dir() {
            return Err(io::Error::other("a log folder is not a folder"));
        }
        let path = final_path(&handle)?;
        Ok((Self { handle, path, _link: link }, linked))
    }

    fn is_same(&self, other: &Self) -> io::Result<bool> {
        Ok(self.path == other.path)
    }

    fn names(&self) -> io::Result<Vec<std::ffi::OsString>> {
        std::fs::read_dir(&self.path)?
            .map(|entry| Ok(entry?.file_name()))
            .collect()
    }

    /// Whether the folder has no entry of that name at all, not even a link
    /// that leads nowhere.
    fn lacks(&self, name: &Path) -> bool {
        std::fs::symlink_metadata(self.path.join(name))
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
    }

    fn is_link(&self, name: &str) -> bool {
        std::fs::symlink_metadata(self.path.join(name)).is_ok_and(|file| file.is_symlink())
    }

    fn open_file(&self, name: &str) -> io::Result<File> {
        use std::os::windows::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(OPEN_REPARSE_POINT)
            .open(self.path.join(name))?;
        // An empty folder can be made a junction while held.
        if final_path(&file)?.parent() != Some(&self.path) {
            return Err(replaced());
        }
        Ok(file)
    }
}

/// Opens a held folder's log, refusing a link, and anything but a regular file
/// before a read could block on it.
fn open_log(folder: &SourceFolder, name: &str) -> io::Result<File> {
    let file = folder.open_file(name)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "a log name is not a regular file",
        ));
    }
    Ok(file)
}

/// The logs dated within the `EXPORT_DAYS` days ending on `now`'s UTC date (the
/// writer rotates in UTC), opened, oldest first, each with the name it is headed
/// by. `earlier` is the folder above `dir` where releases without the `daily`
/// folder wrote, so its logs of a day come first. A link is not one of Fluux's
/// logs: the writer refuses it, and reading it would put another file in the
/// export. Where `dir`, below `earlier`, is itself a link or junction, the
/// writer cannot register there and writes only `.kept.log` names, so nothing
/// else is taken from where it leads. `dir` is looked up in the held `earlier`,
/// and each folder is listed and read through the one hold that classified it.
/// A `dir` that `earlier` has no entry for, as where startup could not create it,
/// adds nothing. Any other failure to hold, list or open is an error: a partial
/// list would read as a quiet week.
pub fn log_files_in_window(
    dir: &Path,
    earlier: Option<&Path>,
    now: OffsetDateTime,
) -> io::Result<Vec<(String, File)>> {
    let oldest = (now.date() - Duration::days(EXPORT_DAYS - 1)).to_string();
    let newest = now.date().to_string();
    let prefix = match (earlier, dir.file_name()) {
        (Some(_), Some(folder)) => format!("{}/", folder.to_string_lossy()),
        _ => String::new(),
    };
    let above = earlier
        .map(|folder| SourceFolder::hold(None, folder))
        .transpose()?;
    reached(Moment::BeforeChildHold);
    let below = match (&above, earlier) {
        (Some((above, _)), Some(earlier)) => {
            let name = dir
                .file_name()
                .filter(|_| dir.parent() == Some(earlier))
                .map(Path::new)
                .ok_or_else(|| io::Error::other("the daily folder is not in the log folder"))?;
            match SourceFolder::hold(Some(above), name) {
                Ok(held) => Some(held),
                Err(_) if above.lacks(name) => None,
                Err(error) => return Err(error),
            }
        }
        _ => Some(SourceFolder::hold(None, dir)?),
    };
    let linked = above.is_some() && below.as_ref().is_some_and(|(_, is_link)| *is_link);
    // Leading back to `earlier`, `dir` holds nothing that listing lacks.
    let alias = match (&above, &below) {
        (Some((above, _)), Some((below, _))) if linked => above.is_same(below)?,
        _ => false,
    };
    let sources = above
        .as_ref()
        .map(|(folder, _)| (folder, String::new(), false))
        .into_iter()
        .chain(
            below
                .as_ref()
                .filter(|_| !alias)
                .map(|(folder, _)| (folder, prefix, linked)),
        );
    let mut files = Vec::new();
    for (rank, (folder, prefix, kept_only)) in sources.enumerate() {
        let names = folder.names()?;
        reached(Moment::BeforeLogsOpen);
        for name in names {
            let Some(name) = name.to_str() else {
                continue;
            };
            let Some(date) = source_date(name) else {
                continue;
            };
            let kept = name.ends_with(".kept.log");
            if date >= oldest.as_str()
                && date <= newest.as_str()
                && (kept || !kept_only)
                && !folder.is_link(name)
            {
                let key = (date.to_string(), rank, kept);
                files.push((key, format!("{prefix}{name}"), open_log(folder, name)?));
            }
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(files
        .into_iter()
        .map(|(_, label, file)| (label, file))
        .collect())
}

fn for_each_line(
    mut file: &File,
    length: u64,
    mut visit: impl FnMut(&str) -> io::Result<()>,
) -> io::Result<()> {
    file.rewind()?;
    let mut reader = BufReader::new(file.take(length));
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? > 0 {
        visit(&String::from_utf8_lossy(&line))?;
        line.clear();
    }
    Ok(())
}

/// Writes the export time, the environment line, then each day's log under a
/// heading, reading one line at a time.
pub fn write_export(
    out: &mut impl Write,
    environment_line: &str,
    dir: &Path,
    earlier: Option<&Path>,
    now: OffsetDateTime,
    export_note: &str,
    mut scrubber: AddressScrubber,
) -> io::Result<()> {
    let mut files = Vec::new();
    for (label, file) in log_files_in_window(dir, earlier, now)? {
        // Today's file grows while it is read: both passes read this one handle
        // up to this length, so no line is written that the first pass did not
        // learn from.
        let length = file.metadata()?.len();
        for_each_line(&file, length, |line| {
            scrubber.learn(line);
            Ok(())
        })?;
        files.push((label, file, length));
    }

    writeln!(out, "Fluux diagnostics")?;
    writeln!(
        out,
        "Chat and server addresses are replaced by addr: tokens that are valid only in this file. Room names and nicknames can remain: review before sharing. Nothing was uploaded.\n"
    )?;
    writeln!(
        out,
        "Exported {}T{:02}:{:02}:{:02}Z",
        now.date(),
        now.hour(),
        now.minute(),
        now.second()
    )?;
    writeln!(out, "{environment_line}")?;
    if !export_note.is_empty() {
        writeln!(out, "{}", scrubber.scrub(export_note))?;
    }
    for (label, file, length) in files {
        writeln!(out, "\n===== {label} =====")?;
        for_each_line(&file, length, |line| {
            out.write_all(scrubber.scrub(line).as_bytes())
        })?;
    }
    Ok(())
}

/// Asks `choose` for a destination, proposing a name dated now, and reads the
/// clock again once it answers: the dialog may stay open past midnight.
pub async fn choose_then_stamp<F>(
    clock: impl Fn() -> OffsetDateTime,
    choose: impl FnOnce(String) -> F,
) -> Result<Option<(PathBuf, OffsetDateTime)>, String>
where
    F: std::future::Future<Output = Result<Option<PathBuf>, String>>,
{
    let proposed = format!("fluux-diagnostics-{}.txt", clock().date());
    Ok(choose(proposed).await?.map(|path| (path, clock())))
}

/// Writes the export of `log_dir`, and of the `earlier` folder if there is one,
/// to `destination`. A log in either is refused as
/// destination: the export would replace one of its own sources.
pub fn save_export(
    destination: &Path,
    environment_line: &str,
    log_dir: &Path,
    earlier: Option<&Path>,
    now: OffsetDateTime,
    export_note: &str,
) -> io::Result<()> {
    // Lowercased because Windows and macOS file names ignore case.
    let name = destination
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase());
    let parent = destination.parent().and_then(|dir| dir.canonicalize().ok());
    let among_sources = std::iter::once(log_dir)
        .chain(earlier)
        .any(|folder| parent.is_some() && parent == folder.canonicalize().ok());
    if name.as_deref().and_then(source_date).is_some() && among_sources {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the destination is one of the log files being exported",
        ));
    }
    replace_file(destination, |out| {
        let scrubber = AddressScrubber::new(RandomState::new());
        write_export(
            out,
            environment_line,
            log_dir,
            earlier,
            now,
            export_note,
            scrubber,
        )
    })
}

/// Runs `write` into a sibling file and puts it at `destination` only once it
/// is complete, so a failure leaves whatever was there.
fn replace_file(
    destination: &Path,
    write: impl FnOnce(&mut io::BufWriter<std::fs::File>) -> io::Result<()>,
) -> io::Result<()> {
    let mut staged_name = std::ffi::OsString::from(".");
    staged_name.push(destination.file_name().unwrap_or_default());
    staged_name.push(format!(".{}.part", uuid::Uuid::new_v4()));
    let staged = destination.with_file_name(staged_name);
    let result = (|| {
        let file = std::fs::File::create_new(&staged)?;
        let mut out = io::BufWriter::new(file);
        write(&mut out)?;
        out.into_inner()
            .map_err(io::IntoInnerError::into_error)?
            .sync_all()?;
        std::fs::rename(&staged, destination)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    // Values as a Linux install reports them.
    fn sample_native() -> NativeFacts {
        NativeFacts {
            version: "0.19.0".into(),
            commit: "e130147".into(),
            package: "appimage".into(),
            os: "Ubuntu 24.04.1 LTS kernel 6.8.0-45-generic".into(),
            arch: "x86_64".into(),
            processors: Some(8),
            memory_mib: Some(15_892),
            available_memory_mib: Some(9_120),
            webview: Some("2.44.3".into()),
            displays: Some(2),
            session: Some("wayland".into()),
            gtk_backend: Some("x11".into()),
            graphics: vec![("WEBKIT_DISABLE_DMABUF_RENDERER".into(), "1".into())],
        }
    }

    #[test]
    fn environment_line_names_every_fact_on_one_line() {
        assert_eq!(
            format_environment_line(&sample_native()),
            "[Environment] app=0.19.0 commit=e130147 package=appimage \
             os=\"Ubuntu 24.04.1 LTS kernel 6.8.0-45-generic\" arch=x86_64 processors=8 \
             memory_mib=15892 available_memory_mib=9120 webview=2.44.3 displays=2 \
             session=wayland gtk_backend=x11 graphics=WEBKIT_DISABLE_DMABUF_RENDERER:1"
        );
    }

    #[test]
    fn environment_line_marks_missing_facts_unknown() {
        let line = format_environment_line(&NativeFacts::default());
        assert!(line.contains(
            "processors=unknown memory_mib=unknown available_memory_mib=unknown \
             webview=unknown displays=unknown"
        ));
    }

    #[test]
    fn newline_in_a_value_cannot_split_the_line() {
        let mut facts = sample_native();
        facts.os = "Odd\nOS".into();
        assert!(!format_environment_line(&facts).contains('\n'));
    }

    #[test]
    fn parses_distribution_and_memory_from_proc_files() {
        let os_release = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nID=ubuntu\n";
        assert_eq!(
            parse_os_release_name(os_release).as_deref(),
            Some("Ubuntu 24.04.1 LTS")
        );
        let meminfo =
            "MemTotal:       16273408 kB\nMemFree:         1000 kB\nMemAvailable:    9338880 kB\n";
        assert_eq!(parse_meminfo_mib(meminfo), (Some(15_892), Some(9_120)));
        assert_eq!(parse_meminfo_mib("MemTotal: 2048 kB\n"), (Some(2), None));
    }

    #[test]
    fn session_label_and_actual_gtk_backend_are_separate_readings() {
        assert_eq!(linux_session_kind(Some("wayland"), true, true), "wayland");
        assert_eq!(linux_session_kind(None, false, true), "x11");
        assert_eq!(linux_session_kind(None, false, false), "unknown");
        assert_eq!(gtk_backend_name(Some("GdkX11Screen")), "x11");
        assert_eq!(gtk_backend_name(Some("GdkWaylandScreen")), "wayland");
        assert_eq!(gtk_backend_name(None), "unknown");
    }

    #[test]
    fn package_kind_is_named_only_from_evidence() {
        assert_eq!(package_kind(&PackageEvidence::default()), "unknown");
        for (bundle, kind) in [
            ("deb", "deb"),
            ("rpm", "rpm"),
            ("msi", "msi"),
            ("nsis", "nsis"),
        ] {
            let evidence = PackageEvidence {
                bundle: Some(bundle),
                ..Default::default()
            };
            assert_eq!(package_kind(&evidence), kind);
        }
        let flatpak = PackageEvidence {
            flatpak: true,
            bundle: Some("deb"),
            ..Default::default()
        };
        assert_eq!(package_kind(&flatpak), "flatpak");
    }

    /// Lines shaped as the proxy, the SDK, the stall sentinel and the webview
    /// forwarder write them to fluux.log.
    const TODAYS_LOG: &str = r##"INFO fluux::xmpp_proxy::dns: SRV lookup: trying direct TLS domain=example.org srv=_xmpps-client._tcp.example.org
INFO fluux::xmpp_proxy::dns: SRV resolved (direct TLS) domain="example.org" count=1 lookup_ms=12
INFO fluux::xmpp_proxy::happy_eyeballs: TCP connected (happy eyeballs) host="edge.hoster.net" port=5223 peer=192.0.2.7:5223
ERROR fluux::xmpp_proxy: TLS handshake failed host="edge.hoster.net" error=certificate not valid for edge.hoster.net error_class="cert"
INFO fluux::xmpp_proxy: Proxy connection handling started conn_id=1 server_input=tls://xmpp.corp.test:5223
INFO webview: [ProxyAdapter] op#1 start_xmpp_proxy start server=corp.test
WARN webview: [XMPP] Initial connection failed (clean: false, reason: unknown). Server: wss://ws.example.org:5443/ws
INFO webview: [Fluux] HTTP Upload service: upload.example.org (max 10MB)
INFO webview: [Fluux] MAM result: ...@example.org → 12 msg(s), complete=true, 40ms
WARN webview: [MainThreadStall] main thread blocked ~1500ms (route: #/messages/alice%40example.org)
WARN webview: [MainThreadStall] main thread blocked ~1200ms (route: #/rooms/dev%40conference.example.org)
INFO webview: [MainThreadStall] timer gap ~2000ms (route: #/contacts/gateway.transport.test)
INFO webview: [Fluux] Joining room: dev@conference.example.org
INFO webview: {"from":"dev@conference.example.org/Jane Van Doe","type":"groupchat"}
INFO fluux: Keychain: saved credentials for Alice@Example.org
ERROR webview: failed 'bob@corp.test/Bob's phone', retry in 5s.
ERROR webview: render@tauri://localhost/assets/index.js:1:2 (fluux.log, main.rs, 0.19.0)
"##;

    fn scrubbed(scrubber: &mut AddressScrubber, text: &str) -> String {
        text.lines().for_each(|line| scrubber.learn(line));
        text.lines()
            .map(|line| scrubber.scrub(line))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn no_address_of_todays_log_lines_survives() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(&mut s, TODAYS_LOG);
        let lower = out.to_lowercase();
        for secret in [
            "example.org",
            "hoster.net",
            "192.0.2.7",
            "corp.test",
            "transport.test",
            "alice",
            "bob@",
            "dev@",
            "dev%40",
            "jane",
            "van doe",
            "phone'",
        ] {
            assert!(!lower.contains(secret), "{secret} survived in:\n{out}");
        }
    }

    // Shaped as happy_eyeballs.rs and xmpp_proxy/mod.rs report failed endpoints.
    const FAILED_ENDPOINTS: &str = r#"ERROR fluux::xmpp_proxy: Upstream connection failed; closing WebSocket with reason error=TCP connect failed to edge:5223: all 3 address(es) failed:
  - [2001:db8::7]:5223: Network is unreachable (os error 101)
  - 192.0.2.44:5223: Connection refused (os error 111)
  - 2001:db8:0:0:0:0:0:9: timed out
ERROR fluux::xmpp_proxy: Upstream connection failed; closing WebSocket with reason error=All 2 endpoint(s) failed:
  - nas:5223 (DirectTls): TLS handshake failed with nas (tls-error: cert): bad certificate
  - printer:5222 (Tcp): timed out after 10s
  - fd00::5:5222 (Tcp): TCP connect failed to fd00::5:5222: connection refused
INFO fluux::xmpp_proxy: Trying endpoint host=edge tls_name="intranet"
ERROR fluux::xmpp_proxy: DNS resolution failed for mailhub:5222: failed to lookup address information
INFO webview: ua=Mozilla/5.0 Chrome/130.0.0.0 at 12:34:56 in std::fs::read, bound to [::1]:5222 and 127.0.0.1"#;

    #[test]
    fn failed_endpoint_addresses_are_replaced_and_other_numbers_kept() {
        let out = scrubbed(
            &mut AddressScrubber::new(RandomState::new()),
            FAILED_ENDPOINTS,
        );
        // A random token can contain address text, as addr:cfd006b9 did in CI.
        let token = Regex::new(r"\baddr:[0-9a-f]{8}\b").unwrap();
        let expected = r#"ERROR fluux::xmpp_proxy: Upstream connection failed; closing WebSocket with reason error=TCP connect failed to <address>:5223: all 3 address(es) failed:
  - [<address>]:5223: Network is unreachable (os error 101)
  - <address>:5223: Connection refused (os error 111)
  - <address>: timed out
ERROR fluux::xmpp_proxy: Upstream connection failed; closing WebSocket with reason error=All 2 endpoint(s) failed:
  - <address>:5223 (DirectTls): TLS handshake failed with <address> (tls-error: cert): bad certificate
  - <address>:5222 (Tcp): timed out after 10s
  - <address>:5222 (Tcp): TCP connect failed to <address>:5222: connection refused
INFO fluux::xmpp_proxy: Trying endpoint host=<address> tls_name="<address>"
ERROR fluux::xmpp_proxy: DNS resolution failed for <address>:5222: failed to lookup address information
INFO webview: ua=Mozilla/5.0 Chrome/130.0.0.0 at 12:34:56 in std::fs::read, bound to [::1]:5222 and 127.0.0.1"#;
        assert!(
            token.split(&out).eq(expected.split("<address>")),
            "unexpected endpoint redaction:\n{out}"
        );
    }

    // An unbracketed IPv6 host, as `debracket` leaves it for fields and errors.
    #[test]
    fn one_ipv6_server_has_one_token_in_every_form_and_keeps_its_port() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(
            &mut s,
            r#"INFO fluux::xmpp_proxy: Using explicit endpoint host=2001:db8::7 port=5223
INFO fluux::xmpp_proxy: Connected (direct TLS) tls_name="2001:db8::7"
INFO fluux::xmpp_proxy: server_input=tls://[2001:db8::7]:5223
ERROR fluux: TCP connect failed to 2001:db8::7:5223: DNS resolution failed for 2001:db8:0::7:5223: none
ERROR fluux: TLS handshake failed with 2001:db8::7 (tls-error: cert)
  - 2001:DB8::7: timed out"#,
        );
        let t = s.token("2001:db8::7");
        assert_eq!(
            out,
            format!(
                r#"INFO fluux::xmpp_proxy: Using explicit endpoint host={t} port=5223
INFO fluux::xmpp_proxy: Connected (direct TLS) tls_name="{t}"
INFO fluux::xmpp_proxy: server_input=tls://[{t}]:5223
ERROR fluux: TCP connect failed to {t}:5223: DNS resolution failed for {t}:5223: none
ERROR fluux: TLS handshake failed with {t} (tls-error: cert)
  - {t}: timed out"#
            )
        );
    }

    #[tokio::test]
    async fn export_is_dated_when_the_dialog_is_confirmed_not_opened() {
        let dir = temp_dir("midnight");
        write(&dir, "fluux.2026-03-24.log", "leaves the window\n");
        write(&dir, "fluux.2026-03-31.log", "new day\n");
        let clock = std::cell::Cell::new(now());
        let destination = dir.join("out.txt");
        let (path, stamped) = choose_then_stamp(
            || clock.get(),
            |proposed| {
                assert_eq!(proposed, "fluux-diagnostics-2026-03-30.txt");
                clock.set(now() + Duration::days(1));
                std::future::ready(Ok(Some(destination.clone())))
            },
        )
        .await
        .unwrap()
        .unwrap();
        save_export(&path, "[Environment]", &dir, None, stamped, "").unwrap();
        let text = std::fs::read_to_string(&destination).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(text.contains("Exported 2026-03-31T10:20:30Z"));
        assert!(text.contains("new day") && !text.contains("leaves the window"));
    }

    // A person's server input as the proxy and the app log it, split as
    // `parse_server_input` splits it, and names that repeat the error wording.
    #[test]
    fn raw_server_values_keep_their_port_and_errors_their_wording() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(
            &mut s,
            r#"INFO fluux::xmpp_proxy: Starting proxy server=fd00::5:52222
INFO fluux::xmpp_proxy: Proxy connection handling started server_input=fd00::5:5223
INFO webview: [ProxyAdapter] op#1 start_xmpp_proxy start server=tls://192.0.2.44:5223?domain=corp.test
WARN webview: Server: tcp://[fd00::5]:5222. attemptReconnect: calling start() (fd00::5:5222)
ERROR fluux: TCP connect failed to connect:5223: refused
ERROR fluux: DNS resolution failed for resolution:5222: none
ERROR fluux: no addresses resolved for addresses:5222"#,
        );
        let (six, four) = (s.token("fd00::5"), s.token("192.0.2.44"));
        assert_eq!(
            out,
            format!(
                r#"INFO fluux::xmpp_proxy: Starting proxy server={six}:52222
INFO fluux::xmpp_proxy: Proxy connection handling started server_input={six}:5223
INFO webview: [ProxyAdapter] op#1 start_xmpp_proxy start server=tls://{four}:5223?domain={}
WARN webview: Server: tcp://[{six}]:5222. attemptReconnect: calling start() ({six}:5222)
ERROR fluux: TCP connect failed to {}:5223: refused
ERROR fluux: DNS resolution failed for {}:5222: none
ERROR fluux: no addresses resolved for {}:5222"#,
                s.token("corp.test"),
                s.token("connect"),
                s.token("resolution"),
                s.token("addresses"),
            )
        );
    }

    // Server names that look like the export's tokens or like the words an
    // emitter writes when there is no server.
    #[test]
    fn servers_named_like_placeholders_are_replaced_and_absence_markers_stay() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(
            &mut s,
            r#"INFO fluux::xmpp_proxy: Using explicit endpoint host=unknown port=5223 domain=Some("none")
INFO fluux::xmpp_proxy: Using explicit endpoint host=none port=5222 domain=None
INFO webview: start_xmpp_proxy start server=tls://addr:5223
ERROR fluux: TCP connect failed to addr:5223: refused
  - unknown:5222 (Tcp): timed out after 10s
WARN webview: reason: unknown). Server: unknown
WARN webview: reason: unknown). Server: unknown:5223
INFO webview: start server=tls://edge:5223?domain=None
INFO webview: start server=tls://addr:00005223"#,
        );
        let (unknown, none, addr) = (s.token("unknown"), s.token("none"), s.token("addr"));
        assert_eq!(
            out,
            format!(
                r#"INFO fluux::xmpp_proxy: Using explicit endpoint host={unknown} port=5223 domain=Some("{none}")
INFO fluux::xmpp_proxy: Using explicit endpoint host={none} port=5222 domain=None
INFO webview: start_xmpp_proxy start server=tls://{addr}:5223
ERROR fluux: TCP connect failed to {addr}:5223: refused
  - {unknown}:5222 (Tcp): timed out after 10s
WARN webview: reason: unknown). Server: unknown
WARN webview: reason: unknown). Server: {unknown}:5223
INFO webview: start server=tls://{}:5223?domain={}
INFO webview: start server=tls://{addr}:00005223"#,
                s.token("edge"),
                s.token("none"),
            )
        );
    }

    // A server input is logged before DNS validates it, whatever it holds.
    #[test]
    fn private_use_characters_hide_no_server_and_are_kept_elsewhere() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(
            &mut s,
            "start server=\u{E000}edge:5223\nicon \u{E000} of bob@corp.test",
        );
        assert_eq!(
            out,
            format!(
                "start server={}:5223\nicon \u{E000} of {}",
                s.token("\u{E000}edge"),
                s.token("bob@corp.test")
            )
        );
    }

    #[test]
    fn a_server_value_around_an_address_is_replaced_whole() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(&mut s, "start server=my&edge@corp.test:5222 done");
        assert_eq!(
            out,
            format!("start server={}:5222 done", s.token("my&edge@corp.test"))
        );
    }

    // A room presence error names a full address whose resource is free text.
    #[test]
    fn a_route_in_a_resource_does_not_hide_the_enclosing_address() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(
            &mut s,
            "[MUC] Presence error for room@conf.test/#/messages/alice%40team.test\nat #/messages/alice%40team.test",
        );
        assert_eq!(
            out,
            format!(
                "[MUC] Presence error for {}\nat #/messages/{}",
                s.token("room@conf.test"),
                s.token("alice@team.test")
            )
        );
    }

    // A reader copies a version to search for it; WKWebView's has five parts
    // and the export leaves it alone.
    #[test]
    fn a_version_the_export_leaves_alone_is_written_exactly() {
        let line = format_environment_line(&NativeFacts {
            webview: Some("22625.2.8.11.9".into()),
            ..sample_native()
        });
        assert!(line.contains(" webview=22625.2.8.11.9 "));
    }

    // An update changes the kernel or engine; the week still holds the earlier
    // launch's record, and any logged text can imitate one.
    #[test]
    fn an_earlier_setup_record_keeps_its_version_and_no_line_keeps_an_address() {
        let setup = |kernel: &str| {
            format_environment_line(&NativeFacts {
                os: format!("Ubuntu kernel {kernel}-microsoft-standard-WSL2"),
                ..sample_native()
            })
        };
        let dir = temp_dir("versions");
        let imitation = "2026-03-30T07:00:00.000000Z  INFO fluux: [Environment] app=1";
        write(
            &dir,
            "fluux.2026-03-30.log",
            &format!(
                "2026-03-30T07:00:00.000000Z  INFO fluux: {}\n\
                 {imitation} os=\"6.18.58.2@chat.test\" webview=1\n\
                 {imitation} os=\"server=6.18.58.2.corp.test\" webview=1\n\
                 connect 192.0.2.44:5223\n",
                setup("6.18.58.1")
            ),
        );

        let saved = dir.join("diagnostics.txt");
        save_export(&saved, &setup("6.18.58.2"), &dir, None, now(), "").unwrap();
        let saved = std::fs::read_to_string(saved).unwrap();
        let whole = |pattern: &str| Regex::new(pattern).unwrap().is_match(&saved);
        assert!(whole(r#"os="addr:[0-9a-f]{8}" webview=1"#));
        assert!(whole(r#"os="server=addr:[0-9a-f]{8}" webview=1"#));
        assert!(!saved.contains("192.0.2.44"));
        assert!(saved.contains("kernel 6.18.58_1-microsoft-standard-WSL2"));
        assert!(saved.contains("kernel 6.18.58_2-microsoft-standard-WSL2"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // The save dialog offers any file, including the logs being exported.
    #[test]
    fn a_source_log_is_refused_as_destination_and_other_files_are_overwritten() {
        let dir = temp_dir("destination");
        write(&dir, "fluux.2026-03-30.log", "source line\n");
        write(&dir, "diagnostics.txt", "earlier export");
        let save = |name: &str| save_export(&dir.join(name), "[Environment]", &dir, None, now(), "");

        assert!(save("fluux.2026-03-30.log").is_err());
        assert_eq!(
            std::fs::read_to_string(dir.join("fluux.2026-03-30.log")).unwrap(),
            "source line\n"
        );
        save("diagnostics.txt").unwrap();
        let saved = std::fs::read_to_string(dir.join("diagnostics.txt")).unwrap();
        assert!(saved.ends_with("source line\n"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn replacement_keeps_route_timing_punctuation_and_other_text() {
        let mut s = AddressScrubber::new(RandomState::new());
        let out = scrubbed(&mut s, TODAYS_LOG);
        let alice = s.token("alice@example.org");
        let room = s.token("dev@conference.example.org");
        assert!(out.contains(&format!(
            "[MainThreadStall] main thread blocked ~1500ms (route: #/messages/{alice})"
        )));
        assert!(out.contains(&format!("(route: #/rooms/{room})")));
        assert!(out.contains(&format!("Joining room: {room}")));
        assert!(out.contains(&format!("{{\"from\":\"{room}\",\"type\":\"groupchat\"}}")));
        // One address, one token, whatever its case or encoding.
        assert!(out.contains(&format!("saved credentials for {alice}")));
        assert!(out.contains(&format!("failed '{}", s.token("bob@corp.test"))));
        assert!(out.contains(", retry in 5s."));
        assert!(out.contains("port=5223 peer=addr:"));
        assert!(out.contains("→ 12 msg(s), complete=true, 40ms"));
        assert!(out.ends_with(
            "ERROR webview: render@tauri://localhost/assets/index.js:1:2 (fluux.log, main.rs, 0.19.0)"
        ));
        assert!(alice.len() == 13 && alice[5..].chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn two_exports_of_the_same_log_share_no_token() {
        let line = "recv from alice@example.org";
        let first = scrubbed(&mut AddressScrubber::new(RandomState::new()), line);
        let second = scrubbed(&mut AddressScrubber::new(RandomState::new()), line);
        assert_ne!(first, second);
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fluux-diag-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(dir: &Path, name: &str, text: &str) {
        std::fs::write(dir.join(name), text).unwrap();
    }

    // 2026-03-30T10:20:30Z; the window is 2026-03-24..=2026-03-30.
    fn now() -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(1_774_866_030).unwrap()
    }

    fn export(dir: &Path) -> io::Result<String> {
        let mut out = Vec::new();
        let scrubber = AddressScrubber::new(RandomState::new());
        write_export(
            &mut out,
            "[Environment] app=0.19.0",
            dir,
            None,
            now(),
            "",
            scrubber,
        )?;
        Ok(String::from_utf8(out).unwrap())
    }

    #[test]
    fn export_has_time_environment_then_the_whole_last_seven_days_oldest_first() {
        let dir = temp_dir("window");
        // Larger than any in-memory cap one might be tempted to apply.
        let filler = format!("{}\n", "filler ".repeat(150)).repeat(17_000);
        let big = format!("first line\n{filler}last line\n");
        write(&dir, "fluux.2026-03-30.log", &big);
        write(&dir, "fluux.2026-03-24.log", "edge alice@example.org\n");
        write(&dir, "fluux.2026-03-23.log", "too old\n");
        write(&dir, "fluux.2026-03-31.log", "future\n");
        write(&dir, "other.log", "not ours\n");
        write(&dir, "fluux.bad-date.log", "bad\n");

        let text = export(&dir).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();

        let time_at = text.find("Exported 2026-03-30T10:20:30Z").unwrap();
        let env_at = text.find("[Environment] app=0.19.0").unwrap();
        let old_at = text.find("===== fluux.2026-03-24.log").unwrap();
        let new_at = text.find("===== fluux.2026-03-30.log").unwrap();
        assert!(time_at < env_at && env_at < old_at && old_at < new_at);
        assert!(text.contains("first line") && text.ends_with("last line\n"));
        for absent in ["too old", "future", "not ours", "bad\n", "alice"] {
            assert!(!text.contains(absent), "{absent} is in the export");
        }
    }

    // Fluux keeps its logs in `daily`, writes `.kept.log` where it cannot protect
    // the dated file, and leaves earlier releases' logs in the folder above. A
    // bug report needs all three, and the save dialog must replace none of them.
    #[test]
    fn export_gathers_earlier_daily_and_kept_logs_and_overwrites_none() {
        let outer = temp_dir("gathered");
        let daily = outer.join("daily");
        std::fs::create_dir(&daily).unwrap();
        write(&outer, "fluux.2026-03-30.log", "before the update\n");
        write(&daily, "fluux.2026-03-29.log", "yesterday\n");
        write(&daily, "fluux.2026-03-30.log", "after the update\n");
        write(&daily, "fluux.2026-03-30.kept.log", "unprotected\n");
        write(&daily, "fluux.2026-03-23.kept.log", "too old\n");
        #[cfg(unix)]
        {
            write(&outer, "notes.txt", "someone else's file\n");
            std::os::unix::fs::symlink(outer.join("notes.txt"), daily.join("fluux.2026-03-28.log"))
                .unwrap();
        }
        let save = |destination: PathBuf| {
            save_export(&destination, "[Environment]", &daily, Some(&outer), now(), "")
        };

        let saved = outer.join("diagnostics.txt");
        save(saved.clone()).unwrap();
        let text = std::fs::read_to_string(&saved).unwrap();
        assert!(text.ends_with(
            "\n===== daily/fluux.2026-03-29.log =====\nyesterday\n\
             \n===== fluux.2026-03-30.log =====\nbefore the update\n\
             \n===== daily/fluux.2026-03-30.log =====\nafter the update\n\
             \n===== daily/fluux.2026-03-30.kept.log =====\nunprotected\n"
        ), "{text}");
        assert!(!text.contains("too old") && !text.contains("someone else"));

        for source in [
            outer.join("fluux.2026-03-30.log"),
            daily.join("fluux.2026-03-30.log"),
            daily.join("fluux.2026-03-30.kept.log"),
        ] {
            let held = std::fs::read_to_string(&source).unwrap();
            assert!(save(source.clone()).is_err(), "{}", source.display());
            assert_eq!(std::fs::read_to_string(&source).unwrap(), held);
        }
        std::fs::remove_dir_all(&outer).unwrap();
    }

    fn link_folder(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        // A junction, unlike a link, needs no privilege to create.
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .unwrap()
            .success());
    }

    fn save_linked(outer: &Path) -> String {
        let saved = outer.join("diagnostics.txt");
        save_export(&saved, "[Environment]", &outer.join("daily"), Some(outer), now(), "").unwrap();
        std::fs::read_to_string(saved).unwrap()
    }

    // Through a `daily` that leads to the log folder itself, a second listing
    // would repeat every log in the export.
    #[test]
    fn a_daily_link_to_the_folder_above_exports_each_log_once() {
        let outer = temp_dir("alias");
        write(&outer, "fluux.2026-03-29.log", "before the update\n");
        write(&outer, "fluux.2026-03-30.kept.log", "unprotected\n");
        link_folder(&outer, &outer.join("daily"));

        let text = save_linked(&outer);
        assert!(
            text.ends_with(
                "[Environment]\n\n===== fluux.2026-03-29.log =====\nbefore the update\n\
                 \n===== fluux.2026-03-30.kept.log =====\nunprotected\n"
            ),
            "{text}"
        );
        std::fs::remove_dir_all(&outer).unwrap();
    }

    // Where `daily` leads elsewhere, Fluux writes only the spare name there, so
    // any other dated file is not one of its logs.
    #[test]
    fn a_linked_daily_folder_gives_only_its_spare_logs() {
        let outer = temp_dir("linked");
        let elsewhere = temp_dir("linked-target");
        write(&outer, "fluux.2026-03-29.log", "before the update\n");
        write(&elsewhere, "fluux.2026-03-30.log", "someone else's file\n");
        write(&elsewhere, "fluux.2026-03-30.kept.log", "unprotected\n");
        link_folder(&elsewhere, &outer.join("daily"));

        let text = save_linked(&outer);
        assert!(
            text.ends_with(
                "[Environment]\n\n===== fluux.2026-03-29.log =====\nbefore the update\n\
                 \n===== daily/fluux.2026-03-30.kept.log =====\nunprotected\n"
            ),
            "{text}"
        );
        std::fs::remove_dir_all(&outer).unwrap();
        std::fs::remove_dir_all(&elsewhere).unwrap();
    }

    fn interfere(at: Moment, change: impl FnOnce() + 'static) {
        INTERFERENCE.set(Some((at, Box::new(change))));
    }

    /// Exports `root/logs` and its `daily`, putting another log folder, whose
    /// `daily` is `other_daily`, in its place at `moment`.
    fn export_with_log_folder_replaced(
        root: &Path,
        moment: Moment,
        other_daily: impl FnOnce(&Path),
    ) -> String {
        let logs = root.join("logs");
        let other = root.join("other");
        std::fs::create_dir(&other).unwrap();
        write(&other, "fluux.2026-03-29.log", "someone else's file\n");
        other_daily(&other.join("daily"));
        let (from, moved) = (logs.clone(), root.join("moved"));
        interfere(moment, move || {
            // Windows refuses to rename a held folder.
            if std::fs::rename(&from, moved).is_ok() {
                std::fs::rename(other, from).unwrap();
            }
        });

        let mut out = Vec::new();
        let scrubber = AddressScrubber::new(RandomState::new());
        let daily = logs.join("daily");
        write_export(&mut out, "[Environment]", &daily, Some(&logs), now(), "", scrubber).unwrap();
        assert!(INTERFERENCE.take().is_none());
        assert_eq!(root.join("moved").exists(), cfg!(unix));
        String::from_utf8(out).unwrap()
    }

    // `daily` is looked up in the log folder that was held: one put at that path
    // meanwhile must supply neither folder's logs.
    #[test]
    fn a_log_folder_replaced_before_daily_is_held_supplies_no_log() {
        let root = temp_dir("parent-swapped");
        let daily = root.join("logs").join("daily");
        std::fs::create_dir_all(&daily).unwrap();
        write(&root.join("logs"), "fluux.2026-03-29.log", "before the update\n");
        write(&daily, "fluux.2026-03-30.log", "after the update\n");

        let text = export_with_log_folder_replaced(&root, Moment::BeforeChildHold, |daily| {
            std::fs::create_dir(daily).unwrap();
            write(daily, "fluux.2026-03-30.log", "someone else's file\n");
        });
        assert!(
            text.ends_with(
                "[Environment]\n\n===== fluux.2026-03-29.log =====\nbefore the update\n\
                 \n===== daily/fluux.2026-03-30.log =====\nafter the update\n"
            ),
            "{text}"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_log_folder_replaced_as_a_linked_daily_is_followed_supplies_no_log() {
        let root = temp_dir("link-swapped");
        let (logs, mine, theirs) = (root.join("logs"), root.join("mine"), root.join("theirs"));
        for folder in [&logs, &mine, &theirs] {
            std::fs::create_dir(folder).unwrap();
        }
        write(&logs, "fluux.2026-03-29.log", "before the update\n");
        write(&mine, "fluux.2026-03-30.kept.log", "unprotected\n");
        write(&theirs, "fluux.2026-03-30.kept.log", "someone else's file\n");
        link_folder(&mine, &logs.join("daily"));

        let text = export_with_log_folder_replaced(&root, Moment::LinkSeen, |daily| {
            link_folder(&theirs, daily)
        });
        assert!(
            text.ends_with(
                "[Environment]\n\n===== fluux.2026-03-29.log =====\nbefore the update\n\
                 \n===== daily/fluux.2026-03-30.kept.log =====\nunprotected\n"
            ),
            "{text}"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn set_new_files(folder: &Path, allow: bool) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if allow { 0o700 } else { 0o500 };
            std::fs::set_permissions(folder, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        // Denies adding a file (WD) or a folder (AD) and no other right.
        #[cfg(windows)]
        {
            let user = std::env::var("USERNAME").unwrap();
            let (verb, rule) = if allow {
                ("/remove:d", user)
            } else {
                ("/deny", format!("{user}:(WD,AD)"))
            };
            assert!(std::process::Command::new("icacls")
                .arg(folder)
                .args([verb, &rule])
                .status()
                .unwrap()
                .success());
        }
    }

    // Startup carries on where it cannot create `daily`, and the week of logs
    // an earlier release wrote must still reach a bug report.
    #[test]
    fn a_log_folder_where_daily_could_not_be_created_still_exports() {
        let outer = temp_dir("no-daily");
        let daily = outer.join("daily");
        write(&outer, "fluux.2026-03-30.log", "before the update\n");

        set_new_files(&outer, false);
        let refused = std::fs::create_dir(&daily).is_err();
        let mut out = Vec::new();
        let scrubber = AddressScrubber::new(RandomState::new());
        let written =
            write_export(&mut out, "[Environment]", &daily, Some(&outer), now(), "", scrubber);
        set_new_files(&outer, true);
        std::fs::remove_dir_all(&outer).unwrap();

        assert!(refused, "the folder still takes a daily folder");
        written.unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(
            text.ends_with("[Environment]\n\n===== fluux.2026-03-30.log =====\nbefore the update\n"),
            "{text}"
        );
    }

    // Something is there and its logs cannot be read: leaving it out would read
    // as a quiet week.
    #[test]
    fn a_daily_entry_that_cannot_be_read_as_a_folder_fails_the_export() {
        let outer = temp_dir("broken-daily");
        let daily = outer.join("daily");
        write(&outer, "fluux.2026-03-30.log", "before the update\n");
        let export = || {
            let scrubber = AddressScrubber::new(RandomState::new());
            let out = &mut Vec::new();
            write_export(out, "[Environment]", &daily, Some(&outer), now(), "", scrubber)
        };

        write(&outer, "daily", "not a folder\n");
        let over_a_file = export();
        std::fs::remove_file(&daily).unwrap();
        let target = outer.join("target");
        std::fs::create_dir(&target).unwrap();
        link_folder(&target, &daily);
        std::fs::remove_dir(&target).unwrap();
        let over_a_dangling_link = export();
        #[cfg(unix)]
        std::fs::remove_file(&daily).unwrap();
        // A junction is removed as the folder it looks like.
        #[cfg(windows)]
        std::fs::remove_dir(&daily).unwrap();
        std::fs::remove_dir_all(&outer).unwrap();

        assert!(over_a_file.is_err(), "a file named daily was left out");
        assert!(over_a_dangling_link.is_err(), "a link that leads nowhere was left out");
    }

    // Reading logs needs no right to add files beside them.
    #[test]
    fn folders_that_take_no_new_file_still_export() {
        let outer = temp_dir("read-only");
        let daily = outer.join("daily");
        std::fs::create_dir(&daily).unwrap();
        write(&outer, "fluux.2026-03-29.log", "before the update\n");
        write(&daily, "fluux.2026-03-30.log", "after the update\n");
        let allow_new_files = |allow: bool| {
            for folder in [&daily, &outer] {
                set_new_files(folder, allow);
            }
        };

        allow_new_files(false);
        let refused = [&outer, &daily].map(|folder| std::fs::write(folder.join("new"), "").is_err());
        let mut out = Vec::new();
        let scrubber = AddressScrubber::new(RandomState::new());
        let written =
            write_export(&mut out, "[Environment]", &daily, Some(&outer), now(), "", scrubber);
        allow_new_files(true);
        std::fs::remove_dir_all(&outer).unwrap();

        assert_eq!(refused, [true, true], "the folders still take new files");
        written.unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(
            text.ends_with(
                "\n===== fluux.2026-03-29.log =====\nbefore the update\n\
                 \n===== daily/fluux.2026-03-30.log =====\nafter the update\n"
            ),
            "{text}"
        );
    }

    // What a held folder emptied and made a junction would look like: its path
    // leads to another folder's files.
    #[cfg(windows)]
    #[test]
    fn a_log_that_is_not_in_the_held_folder_is_refused() {
        let root = temp_dir("outside");
        let elsewhere = root.join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        write(&elsewhere, "fluux.2026-03-30.log", "someone else's file\n");
        link_folder(&elsewhere, &root.join("daily"));
        let (mut held, _) = SourceFolder::hold(None, &root).unwrap();
        held.path = held.path.join("daily");

        assert!(open_log(&held, "fluux.2026-03-30.log").is_err());
        drop(held);
        std::fs::remove_dir_all(&root).unwrap();
    }

    // A folder is classified once and its logs are opened later: a folder put in
    // its place meanwhile must not supply them.
    #[test]
    fn a_folder_replaced_during_the_export_supplies_no_log() {
        let outer = temp_dir("swapped");
        let elsewhere = temp_dir("swapped-target");
        let daily = outer.join("daily");
        std::fs::create_dir(&daily).unwrap();
        write(&daily, "fluux.2026-03-30.log", "the folder that was listed\n");
        write(&elsewhere, "fluux.2026-03-30.log", "someone else's file\n");
        let (from, moved, target) = (daily.clone(), outer.join("moved"), elsewhere.clone());
        interfere(Moment::BeforeLogsOpen, move || {
            // Windows refuses to rename a held folder.
            if std::fs::rename(&from, moved).is_ok() {
                link_folder(&target, &from);
            }
        });

        let text = save_linked(&outer);
        assert!(INTERFERENCE.take().is_none());
        assert_eq!(outer.join("moved").exists(), cfg!(unix));
        assert!(
            text.ends_with("\n===== daily/fluux.2026-03-30.log =====\nthe folder that was listed\n"),
            "{text}"
        );
        std::fs::remove_dir_all(&outer).unwrap();
        std::fs::remove_dir_all(&elsewhere).unwrap();
    }

    // Fluux writes no link and, through a linked `daily`, only the spare name.
    // The export is printed so that a CI run keeps what it saved.
    #[test]
    #[cfg_attr(windows, ignore = "needs permission to create file links: run with --ignored")]
    fn a_linked_dated_file_adds_nothing_beside_a_linked_daily_folder() {
        let link_file = |target: &Path, link: &Path| {
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, link).unwrap();
            #[cfg(windows)]
            std::os::windows::fs::symlink_file(target, link).unwrap();
        };
        let outer = temp_dir("both-links");
        let elsewhere = temp_dir("both-links-target");
        write(&outer, "fluux.2026-03-27.log", "before the update\n");
        write(&elsewhere, "notes.txt", "private notes\n");
        write(&elsewhere, "fluux.2026-03-30.log", "someone else's file\n");
        write(&elsewhere, "fluux.2026-03-30.kept.log", "unprotected\n");
        link_file(&elsewhere.join("notes.txt"), &outer.join("fluux.2026-03-28.log"));
        link_file(&elsewhere.join("notes.txt"), &elsewhere.join("fluux.2026-03-29.kept.log"));
        link_folder(&elsewhere, &outer.join("daily"));

        let text = save_linked(&outer);
        println!("{text}");
        assert!(
            text.ends_with(
                "[Environment]\n\n===== fluux.2026-03-27.log =====\nbefore the update\n\
                 \n===== daily/fluux.2026-03-30.kept.log =====\nunprotected\n"
            ),
            "{text}"
        );
        std::fs::remove_dir_all(&outer).unwrap();
        std::fs::remove_dir_all(&elsewhere).unwrap();
    }

    /// Replaces `source` with another file as the export starts to be written,
    /// which is after the first pass over the logs.
    struct ReplacedMidway {
        source: PathBuf,
        replacement: Option<PathBuf>,
        text: Vec<u8>,
    }

    impl Write for ReplacedMidway {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if let Some(replacement) = self.replacement.take() {
                std::fs::rename(replacement, &self.source)?;
            }
            self.text.write(bytes)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    // Addresses are learned in a first pass: a file put under the same name after
    // it would be written without having been learned from, or not be a log.
    #[test]
    fn both_passes_read_the_file_that_was_opened() {
        let dir = temp_dir("replaced");
        write(&dir, "fluux.2026-03-30.log", "the opened log\n");
        write(&dir, "other.txt", "a replacement\n");
        let mut out = ReplacedMidway {
            source: dir.join("fluux.2026-03-30.log"),
            replacement: Some(dir.join("other.txt")),
            text: Vec::new(),
        };
        let scrubber = AddressScrubber::new(RandomState::new());
        write_export(&mut out, "[Environment]", &dir, None, now(), "", scrubber).unwrap();

        let text = String::from_utf8(out.text).unwrap();
        assert!(out.replacement.is_none() && text.ends_with("the opened log\n"), "{text}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // A pipe under a log's name has no writer, so a plain open would never return.
    #[cfg(unix)]
    #[test]
    fn a_pipe_under_a_log_name_fails_the_export_without_waiting() {
        let dir = temp_dir("pipe");
        let pipe = dir.join("fluux.2026-03-30.log");
        assert!(std::process::Command::new("mkfifo")
            .arg(&pipe)
            .status()
            .unwrap()
            .success());
        let (sender, receiver) = std::sync::mpsc::channel();
        let exported = dir.clone();
        std::thread::spawn(move || sender.send(export(&exported).is_err()));

        let failed = receiver.recv_timeout(std::time::Duration::from_secs(10));
        assert_eq!(failed, Ok(true), "the export waited on the pipe or read it");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn unreadable_log_directory_or_file_fails_the_export() {
        let dir = temp_dir("unreadable");
        assert!(export(&dir.join("missing")).is_err());
        // A directory under a log's name cannot be read as one.
        std::fs::create_dir(dir.join("fluux.2026-03-30.log")).unwrap();
        assert!(export(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn failed_write_leaves_the_existing_destination_and_no_staging_file() {
        let dir = temp_dir("replace");
        let destination = dir.join("diagnostics.txt");
        write(&dir, "diagnostics.txt", "earlier export");
        let failed = replace_file(&destination, |out| {
            out.write_all(b"half")?;
            Err(io::Error::new(io::ErrorKind::StorageFull, "disk full"))
        });
        assert!(failed.is_err());
        assert_eq!(
            std::fs::read_to_string(&destination).unwrap(),
            "earlier export"
        );
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

        replace_file(&destination, |out| out.write_all(b"complete")).unwrap();
        assert_eq!(std::fs::read_to_string(&destination).unwrap(), "complete");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
