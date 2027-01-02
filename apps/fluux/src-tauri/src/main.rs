// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(test)]
#[path = "ios/notification_previews.rs"]
mod ios_notification_previews;

// Exercise the mobile inbox's filesystem contract in the native host test suite.
#[cfg(test)]
#[path = "../plugins/share-inbox/src/inbox.rs"]
mod share_inbox_tests;

// Shared credential operations; macOS stores their logical accounts in one item.
mod credentials;
mod e2ee_store;
// Refusals of keychain items, answered on every platform for the OpenPGP key storage.
mod keychain_refusal;
#[cfg(any(target_os = "macos", test))]
mod macos_menu_quit;
#[cfg(any(target_os = "macos", test))]
mod macos_secrets;
#[cfg(target_os = "macos")]
mod macos_termination;

// The iOS localStorage file format, tested in the native host test suite.
#[cfg(test)]
mod native_storage;

// Native startup policy is independent of React, XMPP and storage.
#[cfg(any(target_os = "macos", test))]
mod startup_recovery;

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod linux_graphics;

// Linux: runs before main(), and so before any other code.
#[cfg(target_os = "linux")]
#[ctor::ctor(unsafe)]
fn set_linux_webkit_env() {
    // Keep the loopback hop to the local XMPP bridge off any system-wide proxy.
    // Must run before WebKitGTK/libsoup initializes its proxy resolver.
    ensure_loopback_no_proxy();
}

/// Ensure the loopback hop to Fluux's local XMPP bridge is never routed through a
/// system-wide HTTP/SOCKS proxy.
///
/// The webview connects to a loopback WebSocket bridge (`ws://127.0.0.1` or
/// `ws://[::1]`). On hosts with a system-wide proxy — especially auto/PAC setups —
/// GLib/libsoup can fail the proxy lookup for *every* host, loopback included
/// ("Unspecified proxy lookup failure"), so the webview never reaches the bridge
/// and connecting fails outright. Merging the loopback hosts into `no_proxy`/
/// `NO_PROXY` keeps the local hop direct while leaving the user's proxy in place
/// for real hosts. Existing entries are preserved; we only append what's missing.
///
/// NOTE: `no_proxy`/`NO_PROXY` is *not* a documented contract of GIO's
/// `GProxyResolver` — it is only honored by libproxy's env-var module, and only
/// when that resolver wins. A desktop that configures a proxy via KDE/gsettings
/// (e.g. a SOCKS5 proxy on KDE) hands WebKitGTK a different resolver, so this
/// env-var write is a no-op there. This function therefore stays as a cheap
/// belt-and-suspenders layer; the authoritative loopback bypass is applied via
/// the documented WebKit API in [`apply_loopback_proxy_bypass`].
fn ensure_loopback_no_proxy() {
    const LOOPBACK: [&str; 3] = ["localhost", "127.0.0.1", "::1"];

    for var in ["no_proxy", "NO_PROXY"] {
        let existing = std::env::var(var).unwrap_or_default();
        if let Some(merged) = merge_no_proxy(&existing, &LOOPBACK) {
            std::env::set_var(var, merged);
        }
    }
}

/// Merge `hosts` into a comma-separated `no_proxy` value, preserving existing
/// entries and appending only those that are missing (case-insensitive).
/// Returns the new value when something was added, or `None` if every host was
/// already present (so the caller can skip a redundant env write).
fn merge_no_proxy(existing: &str, hosts: &[&str]) -> Option<String> {
    let mut entries: Vec<String> = existing
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let mut appended = false;
    for host in hosts {
        if !entries.iter().any(|e| e.eq_ignore_ascii_case(host)) {
            entries.push((*host).to_string());
            appended = true;
        }
    }

    appended.then(|| entries.join(","))
}

/// Pick the first usable proxy URI from an ordered list of candidate values
/// (typically the SOCKS/HTTPS/HTTP proxy environment variables). Empty or
/// whitespace-only candidates are skipped. The result is handed to WebKit as
/// the *default* proxy for non-loopback traffic so the user's declared proxy
/// keeps working for real hosts (avatars, media) while loopback stays direct.
///
/// Compiled in test builds on every platform so the ordering logic is unit
/// tested even on the macOS dev machine, where the Linux WebKit wiring below
/// is `#[cfg]`-ed out.
#[cfg(any(target_os = "linux", test))]
fn pick_proxy_uri(candidates: &[Option<String>]) -> Option<String> {
    candidates
        .iter()
        .flatten()
        .map(|s| s.trim())
        .find(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// Read the system proxy URI from the conventional environment variables, most
/// specific first. Returns `None` when none are set (so non-loopback traffic
/// goes direct — consistent with the XMPP bridge, which always connects
/// directly and never proxies its upstream TCP socket).
#[cfg(target_os = "linux")]
fn system_proxy_uri_from_env() -> Option<String> {
    let candidates: Vec<Option<String>> = [
        "all_proxy",
        "ALL_PROXY",
        "https_proxy",
        "HTTPS_PROXY",
        "http_proxy",
        "HTTP_PROXY",
    ]
    .iter()
    .map(|k| std::env::var(k).ok())
    .collect();
    pick_proxy_uri(&candidates)
}

/// Force the WebView to connect *directly* to Fluux's loopback XMPP bridge,
/// regardless of any system-wide proxy.
///
/// This is the authoritative companion to [`ensure_loopback_no_proxy`]. Where
/// the env-var approach depends on libproxy winning the resolver lottery, this
/// uses WebKit's documented `WebKitNetworkProxySettings.ignore_hosts` API: we
/// switch the context's website data manager to CUSTOM proxy mode, list the
/// loopback addresses as direct-connect hosts, and preserve any env-declared
/// proxy as the default for real hosts. The loopback URL is advertised as the
/// IPv4 literal `ws://127.0.0.1:PORT` (see `LOOPBACK_BIND_ORDER`), so the
/// `127.0.0.1` entry matches per WebKit's IP-vs-hostname exclusion rules;
/// `localhost` and `::1` cover the fallback bind.
///
/// Best-effort: failures are logged, not fatal — the env-var layer and the
/// platform's own loopback bypass still apply.
#[cfg(target_os = "linux")]
fn apply_loopback_proxy_bypass(window: &tauri::WebviewWindow) {
    use webkit2gtk::{
        NetworkProxyMode, NetworkProxySettings, WebContextExt, WebViewExt, WebsiteDataManagerExt,
    };

    let default_proxy = system_proxy_uri_from_env();
    let result = window.with_webview(move |webview| {
        // On the webkit2gtk-4.1 (GTK3/libsoup3) stack wry targets, proxy
        // settings live on the WebsiteDataManager, not the deprecated
        // WebContext setter.
        let manager = webview
            .inner()
            .web_context()
            .and_then(|ctx| ctx.website_data_manager());
        match manager {
            Some(manager) => {
                let mut settings = NetworkProxySettings::new(
                    default_proxy.as_deref(),
                    &["localhost", "127.0.0.1", "::1"],
                );
                manager.set_network_proxy_settings(NetworkProxyMode::Custom, Some(&mut settings));
                tracing::info!(
                    default_proxy = default_proxy.as_deref().unwrap_or("(direct)"),
                    "Applied loopback proxy bypass to WebView website data manager"
                );
            }
            None => {
                tracing::warn!(
                    "WebView has no website data manager; loopback proxy bypass not applied"
                );
            }
        }
    });
    if let Err(e) = result {
        tracing::warn!(error = %e, "with_webview failed; loopback proxy bypass not applied");
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
use tauri::WindowEvent;
use tauri::{Emitter, Manager, RunEvent};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tauri_plugin_window_state::{AppHandleExt, StateFlags};
// Menu support
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, PredefinedMenuItem, SubmenuBuilder};
// System tray support for Linux and Windows
#[cfg(not(target_os = "macos"))]
use keyring::Entry;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
#[cfg(any(target_os = "linux", target_os = "windows"))]
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
#[cfg(any(target_os = "linux", all(debug_assertions, target_os = "windows")))]
use tauri_plugin_deep_link::DeepLinkExt;
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
use tauri_plugin_opener::OpenerExt;

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows", test))]
mod diagnostics;
mod download;
mod identity_migration;
mod invoke_headers;
mod link_preview;
mod logging;
use logging::{
    default_log_directory, default_log_identity, earlier_log_directory, log_destination,
    open_log_writer, RedactWebSocketUrls, LOG_DAILY_DIR,
};
mod mcp;
mod notifications;
mod openpgp;
mod openpgp_backup;
mod openpgp_storage;
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod resources;
mod tls;
mod upload;
mod xmpp_proxy;

// Runtime deep-link registration is only required for Linux development and
// portable distributions; package-managed installs export a canonical desktop
// entry instead. The pure policy is compiled in tests on every platform.
#[cfg(any(target_os = "linux", test))]
mod linux_deep_link;

// Linux tray-functionality detection (pure combiner compiled everywhere; the
// DBus probe inside is Linux-only).
mod linux_tray;
mod window_behavior;
#[cfg(target_os = "windows")]
mod windows_foreground;
#[cfg(target_os = "windows")]
mod windows_tray;

#[cfg(any(target_os = "linux", target_os = "windows"))]
const MAIN_TRAY_ID: &str = "fluux-main-tray";

struct LogDirectory(std::path::PathBuf);

#[cfg(any(target_os = "linux", target_os = "windows"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayStatus {
    enabled: bool,
    available: bool,
}

#[cfg(target_os = "macos")]
mod idle {
    use std::process::Command;

    /// Get system idle time using IOKit via ioreg command
    pub fn get_idle_seconds() -> Result<u64, String> {
        let output = Command::new("ioreg")
            .args(["-c", "IOHIDSystem"])
            .output()
            .map_err(|e| {
                tracing::warn!("Idle: failed to run ioreg: {}", e);
                format!("Failed to run ioreg: {}", e)
            })?;

        let stdout = String::from_utf8_lossy(&output.stdout);

        // Find HIDIdleTime in output
        for line in stdout.lines() {
            if line.contains("HIDIdleTime") {
                // Format: "HIDIdleTime" = 1234567890 (nanoseconds)
                if let Some(pos) = line.rfind('=') {
                    let num_str = line[pos + 1..].trim();
                    if let Ok(nanos) = num_str.parse::<u64>() {
                        return Ok(nanos / 1_000_000_000);
                    }
                }
            }
        }

        tracing::warn!("Idle: HIDIdleTime not found in ioreg output");
        Err("HIDIdleTime not found".to_string())
    }
}

#[cfg(target_os = "windows")]
mod idle {
    use user_idle::UserIdle;

    pub fn get_idle_seconds() -> Result<u64, String> {
        UserIdle::get_time()
            .map(|idle| idle.as_seconds())
            .map_err(|e| {
                tracing::warn!("Idle: failed to get user idle time: {}", e);
                e.to_string()
            })
    }
}

#[cfg(target_os = "linux")]
mod idle {
    use std::ffi::CString;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use x11::xlib;
    use x11::xss;

    const UNSUPPORTED_IDLE_REASON: &str =
        "Linux idle detection unavailable (MIT-SCREEN-SAVER extension missing)";
    const QUERY_FAILED_IDLE_REASON: &str =
        "Linux idle detection unavailable (XScreenSaver query failed)";

    /// Cache XScreenSaver support so we avoid repeatedly probing an unsupported
    /// display and flooding logs.
    static HAS_XSCREENSAVER_EXTENSION: OnceLock<bool> = OnceLock::new();
    static IDLE_BACKEND_UNAVAILABLE: AtomicBool = AtomicBool::new(false);

    fn has_xscreensaver_extension() -> bool {
        *HAS_XSCREENSAVER_EXTENSION.get_or_init(|| unsafe {
            let display = xlib::XOpenDisplay(ptr::null());
            if display.is_null() {
                tracing::info!(
                    "Idle: no X11 display available, falling back to DOM idle detection"
                );
                return false;
            }

            let extension_name = CString::new("MIT-SCREEN-SAVER")
                .expect("MIT-SCREEN-SAVER extension name must not contain interior NUL bytes");
            let mut major_opcode = 0;
            let mut event_base = 0;
            let mut error_base = 0;
            // Query through Xlib directly to avoid XScreenSaver's missing-extension
            // stderr spam on desktops that do not expose MIT-SCREEN-SAVER.
            let has_extension = xlib::XQueryExtension(
                display,
                extension_name.as_ptr(),
                &mut major_opcode,
                &mut event_base,
                &mut error_base,
            ) != 0;
            xlib::XCloseDisplay(display);

            if !has_extension {
                tracing::info!(
                    "Idle: MIT-SCREEN-SAVER extension missing, falling back to DOM idle detection"
                );
            }

            has_extension
        })
    }

    pub fn get_idle_seconds() -> Result<u64, String> {
        if IDLE_BACKEND_UNAVAILABLE.load(Ordering::Relaxed) {
            return Err(UNSUPPORTED_IDLE_REASON.to_string());
        }

        if !has_xscreensaver_extension() {
            IDLE_BACKEND_UNAVAILABLE.store(true, Ordering::Relaxed);
            return Err(UNSUPPORTED_IDLE_REASON.to_string());
        }

        unsafe {
            let display = xlib::XOpenDisplay(ptr::null());
            if display.is_null() {
                IDLE_BACKEND_UNAVAILABLE.store(true, Ordering::Relaxed);
                tracing::info!(
                    "Idle: failed to open X11 display, falling back to DOM idle detection"
                );
                return Err(
                    "Linux idle detection unavailable (failed to open X11 display)".to_string(),
                );
            }

            let root = xlib::XDefaultRootWindow(display);
            let info = xss::XScreenSaverAllocInfo();
            if info.is_null() {
                xlib::XCloseDisplay(display);
                IDLE_BACKEND_UNAVAILABLE.store(true, Ordering::Relaxed);
                tracing::info!(
                    "Idle: could not allocate XScreenSaverInfo, falling back to DOM idle detection"
                );
                return Err(
                    "Linux idle detection failed (could not allocate XScreenSaverInfo)".to_string(),
                );
            }

            let status = xss::XScreenSaverQueryInfo(display, root, info);
            let idle_seconds = if status == 0 {
                IDLE_BACKEND_UNAVAILABLE.store(true, Ordering::Relaxed);
                tracing::info!("Idle: XScreenSaverQueryInfo returned status 0, falling back to DOM idle detection");
                Err(QUERY_FAILED_IDLE_REASON.to_string())
            } else {
                Ok((*info).idle as u64 / 1000)
            };

            xlib::XFree(info as *mut _);
            xlib::XCloseDisplay(display);
            idle_seconds
        }
    }
}

/// Get the system idle time in seconds
#[tauri::command]
fn get_idle_time() -> Result<u64, String> {
    idle::get_idle_seconds()
}

// Keyring service name for storing credentials. It predates the
// `net.processone` identifier and stays as is: existing items are looked up
// by service name.
#[cfg(not(target_os = "macos"))]
const KEYRING_SERVICE: &str = "com.processone.fluux";

fn log_identity_migration(report: &identity_migration::DirsReport) {
    if report.already_done {
        return;
    }
    for dir in &report.moved {
        tracing::info!("Identity migration: moved data to {}", dir.display());
    }
    for dir in &report.set_aside {
        tracing::warn!("Identity migration: kept previous {}", dir.display());
    }
    for error in &report.errors {
        tracing::error!("Identity migration: {error}; retrying on next launch");
    }
}

use credentials::StoredCredentials;

/// Classify a keyring error into a user-friendly description.
/// macOS wraps most keychain errors as PlatformFailure with the raw Security
/// framework message (e.g., "User canceled the operation", "The specified item
/// already exists in the keychain"). This function checks the error string to
/// provide a clearer diagnosis.
#[cfg(not(target_os = "macos"))]
fn classify_keyring_error(e: &keyring::Error, operation: &str) -> String {
    let msg = e.to_string();
    if msg.contains("User canceled") || msg.contains("user canceled") {
        format!("Keychain access denied by user during {}", operation)
    } else if msg.contains("already exists") {
        // This can also surface when access is denied on some macOS versions
        format!(
            "Keychain access conflict during {} (item may exist or access was denied)",
            operation
        )
    } else {
        match e {
            keyring::Error::NoStorageAccess(_) => {
                format!(
                    "Keychain locked or inaccessible during {}: {}",
                    operation, msg
                )
            }
            keyring::Error::PlatformFailure(_) => {
                format!("Keychain platform error during {}: {}", operation, msg)
            }
            _ => format!("Keychain error during {}: {}", operation, msg),
        }
    }
}

/// Starts a credential command error when the keyring could not be reached:
/// locked, its unlock prompt dismissed, or (Linux) no Secret Service running.
/// What it holds is then unknown, so the webview keeps its saved-credentials
/// hint and a later start with the keyring available still signs in.
/// `apps/fluux/src/utils/keychain.ts` reads the same prefix.
#[cfg(not(target_os = "macos"))]
const KEYCHAIN_UNAVAILABLE_PREFIX: &str = "keychain-unavailable:";

/// Describe a keyring error for the credential commands, marking the errors
/// that mean the keyring could not be reached rather than an answer from it.
#[cfg(not(target_os = "macos"))]
fn credential_error(e: &keyring::Error, operation: &str) -> String {
    let desc = classify_keyring_error(e, operation);
    match e {
        keyring::Error::NoStorageAccess(_) | keyring::Error::PlatformFailure(_) => {
            format!("{KEYCHAIN_UNAVAILABLE_PREFIX} {desc}")
        }
        _ => desc,
    }
}

/// The Windows Credential Manager or Linux Secret Service entries of one
/// keyring service, holding the credential layout of `credentials.rs`.
/// Windows cannot list this service alone: `CredEnumerateW` filters only by
/// a target prefix, and `keyring` puts the account first in the target. Its
/// erase reaches the accounts the app names, and its sweep, until one
/// succeeds on this PC, every entry of the service a listing of all
/// credentials finds.
#[cfg(not(target_os = "macos"))]
struct DesktopKeyring {
    service: &'static str,
    /// Where Windows records that a sweep succeeded on this PC. Without
    /// one, its sweep fails without listing.
    #[cfg(windows)]
    sweep_mark: Option<std::path::PathBuf>,
    /// Set once a sweep succeeded in this run, even if its mark could not
    /// be saved.
    #[cfg(windows)]
    swept: &'static std::sync::atomic::AtomicBool,
}

/// Windows: the sweep mark in the app's local data folder, set at startup.
/// The local folder, not the roaming one, since the sweep covers the
/// credentials of this PC.
#[cfg(windows)]
static CREDENTIAL_SWEEP: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[cfg(windows)]
static CREDENTIALS_SWEPT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(any(windows, test))]
const CREDENTIAL_SWEEP_FILE: &str = "earlier-sign-ins-swept";

/// What the sweep mark holds once a sweep succeeded. A mark written before
/// the listing holds nothing until the sweep records how it ended.
#[cfg(any(windows, test))]
const SWEPT: &[u8] = b"swept";

/// What the sweep mark holds once a sweep failed, so the next one lists
/// again. Written rather than removing the mark, which Windows can refuse
/// while it lets the mark be written.
#[cfg(any(windows, test))]
const SWEEP_FAILED: &[u8] = b"failed";

/// Sweeps the sign-ins `listing` finds among every credential of this
/// Windows user unless `mark` or `swept` records a sweep that succeeded:
/// `listing` keeps, as its target and account, each entry the filter it is
/// handed accepts, those of `service` whose user name is their account and
/// whose account holds credentials, and `delete` removes each under its
/// exact target, so an entry the filter refused is not reached under another
/// spelling. While the mark cannot be read or written, nothing is listed and
/// the sweep fails, so the logout's notice shows it. A sweep that succeeded
/// stays recorded in `swept` for this run, and each later sweep saves its
/// mark again, without listing, until that write succeeds. An empty mark at
/// the start of a run's first sweep belongs to a sweep that never recorded
/// how it ended, as when the app quit before saving its mark: it may have
/// succeeded, so nothing is listed again; the sweep fails once, so the
/// logout's notice says a saved password may remain, and is then recorded.
#[cfg(any(windows, test))]
fn sweep_once(
    mark: Option<&std::path::Path>,
    swept: &std::sync::atomic::AtomicBool,
    service: &str,
    listing: impl FnOnce(&dyn Fn(&str, &str) -> Option<String>) -> Result<Vec<(String, String)>, String>,
    mut delete: impl FnMut(&str, &str) -> Result<(), String>,
) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    let mark = mark.ok_or("Keychain: no local app data folder can record the sweep of earlier sign-ins, so none was made")?;
    if !swept.load(Ordering::Acquire) {
        match std::fs::read(mark) {
            Ok(state) if state == SWEPT => return Ok(()),
            Ok(state) if state == SWEEP_FAILED => {}
            Ok(_) => {
                return Err(match std::fs::write(mark, SWEPT) {
                    Ok(()) => "Keychain: an earlier sweep of earlier sign-ins did not record how it ended, so none was made again; a saved password may remain".into(),
                    Err(e) => format!("Keychain: an earlier sweep of earlier sign-ins did not record how it ended, and its record cannot be written, so none was made: {e}"),
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Keychain: the sweep of earlier sign-ins cannot read its record, so none was made: {e}")),
        }
        mark.parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(mark, b""))
            .map_err(|e| format!("Keychain: the sweep of earlier sign-ins cannot write its record, so none was made: {e}"))?;
        let accept = |target: &str, user: &str| {
            service_account(target, user, service).filter(|account| credentials::holds_credentials(account))
        };
        let mut first_error = None;
        match listing(&accept) {
            Ok(sign_ins) => {
                for (target, account) in sign_ins {
                    if let Err(error) = delete(&target, &account) {
                        first_error.get_or_insert(error);
                    }
                }
            }
            Err(error) => first_error = Some(error),
        }
        if let Some(error) = first_error {
            if let Err(e) = std::fs::write(mark, SWEEP_FAILED).or_else(|_| std::fs::remove_file(mark)) {
                tracing::error!("Keychain: the failed sweep of earlier sign-ins could not record its failure; the next logout reports it without listing: {e}");
            }
            return Err(error);
        }
        swept.store(true, Ordering::Release);
    } else if std::fs::read(mark).is_ok_and(|state| state == SWEPT) {
        return Ok(());
    }
    if let Err(e) = std::fs::write(mark, SWEPT) {
        tracing::error!("Keychain: the sweep of earlier sign-ins succeeded but could not be recorded; the next logout tries again: {e}");
    }
    Ok(())
}

/// The account of a Credential Manager entry `keyring` wrote for `service`:
/// its target is the account, a dot and the service, and its user name the
/// account. A save into an entry stored under another spelling sets that
/// spelling as the user name, so the two are compared without case, as
/// Windows compares targets. Another service whose name ends with this one
/// gives none: its target's account part runs into that service's name.
#[cfg(any(windows, test))]
fn service_account(target: &str, user: &str, service: &str) -> Option<String> {
    let account = target.strip_suffix(service)?.strip_suffix('.')?;
    let same = account == user
        || account.to_lowercase() == user.to_lowercase()
        || account.to_uppercase() == user.to_uppercase();
    same.then(|| account.to_string())
}

/// The target and the account `accept` gives, from the target and user
/// name, of each generic credential Credential Manager holds for this
/// Windows user that it accepts; the names of the others are not kept.
/// Windows returns each credential with its secret: none is read, and each
/// is zeroed before the list is freed, so other apps' passwords do not stay
/// in this process's memory.
#[cfg(windows)]
fn credential_manager_sign_ins(accept: &dyn Fn(&str, &str) -> Option<String>) -> Result<Vec<(String, String)>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_NOT_FOUND;
    use windows::Win32::Security::Credentials::{CredEnumerateW, CredFree, CREDENTIALW, CRED_TYPE_GENERIC};

    struct Listed(*mut *mut CREDENTIALW, u32);
    impl Listed {
        fn credentials(&self) -> impl Iterator<Item = &CREDENTIALW> {
            // SAFETY: CredEnumerateW answered `self.1` valid credentials.
            (0..self.1 as usize).map(|index| unsafe { &**self.0.add(index) })
        }
    }
    impl Drop for Listed {
        fn drop(&mut self) {
            for credential in self.credentials() {
                if credential.CredentialBlob.is_null() {
                    continue;
                }
                for offset in 0..credential.CredentialBlobSize as usize {
                    // Volatile: a plain write to memory about to be freed
                    // may be optimized away.
                    unsafe { std::ptr::write_volatile(credential.CredentialBlob.add(offset), 0) };
                }
            }
            unsafe { CredFree(self.0 as *const std::ffi::c_void) };
        }
    }

    let mut count = 0;
    let mut credentials = std::ptr::null_mut();
    if let Err(error) = unsafe { CredEnumerateW(PCWSTR::null(), None, &mut count, &mut credentials) } {
        if error.code() == ERROR_NOT_FOUND.to_hresult() {
            return Ok(Vec::new());
        }
        return Err(credential_error(&keyring::Error::PlatformFailure(error.to_string().into()), "list"));
    }
    let listed = Listed(credentials, count);
    let sign_ins = listed
        .credentials()
        .filter(|credential| {
            credential.Type == CRED_TYPE_GENERIC && !credential.TargetName.is_null() && !credential.UserName.is_null()
        })
        .filter_map(|credential| {
            // SAFETY: both names are non-null strings of a listed credential.
            let target = unsafe { credential.TargetName.to_string() }.ok()?;
            let user = unsafe { credential.UserName.to_string() }.ok()?;
            let account = accept(&target, &user)?;
            Some((target, account))
        })
        .collect();
    Ok(sign_ins)
}

#[cfg(not(target_os = "macos"))]
impl DesktopKeyring {
    /// The app's own saved sign-ins.
    fn app() -> Self {
        Self {
            service: KEYRING_SERVICE,
            #[cfg(windows)]
            sweep_mark: CREDENTIAL_SWEEP.get().cloned(),
            #[cfg(windows)]
            swept: &CREDENTIALS_SWEPT,
        }
    }

    fn entry(&self, account: &str) -> Result<Entry, String> {
        Entry::new(self.service, account).map_err(|e| format!("Failed to create keyring entry: {e}"))
    }

    /// Deletes the Credential Manager entry stored under exactly `target`.
    #[cfg(windows)]
    fn delete_target(&self, target: &str, account: &str) -> Result<(), String> {
        let stored = Entry::new_with_target(target, self.service, account)
            .map_err(|e| format!("Failed to create keyring entry: {e}"))?;
        match stored.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(credential_error(&e, "delete")),
        }
    }

    /// The target of the Credential Manager entry that reading `account`
    /// finds, which may be stored under another spelling.
    #[cfg(windows)]
    fn stored_target(&self, account: &str) -> Result<Option<String>, String> {
        let entry = self.entry(account)?;
        let credential = entry
            .get_credential()
            .downcast_ref::<keyring::windows::WinCredential>()
            .ok_or_else(|| "The keyring entry is not a Windows credential".to_string())?;
        match credential.get_credential() {
            Ok(found) => Ok(Some(found.target_name)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(credential_error(&e, "read")),
        }
    }
}

#[cfg(not(target_os = "macos"))]
impl credentials::SecretStore for DesktopKeyring {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        match self.entry(account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(credential_error(&e, "read")),
        }
    }

    #[cfg(not(windows))]
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.entry(account)?
            .set_password(secret)
            .map_err(|e| credential_error(&e, "save"))
    }

    /// Credential Manager can read an entry under a spelling whose write adds
    /// a second entry beside it (ᾈ for a stored ᾀ), and reads then kept
    /// answering the earlier secret. A save goes into the entry its name
    /// reads, under the target it was stored with.
    #[cfg(windows)]
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        let entry = match self.stored_target(account)? {
            Some(target) => Entry::new_with_target(&target, self.service, account)
                .map_err(|e| format!("Failed to create keyring entry: {e}"))?,
            None => self.entry(account)?,
        };
        entry.set_password(secret).map_err(|e| credential_error(&e, "save"))
    }

    #[cfg(not(any(target_os = "linux", windows)))]
    fn delete(&self, account: &str) -> Result<(), String> {
        match self.entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(credential_error(&e, "delete")),
        }
    }

    /// Credential Manager reads an entry under every spelling its case table
    /// matches, but an erase under a spelling other than the stored one left
    /// an entry both spellings still read. Each entry the name reaches is
    /// deleted under the target it was stored with, until the name reaches
    /// none; one that stays fails the erase, which then stays pending.
    #[cfg(windows)]
    fn delete(&self, account: &str) -> Result<(), String> {
        const ATTEMPTS: usize = 4;
        for _ in 0..ATTEMPTS {
            let Some(target) = self.stored_target(account)? else {
                return Ok(());
            };
            let stored = Entry::new_with_target(&target, self.service, account)
                .map_err(|e| format!("Failed to create keyring entry: {e}"))?;
            match stored.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(e) => return Err(credential_error(&e, "delete")),
            }
        }
        match self.stored_target(account)? {
            None => Ok(()),
            Some(_) => Err("Delete Windows credential: an entry stayed after it was deleted".into()),
        }
    }

    /// Every item of this service and account, whatever collection holds it
    /// and with or without the target attribute an earlier keyring layout
    /// left out. An exact lookup would refuse duplicates as ambiguous and
    /// miss the earlier layout's items.
    #[cfg(target_os = "linux")]
    fn delete(&self, account: &str) -> Result<(), String> {
        keyring::secret_service::SsCredential::new_with_no_target(self.service, account)
            .and_then(|item| item.delete_all_passwords())
            .map_err(|e| credential_error(&e, "delete"))
    }

    #[cfg(target_os = "linux")]
    fn names(&self) -> Result<Vec<String>, String> {
        secret_service_names(self.service, zbus::blocking::Connection::session)
    }

    #[cfg(target_os = "linux")]
    fn lists_items(&self) -> bool {
        true
    }

    #[cfg(windows)]
    fn sweep_earlier(&self) -> Result<(), String> {
        sweep_once(self.sweep_mark.as_deref(), self.swept, self.service, credential_manager_sign_ins, |target, account| {
            self.delete_target(target, account)
        })
    }

    /// Two names reach one Credential Manager entry when reading each finds
    /// the same stored target. Windows matches target names under a case
    /// table of its own, which this app does not reproduce.
    #[cfg(windows)]
    fn same_item(&self, a: &str, b: &str) -> Result<bool, String> {
        Ok(match (self.stored_target(a)?, self.stored_target(b)?) {
            (Some(a), Some(b)) => a == b,
            _ => false,
        })
    }
}

/// The users of a service's Secret Service items, whatever collection holds
/// them. Attributes are readable while the collection is locked. Failing to
/// list is failing to reach the keyring, as for the other credential errors.
#[cfg(target_os = "linux")]
fn secret_service_names(
    service: &str,
    connect: impl FnOnce() -> zbus::Result<zbus::blocking::Connection>,
) -> Result<Vec<String>, String> {
    use std::collections::HashMap;
    use zbus::blocking::Proxy;
    use zbus::zvariant::OwnedObjectPath;
    const BUS: &str = "org.freedesktop.secrets";
    let list = || -> zbus::Result<Vec<String>> {
        let connection = connect()?;
        let secrets = Proxy::new(&connection, BUS, "/org/freedesktop/secrets", "org.freedesktop.Secret.Service")?;
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
            secrets.call("SearchItems", &(HashMap::from([("service", service)]),))?;
        let mut names = Vec::new();
        for path in unlocked.iter().chain(&locked) {
            let item = Proxy::new(&connection, BUS, path.as_ref(), "org.freedesktop.Secret.Item")?;
            let attributes: HashMap<String, String> = item.get_property("Attributes")?;
            names.extend(attributes.get("username").cloned());
        }
        Ok(names)
    };
    list().map_err(|e| credential_error(&keyring::Error::PlatformFailure(Box::new(e)), "list"))
}

/// Runs a credential change off the main thread, which a keyring unlock
/// prompt would otherwise block.
#[cfg(not(target_os = "macos"))]
async fn keyring_task<T: Send + 'static>(
    operation: &'static str,
    task: impl FnOnce(&DesktopKeyring) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let result = tokio::task::spawn_blocking(move || task(&DesktopKeyring::app()))
        .await
        .map_err(|e| format!("Keychain task panicked: {e}"))?;
    if let Err(e) = &result {
        tracing::error!("Keychain: {operation} failed: {e}");
    }
    result
}

/// Saves a Remember me sign-in as the request `seq` of page `page` (see
/// [`credentials::Coordinator`]).
#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn save_credentials(
    jid: String,
    password: String,
    server: Option<String>,
    page: String,
    seq: u64,
    earlier: Vec<String>,
) -> Result<bool, String> {
    let credentials = StoredCredentials { jid, password, server };
    keyring_task("save", move |keyring| credentials::COORDINATOR.save(keyring, &credentials, &page, seq, &earlier)).await
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
    keyring_task("read", |keyring| credentials::COORDINATOR.load(keyring)).await
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn delete_credentials() -> Result<(), String> {
    keyring_task("delete", |keyring| credentials::COORDINATOR.erase(keyring)).await
}

#[cfg(not(target_os = "macos"))]
fn erase_credentials(coordinator: &credentials::Coordinator) -> Result<(), String> {
    coordinator.erase(&DesktopKeyring::app())
}

/// Records a logout's erase without waiting for the keychain, so a reload
/// of the page right after it cannot lose it, then starts it: a
/// `delete_credentials` that reached the app first found nothing to erase.
/// `sweep`: a logout or a sign-in with Remember me unticked, whose erase
/// sweeps on Windows (`credentials::SecretStore::sweep_earlier`).
#[tauri::command]
fn record_credential_erase(explicit: bool, accounts: Vec<String>, page: String, seq: u64, earlier: Vec<String>, sweep: bool) -> Result<(), String> {
    credentials::COORDINATOR
        .record_and_start(explicit, &accounts, page, seq, &earlier, sweep, erase_credentials)
        .map(drop)
}

// All macOS consumers use the same serialized cache, including prewarm and
// OpenPGP. The logical layout is shared with iOS without changing its backend.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn save_credentials(
    jid: String,
    password: String,
    server: Option<String>,
    page: String,
    seq: u64,
    earlier: Vec<String>,
) -> Result<bool, String> {
    let credentials = StoredCredentials { jid, password, server };
    tokio::task::spawn_blocking(move || credentials::COORDINATOR.save(macos_secrets::secrets(), &credentials, &page, seq, &earlier))
        .await
        .map_err(|e| format!("Keychain task panicked: {e}"))?
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
    tokio::task::spawn_blocking(|| credentials::COORDINATOR.load(macos_secrets::secrets()))
        .await
        .map_err(|e| format!("Keychain task panicked: {e}"))?
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn delete_credentials() -> Result<(), String> {
    tokio::task::spawn_blocking(|| credentials::COORDINATOR.erase(macos_secrets::secrets()))
        .await
        .map_err(|e| format!("Keychain task panicked: {e}"))?
}

#[cfg(target_os = "macos")]
fn erase_credentials(coordinator: &credentials::Coordinator) -> Result<(), String> {
    coordinator.erase(macos_secrets::secrets())
}

/// Exit the app (called by frontend after graceful disconnect)
#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    if macos_termination::complete_pending() {
        return;
    }
    app.exit(0);
}

/// Keychain slot for the MCP bearer token. Persisting it (instead of minting
/// one per launch) keeps the user's MCP client config working across app
/// restarts without ever writing a plaintext token file to disk.
const MCP_TOKEN_KEYRING_USER: &str = "mcp-token";

/// Load the persisted MCP token, creating one on first use. `regenerate`
/// discards any existing token (the Settings "reset token" action, revoking
/// access for previously configured clients).
async fn mcp_load_or_create_token(regenerate: bool) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        #[cfg(not(target_os = "macos"))]
        let entry = Entry::new(KEYRING_SERVICE, MCP_TOKEN_KEYRING_USER)
            .map_err(|e| format!("Failed to create keyring entry for MCP token: {e}"))?;
        #[cfg(target_os = "macos")]
        {
            use credentials::SecretStore;
            let store = macos_secrets::secrets();
            if !regenerate {
                if let Some(token) = store.get(MCP_TOKEN_KEYRING_USER)?.filter(|s| !s.is_empty()) {
                    return Ok(token);
                }
            }
            let token = uuid::Uuid::new_v4().to_string();
            store.set(MCP_TOKEN_KEYRING_USER, &token)?;
            Ok(token)
        }
        #[cfg(not(target_os = "macos"))]
        {
            if !regenerate {
                match entry.get_password() {
                    Ok(token) if !token.is_empty() => return Ok(token),
                    _ => {}
                }
            }
            let token = uuid::Uuid::new_v4().to_string();
            entry.set_password(&token).map_err(|e| {
                let desc = classify_keyring_error(&e, "save MCP token");
                tracing::error!("Keychain: {}", desc);
                desc
            })?;
            Ok(token)
        }
    })
    .await
    .map_err(|e| format!("Keychain task panicked: {e}"))?
}

/// Start the local MCP server (Model Context Protocol) for Claude
/// Desktop/Code to read history and send messages through Fluux.
/// `preferred_port` is the last port we served on (persisted by the webview);
/// the server tries to rebind it so existing client configs keep working.
#[tauri::command]
async fn mcp_start_server(
    app: tauri::AppHandle,
    pending: tauri::State<'_, Arc<mcp::bridge::PendingRequests>>,
    preferred_port: Option<u16>,
) -> Result<mcp::server::McpServerInfo, String> {
    let token = mcp_load_or_create_token(false).await?;
    let executor = Arc::new(mcp::bridge::TauriBridgeExecutor::new(
        app,
        pending.inner().clone(),
    ));
    mcp::server::start(executor, preferred_port, token).await
}

/// Regenerate the MCP bearer token (revoking previously configured clients)
/// and restart the server with it.
#[tauri::command]
async fn mcp_reset_token(
    app: tauri::AppHandle,
    pending: tauri::State<'_, Arc<mcp::bridge::PendingRequests>>,
    preferred_port: Option<u16>,
) -> Result<mcp::server::McpServerInfo, String> {
    let token = mcp_load_or_create_token(true).await?;
    let executor = Arc::new(mcp::bridge::TauriBridgeExecutor::new(
        app,
        pending.inner().clone(),
    ));
    mcp::server::start(executor, preferred_port, token).await
}

/// Stop the local MCP server.
#[tauri::command]
async fn mcp_stop_server() -> Result<(), String> {
    mcp::server::stop().await
}

/// Check if window is visible on any monitor, reset to center if off-screen
fn ensure_window_visible(window: &tauri::WebviewWindow) {
    use tauri::PhysicalPosition;

    let Ok(position) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.outer_size() else {
        return;
    };
    let Ok(monitors) = window.available_monitors() else {
        return;
    };

    // Check if any part of the window's title bar (top 50px) is visible on any monitor
    // We check the title bar area specifically so the user can always drag the window
    let window_left = position.x;
    let window_right = position.x + size.width as i32;
    let window_top = position.y;
    let window_title_bar_bottom = position.y + 50; // Title bar height

    let is_visible = monitors.iter().any(|monitor| {
        let mon_pos = monitor.position();
        let mon_size = monitor.size();

        let mon_left = mon_pos.x;
        let mon_right = mon_pos.x + mon_size.width as i32;
        let mon_top = mon_pos.y;
        let mon_bottom = mon_pos.y + mon_size.height as i32;

        // Check if title bar region overlaps with this monitor
        window_right > mon_left
            && window_left < mon_right
            && window_title_bar_bottom > mon_top
            && window_top < mon_bottom
    });

    if !is_visible {
        // Window is off-screen, reset to center of first available monitor
        if let Some(primary) = monitors.into_iter().next() {
            let mon_pos = primary.position();
            let mon_size = primary.size();
            let new_x = mon_pos.x + (mon_size.width as i32 - size.width as i32) / 2;
            let new_y = mon_pos.y + (mon_size.height as i32 - size.height as i32) / 2;
            let _ = window.set_position(PhysicalPosition::new(new_x.max(0), new_y.max(0)));
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use block2::RcBlock;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSActivityOptions;
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSNotificationName, NSProcessInfo, NSString,
    };
    use serde::Serialize;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use tauri::WebviewWindow;

    // CoreGraphics FFI: detects whether the main display is actually awake.
    //
    // macOS wakes the system periodically for background tasks (DarkWake /
    // PowerNap — e.g. Mail fetch, Time Machine) without turning the display
    // on. From the app's point of view these look identical to a real wake:
    // `NSWorkspaceDidWakeNotification` fires, timers resume, the network
    // briefly comes up. Without a way to distinguish the two, the client
    // performs a full reconnect + MAM catch-up + webview reload dozens of
    // times per night, burning battery and churning state that no one sees.
    //
    // `CGDisplayIsAsleep(CGMainDisplayID())` returns non-zero during dark
    // wake and zero during user-driven wake. We pipe this into the wake
    // event payload so the webview can skip handling when no user is
    // present to benefit from the work.
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGMainDisplayID() -> u32;
        fn CGDisplayIsAsleep(display: u32) -> i32;
    }

    pub(crate) fn is_display_active() -> bool {
        // SAFETY: CGMainDisplayID / CGDisplayIsAsleep are pure Core Graphics
        // queries with no preconditions; safe to call from any thread.
        unsafe {
            let display = CGMainDisplayID();
            CGDisplayIsAsleep(display) == 0
        }
    }

    #[derive(Serialize, Clone)]
    struct WakeEventPayload {
        #[serde(rename = "displayActive")]
        display_active: bool,
    }

    // Store the window reference for the observer callback
    static WINDOW: std::sync::OnceLock<Arc<Mutex<Option<WebviewWindow>>>> =
        std::sync::OnceLock::new();

    // Store the app handle for emitting events from activation observer
    static APP_HANDLE: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

    // Store pending wake timestamp (epoch seconds, 0 = no pending wake)
    // When system wakes while app is in background, JS can't process the event.
    // We store the timestamp and emit when app becomes active.
    static PENDING_WAKE_TIME: AtomicU64 = AtomicU64::new(0);

    /// Disable App Nap to keep the connection alive when minimized or on another desktop.
    /// This is particularly important for macOS versions before 14.0 where
    /// backgroundThrottling config option doesn't work.
    pub fn disable_app_nap() {
        let process_info = NSProcessInfo::processInfo();
        let reason = NSString::from_str("Maintaining XMPP connection");

        // NSActivityUserInitiatedAllowingIdleSystemSleep prevents App Nap
        // while still allowing the system to sleep if the user is idle
        let options = NSActivityOptions::UserInitiatedAllowingIdleSystemSleep
            | NSActivityOptions::LatencyCritical;

        // Begin the activity and leak it intentionally.
        // IMPORTANT: The activity token must be retained for the lifetime of the app.
        // If it's dropped, the activity ends and App Nap will suspend the app.
        // We use Box::leak to ensure it's never dropped.
        let activity = process_info.beginActivityWithOptions_reason(options, &reason);
        Box::leak(Box::new(activity));
    }

    pub fn setup_activation_observer(window: WebviewWindow, app_handle: tauri::AppHandle) {
        use std::time::{SystemTime, UNIX_EPOCH};
        use tauri::Emitter;

        // Store window reference
        let window_holder = WINDOW.get_or_init(|| Arc::new(Mutex::new(None)));
        *window_holder.lock().unwrap() = Some(window);

        // Store app handle for emitting events
        let _ = APP_HANDLE.set(app_handle);

        unsafe {
            let center = NSNotificationCenter::defaultCenter();
            let name = NSNotificationName::from_str("NSApplicationDidBecomeActiveNotification");

            // Use block-based observer
            center.addObserverForName_object_queue_usingBlock(
                Some(&name),
                None,
                None,
                &RcBlock::new(|_notification: NonNull<NSNotification>| {
                    // When app becomes active, show the window if it exists
                    if let Some(window_holder) = WINDOW.get() {
                        if let Ok(guard) = window_holder.lock() {
                            if let Some(ref win) = *guard {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                    }

                    // Check for pending wake event that couldn't be processed while in background
                    let pending_wake = PENDING_WAKE_TIME.swap(0, Ordering::SeqCst);
                    if pending_wake > 0 {
                        if let Some(handle) = APP_HANDLE.get() {
                            // Calculate how long ago the wake happened
                            let now = SystemTime::now()
                                .duration_since(UNIX_EPOCH)
                                .map(|d| d.as_secs())
                                .unwrap_or(0);
                            let sleep_duration_secs = now.saturating_sub(pending_wake);

                            // Emit wake event with the duration the app was "asleep"
                            // (time from actual wake to now when app becomes active)
                            let _ = handle.emit("system-did-wake-deferred", sleep_duration_secs);
                        }
                    }
                }),
            );
        }
    }

    /// Set up observer for system sleep events.
    /// Emits "system-will-sleep" event to frontend before laptop goes to sleep.
    /// Emits "system-did-wake" event to frontend when laptop wakes from sleep.
    ///
    /// Note: When the app is in background, the JS event handler may not run due to
    /// WebView throttling. We store the wake timestamp so that when the app becomes
    /// active, we can emit a deferred wake event with the actual sleep duration.
    pub fn setup_sleep_observer(app_handle: tauri::AppHandle) {
        use std::time::{SystemTime, UNIX_EPOCH};
        use tauri::Emitter;

        unsafe {
            // NSWorkspace notifications use the shared workspace's notification center
            let workspace = NSWorkspace::sharedWorkspace();
            let center = workspace.notificationCenter();

            // Sleep notification
            let sleep_name = NSNotificationName::from_str("NSWorkspaceWillSleepNotification");
            let sleep_handle = app_handle.clone();
            center.addObserverForName_object_queue_usingBlock(
                Some(&sleep_name),
                None,
                None,
                &RcBlock::new(move |_notification: NonNull<NSNotification>| {
                    // Clear any pending wake (shouldn't happen, but be safe)
                    PENDING_WAKE_TIME.store(0, Ordering::SeqCst);
                    // Emit event to frontend so it can set XA presence
                    let _ = sleep_handle.emit("system-will-sleep", ());
                }),
            );

            // Wake notification
            let wake_name = NSNotificationName::from_str("NSWorkspaceDidWakeNotification");
            let wake_handle = app_handle.clone();
            center.addObserverForName_object_queue_usingBlock(
                Some(&wake_name),
                None,
                None,
                &RcBlock::new(move |_notification: NonNull<NSNotification>| {
                    // Store wake timestamp for deferred handling if app is in background
                    let now = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    PENDING_WAKE_TIME.store(now, Ordering::SeqCst);

                    // Probe the display state before emitting so the webview
                    // can distinguish DarkWake/PowerNap (display asleep, no
                    // user present) from a user-driven wake. The probe runs
                    // on the notification-center dispatch thread; it's a
                    // read-only CG call and doesn't block.
                    let display_active = is_display_active();

                    // Also emit immediately - if app is in foreground, JS will handle it
                    // and the pending wake will be cleared when activation fires
                    let _ =
                        wake_handle.emit("system-did-wake", WakeEventPayload { display_active });
                }),
            );
        }
    }
}

/// Payload for the native `xmpp-keepalive` event. Serialized with camelCase
/// keys to match the WebView's `KeepalivePayload` interface
/// (`displayActive`, `sleptMs`). Mirrors `macos::WakeEventPayload`'s serde
/// convention so the JS side can parse both uniformly.
#[derive(Serialize, Clone)]
struct KeepalivePayload {
    #[serde(rename = "displayActive")]
    display_active: bool,
    #[serde(rename = "sleptMs")]
    slept_ms: u64,
}

/// Construct a keepalive payload. Pure seam so the loop's payload shape is
/// unit-testable without the FFI display probe or the Tauri emitter.
fn build_keepalive_payload(display_active: bool, slept_ms: u64) -> KeepalivePayload {
    KeepalivePayload {
        display_active,
        slept_ms,
    }
}

/// Native keepalive cadence. The thread emits an `xmpp-keepalive` event every
/// `KEEPALIVE_INTERVAL`, regardless of display state.
const KEEPALIVE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

/// Floor above the interval beyond which an iteration's measured wall-clock
/// elapsed is attributed to the machine having slept rather than to scheduler
/// jitter. `30s + 90s = 120s`, well above any plausible jitter and aligned
/// with the JS `SLEEP_THRESHOLD_MS`-driven wake handling.
const SLEEP_GAP_MARGIN: std::time::Duration = std::time::Duration::from_secs(90);

/// Wall-clock wake detection. When a loop iteration's measured `elapsed` is at
/// or above `interval + margin`, the machine almost certainly slept through the
/// `sleep()` call; return `Some(elapsed_ms)` so the loop can fire immediately.
/// Otherwise (normal tick + jitter) return `None`. Pure seam — no FFI, no clock.
fn detect_sleep_gap(
    elapsed: std::time::Duration,
    interval: std::time::Duration,
    margin: std::time::Duration,
) -> Option<u64> {
    if elapsed >= interval + margin {
        Some(elapsed.as_millis() as u64)
    } else {
        None
    }
}

/// Decide how long to wait before the next keepalive iteration. When the prior
/// iteration detected a sleep gap (`Some`), wait `ZERO` so the post-wake tick
/// fires immediately instead of waiting out another full interval; otherwise
/// wait the normal `KEEPALIVE_INTERVAL`. Pure seam.
fn next_wait(slept: Option<u64>) -> std::time::Duration {
    if slept.is_some() {
        std::time::Duration::ZERO
    } else {
        KEEPALIVE_INTERVAL
    }
}

/// One keepalive iteration's pure work: detect a sleep gap from the measured
/// `elapsed`, probe the display state **fresh** (so a transient stuck reading
/// can't poison later ticks), build the payload, and compute the next wait.
/// Returns the payload to emit and the duration to sleep before the next tick.
/// The Tauri `emit` and the real wall-clock measurement stay in the thread;
/// this seam takes them as inputs so it is fully unit-testable.
fn keepalive_step<F: Fn() -> bool>(
    elapsed: std::time::Duration,
    interval: std::time::Duration,
    margin: std::time::Duration,
    display_probe: F,
) -> (KeepalivePayload, std::time::Duration) {
    let slept = detect_sleep_gap(elapsed, interval, margin);
    let display_active = display_probe();
    let payload = build_keepalive_payload(display_active, slept.unwrap_or(0));
    (payload, next_wait(slept))
}

/// Crate-level display-active probe for the keepalive thread. Fails open:
/// returns `true` on platforms without a display-sleep probe, and the macOS
/// `CGDisplayIsAsleep` path is documented to default active on any ambiguity.
/// Failing open is mandatory — since `system-did-wake` is demoted to
/// reload-only, a stuck-`false` probe would otherwise silently kill
/// reconnection forever.
fn keepalive_display_active() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::is_display_active()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Forward a WebView console message to the terminal via tracing.
/// Only produces output when a tracing subscriber is active (--verbose or RUST_LOG).
#[tauri::command]
fn log_to_terminal(level: String, message: String) {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    resources::note_webview_line(&message);
    match level.as_str() {
        "error" => tracing::error!(target: "webview", "{}", message),
        "warn" => tracing::warn!(target: "webview", "{}", message),
        "debug" => tracing::debug!(target: "webview", "{}", message),
        _ => tracing::info!(target: "webview", "{}", message),
    }
}

/// Open the operating system's notification settings.
///
/// Platform dispatch and the Linux desktop detection live in
/// `notifications::settings_pane`. A failed launch is returned to the caller,
/// which surfaces it in the UI.
#[tauri::command]
fn open_notification_settings() -> Result<(), String> {
    notifications::settings_pane::open()
}

#[tauri::command]
fn get_default_log_directory(app: tauri::AppHandle) -> String {
    default_log_directory(&app.config().identifier)
        .to_string_lossy()
        .into_owned()
}

/// Save the environment line and the last seven days of Fluux's logs, as
/// `diagnostics::log_files_in_window` chooses them, chat addresses replaced, to
/// a file the person picks. Nothing is uploaded.
/// Returns false when the person cancels the save dialog.
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[tauri::command]
async fn save_diagnostics(
    app: tauri::AppHandle,
    log_directory: tauri::State<'_, LogDirectory>,
    export_note: Option<String>,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;

    let chosen = diagnostics::choose_then_stamp(time::OffsetDateTime::now_utc, |name| async {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_file_name(name)
            .add_filter("Text", &["txt"])
            .save_file(move |path| {
                let _ = tx.send(path);
            });
        let Some(path) = rx.await.map_err(|error| error.to_string())? else {
            return Ok(None);
        };
        path.into_path()
            .map(Some)
            .map_err(|error| error.to_string())
    })
    .await?;
    let Some((path, now)) = chosen else {
        return Ok(false);
    };
    let dir = log_directory.0.clone();
    let earlier = earlier_log_directory(&dir, default_log_directory(&app.config().identifier));
    let environment = diagnostics::logged_environment_line();
    let note = export_note.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        diagnostics::save_export(&path, &environment, &dir, earlier.as_deref(), now, &note)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    Ok(true)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[tauri::command]
fn open_logs_folder(
    app: tauri::AppHandle,
    log_directory: tauri::State<'_, LogDirectory>,
) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(&log_directory.0)
        .map_err(|error| error.to_string())
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn tray_available(app: &tauri::AppHandle) -> bool {
    let built = app.tray_by_id(MAIN_TRAY_ID).is_some();
    #[cfg(target_os = "linux")]
    {
        built && app.state::<linux_tray::TrayHostProbe>().registered()
    }
    #[cfg(target_os = "windows")]
    {
        built
    }
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
#[tauri::command]
fn get_tray_status(
    app: tauri::AppHandle,
    behavior: tauri::State<'_, window_behavior::WindowBehavior>,
) -> TrayStatus {
    TrayStatus {
        enabled: behavior.keep_in_tray(),
        available: tray_available(&app),
    }
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
#[tauri::command]
fn set_keep_in_tray(
    app: tauri::AppHandle,
    behavior: tauri::State<'_, window_behavior::WindowBehavior>,
    enabled: bool,
) -> Result<TrayStatus, String> {
    let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) else {
        behavior.set_keep_in_tray(false);
        return Ok(TrayStatus {
            enabled: false,
            available: false,
        });
    };

    if let Err(error) = tray.set_visible(enabled) {
        // Prefer native close/quit behavior over believing an icon is visible
        // and stranding the window.
        behavior.set_keep_in_tray(false);
        return Err(error.to_string());
    }

    behavior.set_keep_in_tray(enabled);
    Ok(TrayStatus {
        enabled,
        available: tray_available(&app),
    })
}

const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

fn emit_graceful_shutdown(app: &tauri::AppHandle, keepalive_running: &AtomicBool) {
    keepalive_running.store(false, Ordering::Relaxed);
    let _ = app.emit("graceful-shutdown", ());
}

fn save_exit_window_state(_app: &tauri::AppHandle) {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let _ = _app.save_window_state(
            StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN,
        );
        #[cfg(target_os = "macos")]
        window_behavior::keep_normal_position(_app);
    }
}

fn schedule_tauri_exit(app: &tauri::AppHandle, deadline: Instant) {
    let handle = app.clone();
    let exit = move || {
        // A synchronous debug sink can block, so the exit is requested before
        // it is logged.
        handle.exit(0);
        tracing::debug!("Graceful shutdown fallback forcing the Tauri exit");
    };
    // While macOS quits, a sleeping thread can wake tens of milliseconds past
    // the deadline; the strict timer fires on it.
    #[cfg(target_os = "macos")]
    macos_termination::exit_at(deadline, exit);
    #[cfg(not(target_os = "macos"))]
    std::thread::spawn(move || {
        std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
        exit();
    });
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn begin_graceful_shutdown(
    app: &tauri::AppHandle,
    keepalive_running: &AtomicBool,
    graceful_shutdown_deadline: &OnceLock<Instant>,
) {
    let deadline = Instant::now() + GRACEFUL_SHUTDOWN_TIMEOUT;
    let _ = graceful_shutdown_deadline.set(deadline);
    emit_graceful_shutdown(app, keepalive_running);
    schedule_tauri_exit(app, deadline);
}

/// The display server GTK actually opened the window on, read on the main
/// thread; DISPLAY may refer only to XWayland in a Wayland app.
#[cfg(target_os = "linux")]
fn gtk_backend(window: &tauri::WebviewWindow) -> &'static str {
    use webkit2gtk::glib::{prelude::ObjectExt, Object};

    let screen = window
        .gtk_window()
        .ok()
        .and_then(|window| window.property::<Option<Object>>("screen"));
    diagnostics::gtk_backend_name(screen.as_ref().map(|screen| screen.type_().name()))
}

/// Print startup diagnostics to stderr for debugging.
fn print_startup_diagnostics(#[cfg(target_os = "linux")] graphics: &[String]) {
    eprintln!(
        "Fluux Messenger v{} (build {})",
        env!("CARGO_PKG_VERSION"),
        env!("GIT_HASH")
    );
    eprintln!(
        "Platform: {} / {}",
        std::env::consts::OS,
        std::env::consts::ARCH
    );

    #[cfg(target_os = "linux")]
    {
        eprintln!("WebKitGTK GPU settings:");
        for line in graphics {
            eprintln!("  {line}");
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        eprintln!("GPU workarounds: N/A (not Linux)");
    }

    eprintln!("---");
}

// Exact production and Dev identities opt in through their bundled macOS configuration.
fn communication_for_build(identifier: &str, enabled: bool) -> bool {
    cfg!(target_os = "macos")
        && enabled
        && matches!(identifier, "net.processone.fluux" | "net.processone.fluux.dev")
}

fn communication_available(identifier: &str) -> bool {
    communication_for_build(identifier, cfg!(feature = "macos-communication"))
}

mod update_channels;

fn with_updates<R: tauri::Runtime>(app: tauri::Builder<R>) -> tauri::Builder<R> {
    app.manage(update_channels::Updates::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
}

fn with_communication<R: tauri::Runtime>(
    app: tauri::Builder<R>,
    identifier: &str,
) -> tauri::Builder<R> {
    if communication_available(identifier) {
        app.append_invoke_initialization_script(include_str!("communication-init.js"))
    } else {
        app
    }
}

#[cfg(feature = "windows-gui-test")]
mod windows_gui_test;

fn main() {
    tls::init_crypto_provider();

    // Keep the loopback hop to the local XMPP bridge off any system-wide proxy.
    // On Linux this also runs from a pre-main ctor (before WebKitGTK init); on
    // macOS/Windows this is the earliest hook before the webview is created.
    ensure_loopback_no_proxy();

    let context = tauri::generate_context!();
    let identifier = context.config().identifier.clone();
    #[cfg(all(target_os = "macos", feature = "startup-recovery-lab"))]
    startup_recovery::lab::assert_identity(&identifier);
    #[cfg(all(target_os = "macos", feature = "omemo-rotation-lab"))]
    let _no_dialogs = security_framework::os::macos::keychain::SecKeychain::disable_user_interaction()
        .expect("rotation lab requires noninteractive keychain access");
    // Must run before anything opens the app's directories: the log file
    // below, the plugins, and the webview's storage.
    #[cfg(feature = "windows-gui-test")]
    windows_gui_test::initialize(&identifier);
    #[cfg(feature = "windows-gui-test")]
    let identity_migration: Option<identity_migration::DirsReport> = None;
    #[cfg(not(feature = "windows-gui-test"))]
    let identity_migration = identity_migration::migrate_platform_dirs(&identifier);

    // After the migration, which may bring the saved setting along, and before
    // anything starts a thread or a webview.
    #[cfg(target_os = "linux")]
    let graphics = linux_graphics::start(&identifier);

    // The sidecar keeps its default destination even when a CLI override redirects tracing.
    let log_identity = default_log_identity(&identifier);

    // Parse CLI flags early, before tracing subscriber init
    let args: Vec<String> = std::env::args().collect();
    let clear_storage = args
        .iter()
        .any(|arg| arg == "--clear-storage" || arg == "-c");
    let dangerous_insecure_tls = args.iter().any(|arg| arg == "--dangerous-insecure-tls");

    // Set insecure TLS flag before any proxy can start
    xmpp_proxy::set_dangerous_insecure_tls(dangerous_insecure_tls);
    if dangerous_insecure_tls {
        eprintln!("WARNING: TLS certificate verification is DISABLED (--dangerous-insecure-tls)");
        eprintln!("         This is insecure and should only be used for development/testing.");
    }

    // Parse verbose level: --verbose / -v (default, no XMPP packets) or --verbose=xmpp (with packets)
    let verbose_level = args.iter().find_map(|arg| {
        if arg == "--verbose" || arg == "-v" {
            Some("default")
        } else if arg.starts_with("--verbose=") {
            Some(arg.strip_prefix("--verbose=").unwrap())
        } else {
            None
        }
    });
    let verbose = verbose_level.is_some();

    // Parse --log-file=<path> option
    let log_file_path = args
        .iter()
        .find_map(|arg| arg.strip_prefix("--log-file=").map(|s| s.to_string()));

    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        eprintln!("Fluux Messenger v{}", env!("CARGO_PKG_VERSION"));
        eprintln!();
        eprintln!("Usage: fluux-messenger [OPTIONS]");
        eprintln!();
        eprintln!("Options:");
        eprintln!("  -v, --verbose         Enable verbose logging to stderr (no XMPP traffic)");
        eprintln!("      --verbose=xmpp    Enable verbose logging including XMPP packet content");
        eprintln!(
            "      --log-file=PATH   Override log file directory (default: platform log dir)"
        );
        eprintln!("  -c, --clear-storage   Clear local storage on startup");
        eprintln!("      --dangerous-insecure-tls");
        eprintln!("                        Disable TLS certificate verification (INSECURE!)");
        eprintln!("  -h, --help            Show this help message");
        eprintln!();
        eprintln!("By default, daily log files are written in:");
        eprintln!("  macOS:   ~/Library/Logs/{log_identity}/{LOG_DAILY_DIR}/");
        eprintln!("  Linux:   ~/.local/share/{log_identity}/logs/{LOG_DAILY_DIR}/");
        eprintln!("  Windows: %LOCALAPPDATA%\\{log_identity}\\logs\\{LOG_DAILY_DIR}\\");
        eprintln!();
        eprintln!("Environment variables:");
        eprintln!("  RUST_LOG              Override log filter (e.g. RUST_LOG=debug)");
        eprintln!("  FLUUX_GPU=1           Use accelerated compositing for this launch (Linux):");
        eprintln!("                        it can crash on Wayland or be slower without a GPU");
        eprintln!("  FLUUX_GPU=0           Force CPU painting for this launch (Linux)");
        eprintln!("                        Not set: Settings decides, or the graphics card if");
        eprintln!("                        the setting was never used (AMD and Intel only)");
        std::process::exit(0);
    }

    // Determine the log directory: --log-file=<path> overrides the default platform path
    let (log_dir, retention) =
        log_destination(log_file_path.as_deref(), default_log_directory(&identifier));

    // Initialize tracing subscriber:
    // - Write to a log file in the platform log directory (for bug reports) where one can be opened
    // - Optionally add stderr output when --verbose is passed
    {
        use tracing_subscriber::prelude::*;
        use tracing_subscriber::EnvFilter;

        // Ensure log directory exists
        if let Err(e) = std::fs::create_dir_all(&log_dir) {
            eprintln!(
                "Warning: could not create log directory '{}': {}",
                log_dir.display(),
                e
            );
        }

        // File log filter: always at info level (captures app + webview logs)
        let file_filter = if std::env::var("RUST_LOG").is_ok() {
            EnvFilter::from_default_env()
        } else {
            EnvFilter::new("fluux=info,webview=info,info")
        };

        // File layer: daily-rotating log file, non-blocking writes.
        // The date goes in the middle (fluux.2026-07-22.log) rather than at the
        // end: with a trailing date the OS sees ".2026-07-22" as the extension,
        // so Windows shows the file as unknown and refuses to open it on
        // double-click. `rolling::daily()` produces that trailing form, hence
        // the explicit builder for a folder of the user's own, and the same
        // shape in the names Fluux gives its default daily logs.
        let (file_layer, _guard) = open_log_writer(&log_dir, retention)
            .map(|writer| {
                let (non_blocking, guard) = tracing_appender::non_blocking(writer);
                let layer = tracing_subscriber::fmt::layer()
                    .with_ansi(false)
                    .fmt_fields(RedactWebSocketUrls)
                    .with_writer(non_blocking)
                    .with_filter(file_filter);
                (layer, guard)
            })
            .unzip();
        let logs_to_file = file_layer.is_some();

        // Stderr layer: only when --verbose or --log-file is passed
        let stderr_layer =
            if verbose || log_file_path.is_some() || std::env::var("RUST_LOG").is_ok() {
                let effective_level = verbose_level.or(if log_file_path.is_some() {
                    Some("default")
                } else {
                    None
                });

                let stderr_filter = if std::env::var("RUST_LOG").is_ok() {
                    EnvFilter::from_default_env()
                } else if effective_level == Some("xmpp") {
                    EnvFilter::new("fluux=info,fluux::xmpp_proxy=debug,webview=debug,info")
                } else {
                    EnvFilter::new("fluux=info,info")
                };

                Some(
                    tracing_subscriber::fmt::layer()
                        .fmt_fields(RedactWebSocketUrls)
                        .with_writer(std::io::stderr)
                        .with_filter(stderr_filter),
                )
            } else {
                None
            };

        tracing_subscriber::registry()
            .with(file_layer)
            .with(stderr_layer)
            .init();

        // Keep the non-blocking guard alive for the entire program lifetime.
        // Dropping it would flush and stop the background writer thread.
        // We use forget() since we want it to live until process exit.
        std::mem::forget(_guard);

        if logs_to_file {
            eprintln!("Log file: {}", log_dir.display());
        }
    }

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    resources::start_logging();

    if let Some(report) = &identity_migration {
        log_identity_migration(report);
    }

    // Print startup diagnostics when verbose or logging to file
    if verbose || log_file_path.is_some() {
        #[cfg(target_os = "linux")]
        print_startup_diagnostics(&graphics.describe());
        #[cfg(not(target_os = "linux"))]
        print_startup_diagnostics();
    }

    // Shared flag to signal the keepalive thread to stop on app exit
    let keepalive_running = Arc::new(AtomicBool::new(true));
    let keepalive_flag_for_setup = keepalive_running.clone();
    let keepalive_flag_for_run = keepalive_running.clone();
    // Tray and native quits start cleanup before Tauri sees an exit request.
    // On macOS, arrival of an AppKit quit must not restart that deadline.
    let graceful_shutdown_deadline = Arc::new(OnceLock::new());
    let _graceful_shutdown_deadline_for_setup = graceful_shutdown_deadline.clone();

    let app = tauri::Builder::default()
        // Single-instance guard MUST be the first plugin registered (Tauri
        // requirement). When a second copy of Fluux is launched, the OS lock is
        // already held, so the new process hands its argv to this callback and
        // exits instead of opening a duplicate window. We restore the live
        // window: unminimize, then show (Linux closes to the system tray, so the
        // window may be hidden), re-clamp it on-screen, and focus it.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                ensure_window_visible(&window);
                let _ = window.set_focus();
            }
        }));
    #[cfg(target_os = "linux")]
    let app = app.plugin(linux_graphics::setting::plugin(graphics));
    let app = app
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(window_behavior::persisted_window_state())
                .build(),
        )
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_process::init());
    let app = if cfg!(any(
        feature = "startup-recovery-lab",
        feature = "windows-gui-test"
    )) {
        // Disposable qualification builds never check or install updates.
        app
    } else {
        let app = with_updates(app);
        with_communication(app, &identifier)
    };
    #[cfg(target_os = "linux")]
    let app = app.manage(e2ee_store::StorageModes::default());
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let app = app.manage(e2ee_store::ProfileLock::default());
    let app = app
        .manage(window_behavior::WindowBehavior::default())
        .manage(window_behavior::NormalPosition::default())
        .manage(LogDirectory(log_dir.clone()))
        // On macOS, decorum's on_window_ready hook repositions the traffic
        // lights at a fixed inset (dot centre ~20px from top) and keeps them
        // there across resize. The AppBar height is matched to that. We do NOT
        // call decorum's per-window APIs — see the note in the macOS setup
        // block. Cross-platform-safe to register everywhere.
        .plugin(tauri_plugin_decorum::init())
        .invoke_handler(tauri::generate_handler![
            update_channels::desktop_update_state,
            update_channels::desktop_update_channel,
            update_channels::desktop_update_check,
            update_channels::desktop_update_install,
            get_idle_time,
            save_credentials,
            get_credentials,
            record_credential_erase,
            delete_credentials,
            exit_app,
            link_preview::fetch_url_metadata,
            upload::upload_file,
            upload::cancel_upload,
            download::download_file,
            xmpp_proxy::commands::start_xmpp_proxy,
            xmpp_proxy::commands::get_xmpp_tls_status,
            xmpp_proxy::commands::get_xmpp_minimum_levels,
            xmpp_proxy::commands::get_trusted_certificate,
            xmpp_proxy::commands::get_certificate_review,
            xmpp_proxy::commands::trust_certificate,
            xmpp_proxy::commands::withdraw_certificate_review,
            xmpp_proxy::commands::forget_trusted_certificate,
            xmpp_proxy::commands::stop_xmpp_proxy,
            mcp_start_server,
            mcp_stop_server,
            mcp_reset_token,
            mcp::bridge::mcp_respond,
            log_to_terminal,
            open_notification_settings,
            get_default_log_directory,
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            open_logs_folder,
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            save_diagnostics,
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            get_tray_status,
            #[cfg(target_os = "windows")]
            windows_foreground::get_windows_foreground,
            #[cfg(target_os = "windows")]
            notifications::post_windows_message_alert,
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            set_keep_in_tray,
            #[cfg(target_os = "windows")]
            windows_tray::set_tray_unread,
            e2ee_store::commands::e2ee_store_account_key,
            e2ee_store::commands::openpgp_trust_reset_missing,
            e2ee_store::commands::openpgp_trust_read,
            e2ee_store::commands::openpgp_trust_commit,
            e2ee_store::commands::e2ee_store_get,
            e2ee_store::commands::e2ee_store_put,
            e2ee_store::commands::e2ee_store_delete,
            e2ee_store::commands::e2ee_store_list,
            e2ee_store::commands::e2ee_omemo_availability,
            #[cfg(target_os = "linux")]
            e2ee_store::commands::e2ee_store_linux_status,
            #[cfg(target_os = "linux")]
            linux_graphics::setting::graphics_acceleration_status,
            #[cfg(target_os = "linux")]
            linux_graphics::setting::graphics_acceleration_set,
            #[cfg(target_os = "linux")]
            linux_graphics::setting::graphics_acceleration_keep,
            #[cfg(target_os = "linux")]
            linux_graphics::setting::graphics_acceleration_page_ready,
            #[cfg(target_os = "linux")]
            linux_graphics::setting::graphics_acceleration_restart,
            e2ee_store::commands::e2ee_store_erase_account,
            #[cfg(target_os = "macos")]
            e2ee_store::commands::e2ee_store_retry_keychain_access,
            openpgp::openpgp_ensure_key,
            openpgp::openpgp_prewarm,
            openpgp::openpgp_encrypt,
            openpgp::openpgp_decrypt,
            openpgp::openpgp_fingerprint,
            openpgp::openpgp_validate_cert,
            openpgp::openpgp_forget_account,
            openpgp::openpgp_has_persisted_key,
            openpgp::openpgp_keychain_retry_available,
            openpgp::openpgp_retry_keychain_access,
            openpgp::openpgp_backup_encrypt,
            openpgp::openpgp_backup_import,
            openpgp::openpgp_backup_import_all,
            openpgp::openpgp_backup_import_selected,
            openpgp::openpgp_rotate_encryption_subkey,
            notifications::post_notification,
            notifications::prepare_communication_notification,
            notifications::finish_communication_notification,
            notifications::clear_communication_account,
            #[cfg(target_os = "macos")]
            notifications::notification_permission_state,
            #[cfg(target_os = "macos")]
            notifications::notification_settings_state,
            #[cfg(target_os = "macos")]
            notifications::request_notification_permission,
            notifications::take_pending_notification_target,
            notifications::set_notification_listener_ready,
            notifications::dismiss_notifications,
            #[cfg(target_os = "macos")]
            startup_recovery::macos::startup_attempt,
            #[cfg(target_os = "macos")]
            startup_recovery::macos::startup_shell_ready,
            #[cfg(target_os = "macos")]
            startup_recovery::macos::startup_cleanup_complete
        ])
        .on_page_load(move |webview, payload| {
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                #[cfg(target_os = "macos")]
                startup_recovery::macos::page_started(webview.label());
                #[cfg(target_os = "windows")]
                if webview.label() == "main" {
                    // A reload can discard the old page before its tray cleanup reaches Rust.
                    if let Err(error) = windows_tray::set_unread(webview.app_handle(), false) {
                        tracing::warn!(%error, "Could not reset the Windows tray icon on page load");
                    }
                }
            }
            // Always inject console-forwarding script so SDK diagnostic logs
            // (prefixed with [Fluux]) reach the Rust file log for troubleshooting.
            // When --verbose is not active, this is the only way JS logs reach the file.
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                let _ = webview.eval(r#"
                    (function() {
                        if (window.__consoleForwardingActive) return;
                        window.__consoleForwardingActive = true;
                        var origLog = console.log;
                        var origInfo = console.info;
                        var origWarn = console.warn;
                        var origError = console.error;
                        var origDebug = console.debug;
                        function serializeArg(a) {
                            if (typeof a === 'string') return a;
                            // Error objects keep message/stack on non-enumerable
                            // properties, so JSON.stringify(err) === "{}". Surface
                            // them explicitly or every logged error becomes "{}".
                            if (a instanceof Error) {
                                var head = (a.name || 'Error') + ': ' + (a.message || '');
                                return a.stack ? head + '\n' + a.stack : head;
                            }
                            try {
                                var s = JSON.stringify(a);
                                if (s === undefined || s === '{}') {
                                    // Error-like objects (DOMException, custom) or
                                    // anything whose own enumerable props are empty.
                                    if (a && (a.message || a.name || a.stack)) {
                                        var parts = [];
                                        if (a.name) parts.push(String(a.name));
                                        if (a.message) parts.push(String(a.message));
                                        if (a.stack) parts.push(String(a.stack));
                                        return parts.join(': ');
                                    }
                                    return s === undefined ? String(a) : Object.prototype.toString.call(a);
                                }
                                return s;
                            } catch (e) {
                                try { return String(a); } catch (e2) { return '[unserializable]'; }
                            }
                        }
                        function forward(level, args) {
                            try {
                                var msg = Array.prototype.slice.call(args).map(serializeArg).join(' ');
                                window.__TAURI_INTERNALS__.invoke('log_to_terminal', { level: level, message: msg });
                            } catch(e) {}
                        }
                        console.log = function() { origLog.apply(console, arguments); forward('info', arguments); };
                        console.info = function() { origInfo.apply(console, arguments); forward('info', arguments); };
                        console.warn = function() { origWarn.apply(console, arguments); forward('warn', arguments); };
                        console.error = function() { origError.apply(console, arguments); forward('error', arguments); };
                        console.debug = function() { origDebug.apply(console, arguments); forward('debug', arguments); };
                        window.addEventListener('error', function(e) {
                            // Benign, self-correcting browser notice — NOT an app error. WebKitGTK
                            // emits 'ResizeObserver loop completed with undelivered notifications'
                            // routinely with content-visibility rows plus a scroll-correction
                            // ResizeObserver. Forwarding it as 'Uncaught error' is alarming log
                            // noise; a genuine runaway loop is surfaced separately by the
                            // rate-limited '[ScrollResizeLoop]' diagnostic. Swallow it here.
                            if (e.message && e.message.indexOf('ResizeObserver loop') !== -1) {
                                return;
                            }
                            // Resource load failures (img/video/script/link): e.target is the element.
                            if (e.target && e.target !== window && e.target.tagName) {
                                var src = e.target.src || e.target.href || '(unknown)';
                                forward('error', ['Failed to load resource: ' + e.target.tagName.toLowerCase() + ' ' + src]);
                                return;
                            }
                            // Uncaught JS exception: carries the real Error (message + stack)
                            // and the source location. Without this, render-phase throws that
                            // escape React reach the log as nothing at all.
                            var where = (e.filename || '') + ':' + (e.lineno || 0) + ':' + (e.colno || 0);
                            if (e.error) {
                                forward('error', ['Uncaught exception at ' + where + ':', e.error]);
                            } else {
                                forward('error', ['Uncaught error at ' + where + ': ' + (e.message || '(unknown)')]);
                            }
                        }, true);
                        window.addEventListener('unhandledrejection', function(e) {
                            forward('error', ['Unhandled promise rejection:', e && e.reason]);
                        });
                    })();
                "#);
            }
        })
        .setup(move |app| {
            // Written at start, before anything can quit the app.
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            {
                #[cfg(target_os = "linux")]
                let backend = app
                    .get_webview_window("main")
                    .map(|window| gtk_backend(&window));
                #[cfg(not(target_os = "linux"))]
                let backend: Option<&str> = None;
                diagnostics::log_environment(&diagnostics::collect_native_facts(
                    tauri::webview_version().ok(),
                    app.available_monitors().ok().map(|monitors| monitors.len()),
                    backend,
                ));
            }
            // Install the native cover before notification/credential setup.
            #[cfg(target_os = "macos")]
            startup_recovery::macos::install(app.handle())?;
            #[cfg(target_os = "macos")]
            macos_secrets::register_access_observer(startup_recovery::macos::credential_access_changed);
            #[cfg(target_os = "macos")]
            app.handle().plugin(tauri_plugin_share_inbox::init())?;
            #[cfg(target_os = "macos")]
            app.handle().plugin(tauri_plugin_widgets::init())?;
            // Wire up native notification backends (macOS: request auth now;
            // the delegate / click routing lands in a later task).
            notifications::setup(app.handle());

            #[cfg(windows)]
            match app.path().app_local_data_dir() {
                Ok(dir) => {
                    let _ = CREDENTIAL_SWEEP.set(dir.join(CREDENTIAL_SWEEP_FILE));
                }
                Err(e) => tracing::warn!("Keychain: no local app data folder to record the sweep of earlier sign-ins, so none is made: {e}"),
            }

            // OpenPGP key storage needs the per-user app data dir. Resolve
            // it here (inside setup, where `app.path()` is available) and
            // hand the state to the Tauri managed-state system. Falling
            // back to the OS tmp dir keeps the app bootable even if the
            // path resolver fails — the user would just lose their key
            // across the next restart, which is still better than a
            // startup crash.
            let openpgp_data_dir = match app.path().app_data_dir() {
                Ok(dir) => dir,
                Err(e) => {
                    tracing::warn!(
                        "openpgp: could not resolve app data dir ({e}); persisted keys will not survive restart"
                    );
                    std::env::temp_dir().join("fluux-openpgp-ephemeral")
                }
            };
            // Wrap in Arc so the async `openpgp_ensure_key` command and
            // the detached prewarm task can each hold an owned reference
            // across thread boundaries without borrowing the Tauri
            // `State<'_>`. (Tauri's State guard is tied to the command's
            // stack frame — we can't move it into a `'static` task.)
            let openpgp_state = Arc::new(openpgp::OpenpgpState::new(openpgp_data_dir));
            app.manage(Arc::clone(&openpgp_state));
            app.manage(Arc::new(mcp::bridge::PendingRequests::new()));

            // Boot-time prewarm: if `last_user` is stashed in the keychain
            // AND we have an encrypted TSK on disk for that JID, start the
            // unlock now so it overlaps with Tauri window creation, React
            // boot, and the XMPP handshake. Both preconditions matter —
            // the disk check avoids speculatively GENERATING a new key
            // for users who never opted into E2EE.
            //
            // This runs on Tauri's blocking pool to keep setup()
            // non-blocking. `prewarm_if_persisted` itself is cheap (just
            // a file-exists check); the Argon2id work it spawns runs on
            // Tauri's blocking pool too.
            let prewarm_state = Arc::clone(&openpgp_state);
            let prewarm_app = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                #[cfg(target_os = "macos")]
                let jid = {
                    use credentials::SecretStore;
                    match macos_secrets::secrets().get("last_user") {
                        Ok(Some(jid)) => jid,
                        _ => return,
                    }
                };
                #[cfg(not(target_os = "macos"))]
                let jid = match keyring::Entry::new(KEYRING_SERVICE, "last_user")
                    .and_then(|entry| entry.get_password()) {
                    Ok(jid) => jid,
                    Err(_) => return,
                };
                // Mirrors the canonical XEP-0373 §8.5 trust-anchor UID defined
                // in TS at `packages/openpgp-plugin/src/openpgpUserId.ts` (`accountUserId`). Keep in
                // sync — generation and verification key off this exact form.
                let user_id = format!("xmpp:{jid}");
                prewarm_state.prewarm_if_persisted(jid, user_id, || {
                    e2ee_store::commands::claim_profile(&prewarm_app)
                });
            });

            // Handle --clear-storage CLI flag (useful for debugging connection issues)
            if clear_storage {
                tracing::info!("CLI: --clear-storage flag detected, will clear local data on startup");
                // Emit event to frontend after window is ready
                let app_handle = app.handle().clone();
                std::thread::spawn(move || {
                    // Small delay to ensure frontend is ready
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    let _ = app_handle.emit("clear-storage-requested", ());
                });
            }

            // Ensure the statically configured xmpp: URI scheme (RFC 5122) is
            // available when the app was not installed through a platform
            // bundle. Windows installers own the production association; only
            // debug builds register the current executable at runtime. Linux
            // package/Flatpak installs export a canonical desktop entry, while
            // development and portable/AppImage builds self-register.
            #[cfg(any(
                target_os = "linux",
                all(
                    debug_assertions,
                    target_os = "windows",
                    not(feature = "windows-gui-test")
                )
            ))]
            {
                #[cfg(target_os = "linux")]
                let should_register =
                    linux_deep_link::should_register_current_process(app.env().appimage.is_some());
                #[cfg(all(debug_assertions, target_os = "windows"))]
                let should_register = true;

                if should_register {
                    match app.deep_link().register_all() {
                        Ok(_) => tracing::info!("Deep link: registered configured URI schemes"),
                        Err(e) => {
                            tracing::warn!(
                                "Deep link: failed to register configured URI schemes: {}",
                                e
                            )
                        }
                    }
                } else {
                    tracing::info!(
                        "Deep link: using the xmpp: handler exported by the Linux package"
                    );
                }
            }

            // macOS: Create custom menu with Help submenu
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::MenuItem;

                // AppKit's predefined Quit sends terminate: without Tauri's ExitRequested.
                let quit_item = MenuItem::with_id(
                    app,
                    macos_menu_quit::MENU_ID,
                    "Quit Fluux Messenger",
                    true,
                    Some("Cmd+Q"),
                )?;
                let app_menu = SubmenuBuilder::new(app, "Fluux Messenger")
                    .item(&PredefinedMenuItem::about(app, Some("About Fluux Messenger"), None)?)
                    .separator()
                    .item(&PredefinedMenuItem::services(app, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::hide(app, Some("Hide Fluux Messenger"))?)
                    .item(&PredefinedMenuItem::hide_others(app, None)?)
                    .item(&PredefinedMenuItem::show_all(app, None)?)
                    .separator()
                    .item(&quit_item)
                    .build()?;

                // Edit menu (standard text editing)
                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .item(&PredefinedMenuItem::undo(app, None)?)
                    .item(&PredefinedMenuItem::redo(app, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::cut(app, None)?)
                    .item(&PredefinedMenuItem::copy(app, None)?)
                    .item(&PredefinedMenuItem::paste(app, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::select_all(app, None)?)
                    .build()?;

                // View menu
                let view_menu = SubmenuBuilder::new(app, "View")
                    .item(&PredefinedMenuItem::fullscreen(app, Some("Toggle Full Screen"))?)
                    .build()?;

                // The predefined Close item binds Cmd+W before the webview sees it.
                let close_window_item = MenuItem::with_id(app, "close_window", "Close", true, None::<&str>)?;
                let window_menu = SubmenuBuilder::new(app, "Window")
                    .item(&PredefinedMenuItem::minimize(app, None)?)
                    .item(&PredefinedMenuItem::maximize(app, Some("Zoom"))?)
                    .separator()
                    .item(&close_window_item)
                    .build()?;

                // Help menu with GitHub link and log access
                let github_item = MenuItem::with_id(app, "github", "Fluux Messenger on GitHub", true, None::<&str>)?;
                let report_issue_item = MenuItem::with_id(app, "report_issue", "Report an Issue...", true, None::<&str>)?;
                let show_logs_item = MenuItem::with_id(app, "show_logs", "Reveal Logs in Finder", true, None::<&str>)?;

                let help_menu = SubmenuBuilder::new(app, "Help")
                    .item(&github_item)
                    .item(&report_issue_item)
                    .separator()
                    .item(&show_logs_item)
                    .build()?;

                // Build and set the menu
                let menu = MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu, &view_menu, &window_menu, &help_menu])
                    .build()?;

                app.set_menu(menu)?;

                // Handle menu events
                let log_dir_for_menu = log_dir.clone();
                let menu_quit = macos_menu_quit::QuitRequest::default();
                app.on_menu_event(move |app_handle, event| {
                    let id = event.id().as_ref();
                    if menu_quit.handle(id, || app_handle.exit(0)) {
                        return;
                    }
                    match id {
                        "close_window" => {
                            let _ = app_handle.run_on_main_thread(|| {
                                use objc2::{sel, MainThreadMarker};
                                use objc2_app_kit::NSApplication;

                                let mtm = MainThreadMarker::new().expect("AppKit menu action runs on the main thread");
                                // Keep the predefined item's responder action, including CloseRequested for the main window.
                                let app = NSApplication::sharedApplication(mtm);
                                unsafe { app.sendAction_to_from(sel!(performClose:), None, None) };
                            });
                        }
                        "github" => {
                            let _ = app_handle.opener().open_url("https://github.com/processone/fluux-messenger", None::<&str>);
                        }
                        "report_issue" => {
                            let _ = app_handle.opener().open_url("https://github.com/processone/fluux-messenger/issues/new", None::<&str>);
                        }
                        "show_logs" => {
                            let _ = app_handle.opener().reveal_item_in_dir(&log_dir_for_menu);
                        }
                        _ => {}
                    }
                });
            }

            // Check if window is off-screen (e.g., monitor was disconnected) and reset if needed
            if let Some(window) = app.get_webview_window("main") {
                window_behavior::reset_unusable_window_size(&window);
                ensure_window_visible(&window);
                // Ensure window has keyboard focus on launch
                let _ = window.set_focus();
                // Linux/WebKitGTK: force the loopback hop to the XMPP bridge
                // direct, even when a system-wide (e.g. KDE SOCKS5) proxy is set.
                #[cfg(target_os = "linux")]
                apply_loopback_proxy_bypass(&window);
            }

            // macOS: Hide window instead of quitting when close button is clicked
            // (standard macOS behavior - app stays in dock)
            #[cfg(target_os = "macos")]
            {
                // Disable App Nap to keep XMPP connection alive when minimized
                macos::disable_app_nap();

                let main_window = app.get_webview_window("main").unwrap();

                // Explicitly (re)assert the window title so macOS system surfaces
                // that sample the live NSWindow title — notably Control Center's
                // media / Now Playing control shown while playing a voice note or
                // video — never fall back to wry's built-in "Tauri App" default.
                // `hiddenTitle: true` (tauri.macos.conf.json) keeps this out of our
                // custom AppBar titlebar, so it is invisible in-app while correcting
                // the name shown in the system media controls.
                let _ = main_window.set_title("Fluux Messenger");

                // NOTE: the macOS traffic lights are positioned by the decorum
                // plugin's own `on_window_ready` hook at its FIXED inset (dot
                // centre ~20px from the window top), kept in place across resize
                // by a native delegate. We intentionally do NOT call
                // set_traffic_lights_inset / create_overlay_titlebar: decorum
                // hardcodes the inset and overrides any per-call value, and
                // create_overlay_titlebar injects its own titlebar HTML that
                // clashes with our AppBar. Instead the AppBar height (h-10 /
                // 40px, see components/AppBar.tsx) is chosen so that fixed dot
                // centre lands in the middle of the bar.

                // A window restored maximized is still at its normal place
                // here: the zoom the window-state plugin asked for is queued on
                // the main thread and runs after setup returns.
                app.state::<window_behavior::NormalPosition>().note(&main_window);

                let window = main_window.clone();
                let app_handle = app.handle().clone();
                main_window.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        // Save window state before hiding (since we're preventing actual close)
                        let _ = app_handle.save_window_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN);
                        window_behavior::keep_normal_position(&app_handle);
                        let _ = window.hide();
                    }
                    WindowEvent::Moved(_) => {
                        app_handle.state::<window_behavior::NormalPosition>().note(&window);
                    }
                    _ => {}
                });
                macos::setup_activation_observer(main_window.clone(), app.handle().clone());
                macos::setup_sleep_observer(app.handle().clone());
            }

            // Linux: Hide to system tray when close button is clicked.
            //
            // KNOWN ISSUE: After a hide→show cycle, tao's client-side decoration
            // (CSD) hit-test regions become stale, making titlebar buttons and
            // webview clicks unresponsive until the user manually maximizes.
            // Upstream: https://github.com/tauri-apps/tauri/issues/11856
            //           https://github.com/tauri-apps/tao/issues/1046
            // Workaround: briefly maximize after show() to force GTK to
            // recalculate decorations, then restore the saved window state.
            //
            // NOTE: With the current libappindicator-based tray backend, Linux
            // tray click events are not emitted, so left-click restore does not
            // reliably fire. Users should restore via the tray menu ("Show Fluux").
            // We keep the click handler below for parity/future backend support.
            //
            // When NO functional tray host is present at all (e.g. GNOME with no
            // AppIndicator extension), hiding would strand the window — so the
            // close handler below quits gracefully instead. See linux_tray.rs.
            #[cfg(target_os = "linux")]
            {
                let main_window = app.get_webview_window("main").unwrap();
                let x11 = gtk_backend(&main_window) == "x11";
                app.manage(linux_tray::TrayHostProbe::new(x11));

                let show_item = MenuItem::with_id(app, "show", "Show Fluux", true, None::<&str>)?;
                let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
                // GNOME can restore hidden windows at (0,0). Keep the last placement
                // and re-apply it when restoring from the tray menu.
                let last_window_state =
                    Arc::new(std::sync::Mutex::new(None::<(i32, i32, bool, bool)>));
                // Track whether the main window is currently hidden to tray.
                // Linux visibility reporting can be inconsistent across WMs.
                let window_hidden_to_tray = Arc::new(AtomicBool::new(false));

                let tray = TrayIconBuilder::with_id(MAIN_TRAY_ID)
                    .icon(app.default_window_icon().unwrap().clone())
                    .menu(&menu)
                    .tooltip("Fluux Messenger")
                    .on_menu_event({
                        let keepalive_flag = keepalive_flag_for_setup.clone();
                        let graceful_shutdown_deadline = _graceful_shutdown_deadline_for_setup.clone();
                        let last_window_state = last_window_state.clone();
                        let window_hidden_to_tray = window_hidden_to_tray.clone();
                        move |app, event| match event.id.as_ref() {
                            "show" => {
                                if let Some(window) = app.get_webview_window("main") {
                                    let was_hidden_to_tray =
                                        window_hidden_to_tray.load(Ordering::Relaxed);
                                    if !was_hidden_to_tray {
                                        // Already visible — just focus.
                                        let _ = window.set_focus();
                                        return;
                                    }

                                    let saved_state =
                                        last_window_state.lock().ok().and_then(|state| *state);

                                    let _ = window.show();
                                    if window.is_minimized().unwrap_or(false) {
                                        let _ = window.unminimize();
                                    }

                                    // Workaround for tao CSD bug (tauri#11856): after a
                                    // hide→show cycle the client-side decoration hit-test
                                    // regions are stale, making titlebar buttons and
                                    // webview clicks unresponsive.  A brief maximize
                                    // toggle forces GTK to recalculate decorations while
                                    // respecting the work area (top bar, dock).
                                    let was_maximized =
                                        saved_state.is_some_and(|(_, _, m, _)| m);
                                    let was_fullscreen =
                                        saved_state.is_some_and(|(_, _, _, fs)| fs);
                                    if !was_maximized && !was_fullscreen {
                                        let _ = window.maximize();
                                    }

                                    window_hidden_to_tray.store(false, Ordering::Relaxed);

                                    let handle = app.clone();
                                    std::thread::spawn(move || {
                                        std::thread::sleep(
                                            std::time::Duration::from_millis(80),
                                        );
                                        if let Some(window) = handle.get_webview_window("main") {
                                            // Restore the saved window state.
                                            if let Some((x, y, maximized, fullscreen)) =
                                                saved_state
                                            {
                                                if fullscreen {
                                                    let _ = window.set_fullscreen(true);
                                                } else if maximized {
                                                    // Already maximized, nothing to undo.
                                                } else {
                                                    let _ = window.unmaximize();
                                                    // Restore position if GNOME reset it.
                                                    let should_restore =
                                                        match window.outer_position() {
                                                            Ok(cur) => {
                                                                cur.x == 0
                                                                    && cur.y == 0
                                                                    && (x != 0 || y != 0)
                                                            }
                                                            Err(_) => true,
                                                        };
                                                    if should_restore {
                                                        let _ = window.set_position(
                                                            tauri::PhysicalPosition::new(x, y),
                                                        );
                                                    }
                                                }
                                            } else {
                                                let _ = window.unmaximize();
                                            }

                                            let _ = window.set_focus();
                                            let _ = window.emit("tray-restore-focus", ());
                                        }
                                    });
                                }
                            }
                            "quit" => {
                                begin_graceful_shutdown(
                                    app,
                                    &keepalive_flag,
                                    &graceful_shutdown_deadline,
                                );
                            }
                            _ => {}
                        }
                    })
                    .on_tray_icon_event({
                        let window_hidden_to_tray = window_hidden_to_tray.clone();
                        move |tray, event| {
                            if let TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            } = event
                            {
                                if let Some(window) = tray.app_handle().get_webview_window("main")
                                {
                                    let was_hidden_to_tray =
                                        window_hidden_to_tray.load(Ordering::Relaxed);
                                    if !was_hidden_to_tray {
                                        let _ = window.set_focus();
                                        return;
                                    }

                                    let _ = window.show();
                                    if window.is_minimized().unwrap_or(false) {
                                        let _ = window.unminimize();
                                    }

                                    // CSD workaround — see menu "show" handler comment.
                                    let _ = window.maximize();
                                    window_hidden_to_tray.store(false, Ordering::Relaxed);

                                    let handle = tray.app_handle().clone();
                                    std::thread::spawn(move || {
                                        std::thread::sleep(
                                            std::time::Duration::from_millis(80),
                                        );
                                        if let Some(window) = handle.get_webview_window("main") {
                                            let _ = window.unmaximize();
                                            let _ = window.set_focus();
                                            let _ = window.emit("tray-restore-focus", ());
                                        }
                                    });
                                }
                            }
                        }
                    })
                    .build(app);

                // A tray-build failure must no longer abort startup — it flips
                // us into quit-on-close mode (no tray means X must close the app).
                let tray_built = tray.is_ok();
                if let Err(error) = &tray {
                    tracing::warn!(error = %error, "Linux: system tray failed to build; X-close will quit");
                }
                // Keep the icon alive for the app's lifetime when it built.
                let _tray = tray.ok();

                let window = main_window.clone();
                let last_window_state_for_close = last_window_state.clone();
                let window_hidden_to_tray_for_close = window_hidden_to_tray.clone();
                let keepalive_flag_for_close = keepalive_flag_for_setup.clone();
                let graceful_shutdown_deadline_for_close = _graceful_shutdown_deadline_for_setup.clone();
                let app_handle_for_close = app.handle().clone();
                main_window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();

                        // Only hide to tray when an icon will actually be shown
                        // (and can restore the window). Otherwise quit, so the
                        // window can never be stranded with no way back.
                        let keep_in_tray = app_handle_for_close
                            .state::<window_behavior::WindowBehavior>()
                            .keep_in_tray();
                        let host_registered = app_handle_for_close
                            .state::<linux_tray::TrayHostProbe>()
                            .registered();
                        let graphics_trial = app_handle_for_close
                            .state::<linux_graphics::setting::Setting>()
                            .quits_on_close();
                        if graphics_trial
                            || !linux_tray::should_hide_to_tray(
                                keep_in_tray,
                                tray_built,
                                host_registered,
                            )
                        {
                            tracing::info!(
                                keep_in_tray,
                                tray_built,
                                host_registered,
                                graphics_trial,
                                "Linux: tray disabled or unavailable, or graphics trial — X-close quitting"
                            );
                            begin_graceful_shutdown(
                                &app_handle_for_close,
                                &keepalive_flag_for_close,
                                &graceful_shutdown_deadline_for_close,
                            );
                            return;
                        }

                        if let Ok(position) = window.outer_position() {
                            let maximized = window.is_maximized().unwrap_or(false);
                            let fullscreen = window.is_fullscreen().unwrap_or(false);
                            if let Ok(mut state) = last_window_state_for_close.lock() {
                                *state = Some((
                                    position.x,
                                    position.y,
                                    maximized,
                                    fullscreen,
                                ));
                            }
                        }
                        window_hidden_to_tray_for_close.store(true, Ordering::Relaxed);
                        let _ = window.hide();
                    }
                });
            }

            // Windows: Hide to system tray when close button is clicked
            // Minimize button works normally (minimize to taskbar)
            #[cfg(target_os = "windows")]
            {
                // Create system tray menu
                let show_item = MenuItem::with_id(app, "show", "Show Fluux", true, None::<&str>)?;
                let show_logs_item = MenuItem::with_id(app, "show_logs", "Open Logs Folder", true, None::<&str>)?;
                let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_item, &show_logs_item, &quit_item])?;
                let window_hidden_to_tray = Arc::new(AtomicBool::new(false));

                // Build the system tray icon
                let _tray = TrayIconBuilder::with_id(MAIN_TRAY_ID)
                    .icon(app.default_window_icon().unwrap().clone())
                    .menu(&menu)
                    .tooltip("Fluux Messenger")
                    .on_menu_event({
                        let keepalive_flag = keepalive_flag_for_setup.clone();
                        let graceful_shutdown_deadline = _graceful_shutdown_deadline_for_setup.clone();
                        let log_dir_for_tray = log_dir.clone();
                        let window_hidden_to_tray = window_hidden_to_tray.clone();
                        move |app, event| match event.id.as_ref() {
                            "show" => {
                                if let Some(window) = app.get_webview_window("main") {
                                    let already_visible = window.is_visible().unwrap_or(false);
                                    let is_minimized = window.is_minimized().unwrap_or(false);
                                    if already_visible && !is_minimized {
                                        let _ = window.set_focus();
                                        return;
                                    }

                                    let _ = window.show();
                                    if is_minimized {
                                        let _ = window.unminimize();
                                    }
                                    window_hidden_to_tray.store(false, Ordering::Relaxed);
                                    let _ = window.set_focus();
                                }
                            }
                            "show_logs" => {
                                let _ = app.opener().reveal_item_in_dir(&log_dir_for_tray);
                            }
                            "quit" => {
                                begin_graceful_shutdown(
                                    app,
                                    &keepalive_flag,
                                    &graceful_shutdown_deadline,
                                );
                            }
                            _ => {}
                        }
                    })
                    .on_tray_icon_event({
                        let window_hidden_to_tray = window_hidden_to_tray.clone();
                        move |tray, event| {
                            // Show window on left-click (single or double)
                            if let TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            } = event
                            {
                                if let Some(window) =
                                    tray.app_handle().get_webview_window("main")
                                {
                                    let already_visible = window.is_visible().unwrap_or(false);
                                    let is_minimized = window.is_minimized().unwrap_or(false);
                                    if already_visible && !is_minimized {
                                        let _ = window.set_focus();
                                        return;
                                    }

                                    let _ = window.show();
                                    if is_minimized {
                                        let _ = window.unminimize();
                                    }
                                    window_hidden_to_tray.store(false, Ordering::Relaxed);
                                    let _ = window.set_focus();
                                }
                            }
                        }
                    })
                    .build(app)?;

                // Hide to tray when close button is clicked
                let main_window = app.get_webview_window("main").unwrap();
                if let Err(error) = windows_foreground::observe(&main_window) {
                    tracing::warn!(%error, "Windows foreground observation unavailable");
                }
                let window = main_window.clone();
                let app_handle = app.handle().clone();
                let window_hidden_to_tray_for_events = window_hidden_to_tray.clone();
                main_window.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        let behavior = app_handle.state::<window_behavior::WindowBehavior>();
                        let tray_available = app_handle.tray_by_id(MAIN_TRAY_ID).is_some();
                        if window_behavior::close_action(
                            behavior.keep_in_tray(),
                            tray_available,
                        ) == window_behavior::CloseAction::HideToTray
                        {
                            api.prevent_close();
                            let _ = app_handle.save_window_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN);
                            window_hidden_to_tray_for_events.store(true, Ordering::Relaxed);
                            let _ = window.hide();
                        }
                    }
                    WindowEvent::Resized(_) => {
                        let behavior = app_handle.state::<window_behavior::WindowBehavior>();
                        let tray_available = app_handle.tray_by_id(MAIN_TRAY_ID).is_some();
                        if window_behavior::should_hide_on_minimize(
                            behavior.keep_in_tray(),
                            tray_available,
                            window.is_minimized().unwrap_or(false),
                            window_hidden_to_tray_for_events.load(Ordering::Relaxed),
                        ) {
                            window_hidden_to_tray_for_events.store(true, Ordering::Relaxed);
                            // Show desktop minimizes without WM_SYSCOMMAND, so tao
                            // has not recorded the window as minimized. Hiding then
                            // rewrites its style without WS_MINIMIZE and the window
                            // comes back as a sliver (#1820). minimize() records it.
                            let _ = window.minimize();
                            let _ = window.hide();
                        }
                    }
                    // WebView2 can report focus changes caused by a focus request.
                    // Requesting webview focus again here can sustain a loop (#1418).
                    WindowEvent::Focused(true) => {
                        window_hidden_to_tray_for_events.store(false, Ordering::Relaxed);
                    }
                    _ => {}
                });
            }

            // Start XMPP keepalive timer (30 seconds)
            // This runs in Rust and is immune to WKWebView JS timer throttling
            // which can suspend timers when the app is on another virtual desktop.
            // Uses an AtomicBool flag to stop cleanly on app exit (prevents 100% CPU).
            if let Some(window) = app.get_webview_window("main") {
                let running = keepalive_flag_for_setup.clone();
                std::thread::spawn(move || {
                    // Measure real wall-clock elapsed per iteration so a sleep
                    // the machine slept through (the `sleep()` call returns
                    // late) is detected and the post-wake tick fires
                    // immediately instead of waiting out another full interval.
                    // The display state is probed FRESH every emit and the tick
                    // keeps arriving every interval even when the display is
                    // off, so the JS state machine can learn when it returns.
                    let mut wait = KEEPALIVE_INTERVAL;
                    while running.load(Ordering::Relaxed) {
                        let started = std::time::Instant::now();
                        std::thread::sleep(wait);
                        if !running.load(Ordering::Relaxed) {
                            break;
                        }
                        let elapsed = started.elapsed();
                        let (payload, next) = keepalive_step(
                            elapsed,
                            KEEPALIVE_INTERVAL,
                            SLEEP_GAP_MARGIN,
                            keepalive_display_active,
                        );
                        let _ = window.emit("xmpp-keepalive", payload);
                        wait = next;
                    }
                });
            }

            Ok(())
        })
        .build(context)
        .expect("error while building tauri application");

    #[cfg(target_os = "macos")]
    {
        let handle = app.handle().clone();
        let keepalive = keepalive_flag_for_run.clone();
        if !macos_termination::install(graceful_shutdown_deadline.clone(), move || {
            emit_graceful_shutdown(&handle, &keepalive);
        }) {
            tracing::warn!("Could not register the AppKit graceful termination delegate");
        }
    }

    app.run(move |_app_handle, _event| {
        // Handle clicking dock icon to show window again (macOS only)
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = &_event {
            if let Some(window) = _app_handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        // The window-state plugin saves again on exit, before this callback.
        #[cfg(target_os = "macos")]
        if let RunEvent::Exit = &_event {
            window_behavior::keep_normal_position(_app_handle);
        }
        if let RunEvent::ExitRequested { api, .. } = &_event {
            // An in-flight system quit must finish through AppKit, even if a
            // normal Tauri quit or its fallback was queued first.
            #[cfg(target_os = "macos")]
            if macos_termination::owns_exit() {
                api.prevent_exit();
                return;
            }

            let deadline = Instant::now() + GRACEFUL_SHUTDOWN_TIMEOUT;
            if graceful_shutdown_deadline.set(deadline).is_err() {
                return;
            }
            api.prevent_exit();
            tracing::debug!("Tauri exit deferred for graceful shutdown");
            save_exit_window_state(_app_handle);
            emit_graceful_shutdown(_app_handle, &keepalive_flag_for_run);
            schedule_tauri_exit(_app_handle, deadline);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOOPBACK: [&str; 3] = ["localhost", "127.0.0.1", "::1"];

    #[test]
    fn communication_build_retains_registered_updater() {
        // #1386: exercise the same plugin builder as main, without a native window or network.
        use tauri_plugin_updater::UpdaterExt;
        let standard: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        for identifier in ["net.processone.fluux", "net.processone.fluux.dev"] {
            let mut context = tauri::test::mock_context(tauri::test::noop_assets());
            context.config_mut().identifier = identifier.into();
            context.config_mut().plugins =
                serde_json::from_value(standard["plugins"].clone()).unwrap();
            let app = with_communication(with_updates(tauri::test::mock_builder()), identifier)
                .build(context)
                .unwrap();
            // Accessing the registered updater state would panic if the plugin were absent.
            let _builder = app.updater_builder();
        }
    }

    #[test]
    fn standard_identity_communication_preserves_ordinary_and_dev_builds() {
        // Accepted Dev capability: exact production and Dev identities + explicit mode on macOS.
        let standard: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let dev: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.dev.conf.json")).unwrap();
        for enabled in [false, true] {
            let standard_id = standard["identifier"].as_str().unwrap();
            let dev_id = dev["identifier"].as_str().unwrap();
            assert_eq!(
                communication_for_build(standard_id, enabled),
                cfg!(target_os = "macos") && enabled
            );
            assert_eq!(
                communication_for_build(dev_id, enabled),
                cfg!(target_os = "macos") && enabled
            );
            assert!(!communication_for_build("net.processone.other", enabled));
        }
        assert_eq!(
            communication_available(standard["identifier"].as_str().unwrap()),
            cfg!(all(target_os = "macos", feature = "macos-communication"))
        );
        assert!(!standard["build"]["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "macos-communication"));
        assert!(!dev["build"]["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "macos-communication"));
    }

    #[test]
    fn test_merge_no_proxy_empty_adds_all_loopback() {
        let merged = merge_no_proxy("", &LOOPBACK).expect("should append to empty");
        assert_eq!(merged, "localhost,127.0.0.1,::1");
    }

    #[test]
    fn test_merge_no_proxy_preserves_existing_entries() {
        let merged =
            merge_no_proxy("example.com, 10.0.0.0/8", &LOOPBACK).expect("should append loopback");
        assert_eq!(merged, "example.com,10.0.0.0/8,localhost,127.0.0.1,::1");
    }

    #[test]
    fn test_merge_no_proxy_noop_when_all_present() {
        // Already-present hosts (case-insensitive) → no write needed.
        assert_eq!(merge_no_proxy("LOCALHOST,127.0.0.1,::1", &LOOPBACK), None);
    }

    #[test]
    fn test_merge_no_proxy_appends_only_missing() {
        let merged = merge_no_proxy("127.0.0.1", &LOOPBACK).expect("should append the rest");
        assert_eq!(merged, "127.0.0.1,localhost,::1");
    }

    #[test]
    fn test_pick_proxy_uri_none_when_all_unset() {
        assert_eq!(pick_proxy_uri(&[None, None]), None);
    }

    #[test]
    fn test_pick_proxy_uri_skips_empty_and_whitespace() {
        let candidates = [
            Some(String::new()),
            Some("   ".to_string()),
            Some("socks5://127.0.0.1:1080".to_string()),
        ];
        assert_eq!(
            pick_proxy_uri(&candidates).as_deref(),
            Some("socks5://127.0.0.1:1080")
        );
    }

    #[test]
    fn test_pick_proxy_uri_prefers_first_non_empty() {
        // Order encodes precedence (all_proxy before http_proxy); first wins.
        let candidates = [
            Some("socks5://proxy:1080".to_string()),
            Some("http://proxy:3128".to_string()),
        ];
        assert_eq!(
            pick_proxy_uri(&candidates).as_deref(),
            Some("socks5://proxy:1080")
        );
    }

    #[test]
    fn test_pick_proxy_uri_trims_surrounding_whitespace() {
        let candidates = [Some("  http://proxy:3128  ".to_string())];
        assert_eq!(
            pick_proxy_uri(&candidates).as_deref(),
            Some("http://proxy:3128")
        );
    }

    use std::time::Duration;

    #[test]
    fn test_loop_contract_fires_immediately_after_simulated_sleep() {
        // Iteration 1: a 2.5h sleep gap → emit immediately (ZERO wait), payload
        // carries the slept_ms. Iteration 2: steady state → 30s wait.
        let (p1, w1) =
            keepalive_step(Duration::from_secs(9000), KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN, || true);
        assert_eq!(w1, Duration::ZERO);
        assert_eq!(p1.slept_ms, 9_000_000);

        let (p2, w2) =
            keepalive_step(KEEPALIVE_INTERVAL, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN, || true);
        assert_eq!(w2, KEEPALIVE_INTERVAL);
        assert_eq!(p2.slept_ms, 0);
    }

    #[test]
    fn test_keepalive_display_active_is_callable() {
        // Must not panic; on non-macOS hosts it fails open to `true`.
        let _v: bool = keepalive_display_active();
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn test_keepalive_display_active_fails_open_off_macos() {
        assert!(keepalive_display_active());
    }

    // #1224: a keyring that could not be reached keeps the webview's
    // saved-credentials hint, while an answer from the keyring does not.
    // The inner messages are those of the Secret Service backend on Linux.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn credential_errors_mark_an_unreachable_keyring() {
        let backend = |message: &str| Box::new(std::io::Error::other(message.to_string()));
        let unreachable = [
            keyring::Error::NoStorageAccess(backend("Secret Service: unlock prompt was dismissed")),
            keyring::Error::NoStorageAccess(backend("Secret Service: object locked")),
            keyring::Error::PlatformFailure(backend(
                "DBus error: The name org.freedesktop.secrets was not provided by any .service files",
            )),
            keyring::Error::PlatformFailure(backend(
                "No DBus session or Secret Service provider found",
            )),
        ];
        for error in &unreachable {
            let message = credential_error(error, "read last_user");
            assert!(message.starts_with(KEYCHAIN_UNAVAILABLE_PREFIX), "{message}");
        }
        let answered = [
            keyring::Error::Ambiguous(Vec::new()),
            keyring::Error::BadEncoding(vec![0xff]),
        ];
        for error in &answered {
            let message = credential_error(error, "read last_user");
            assert!(!message.starts_with(KEYCHAIN_UNAVAILABLE_PREFIX), "{message}");
        }
    }

    // FLM-2197: a listing that cannot reach the Secret Service is an
    // unreachable keyring, as for the other credential errors.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_failed_listing_marks_an_unreachable_keyring() {
        let error = secret_service_names(KEYRING_SERVICE, || Err(zbus::Error::Address("no session bus".into())))
            .unwrap_err();
        assert!(error.starts_with(KEYCHAIN_UNAVAILABLE_PREFIX), "{error}");
    }

    #[cfg(not(target_os = "macos"))]
    const PROBE_SERVICE: &str = "com.processone.fluux.keyring-probe";
    const PROBE_SIGN_INS: [&str; 13] = [
        "alice@example.com", "bob@example.org", "carol@example.net", "alex@bücher.example", "last_user",
        "älice@example.com", "ÄLICE@example.com", "ᾀlice@example.com", "ᾈlice@example.com",
        "straße@example.com", "STRASSE@example.com", "dora@example.org", "erin@example.org",
    ];
    /// Pairs of spellings of a saved account and the next sign-in's: the
    /// first two differ in case outside ASCII, the last only under a
    /// one-to-many case mapping, which Windows does not apply.
    #[cfg(windows)]
    const PROBE_SPELLINGS: [(&str, &str, Option<bool>); 3] = [
        ("älice@example.com", "ÄLICE@example.com", Some(true)),
        ("ᾀlice@example.com", "ᾈlice@example.com", None),
        ("straße@example.com", "STRASSE@example.com", Some(false)),
    ];
    const PROBE_KEPT: &str = "openpgp_passphrase:alice@example.com";
    const PROBE_PASSES: [&str; 4] = [
        "logout",
        "logout from what an earlier version left",
        "logout after a switch from an internationalized address",
        "logout with nothing saved",
    ];

    /// Sweep records, removed with the folder holding them.
    struct ScratchFolder(std::path::PathBuf);

    impl Drop for ScratchFolder {
        fn drop(&mut self) {
            if let Err(error) = std::fs::remove_dir_all(&self.0) {
                eprintln!("cleanup could not remove {}: {error}", self.0.display());
            }
        }
    }

    /// Erases what the keyring probe wrote, also when an assertion fails
    /// first, so a failed run leaves no test credentials in a real keyring.
    struct ProbeCleanup<'a, S: credentials::SecretStore>(&'a S);

    impl<S: credentials::SecretStore> Drop for ProbeCleanup<'_, S> {
        fn drop(&mut self) {
            for name in PROBE_SIGN_INS.into_iter().chain([PROBE_KEPT]) {
                if let Err(error) = self.0.delete(name) {
                    eprintln!("probe cleanup could not erase {name}: {error}");
                }
            }
        }
    }

    /// Saves and erases on the ordered path the app's commands take: a
    /// switch, what an earlier version left, a switch from an address whose
    /// entry Windows finds only under the spelling it was saved with, which
    /// `known` leaves out, and nothing saved. `known` stands for the accounts
    /// the app remembers using on the device. A store that lists nothing
    /// (Windows) erases the sign-in a switch replaces at the switch.
    /// `fail_after` fails the probe once that pass has saved.
    fn keyring_probe(keyring: &impl credentials::SecretStore, known: &[String], fail_after: Option<&str>) {
        let present = || -> Vec<&str> {
            PROBE_SIGN_INS.into_iter().filter(|name| keyring.get(name).unwrap().is_some()).collect()
        };
        assert!(present().is_empty(), "the probe service already holds {:?}", present());
        assert!(keyring.get(PROBE_KEPT).unwrap().is_none(), "the probe service already holds {PROBE_KEPT}");
        // Armed only once the store holds nothing of the probe's, so a failed
        // check leaves entries it did not write.
        let _cleanup = ProbeCleanup(keyring);
        let changes = credentials::Coordinator::new();
        let asked = std::cell::Cell::new(0);
        let ask = || {
            asked.set(asked.get() + 1);
            asked.get()
        };
        let sign_in = |jid: &str| {
            let credentials = StoredCredentials {
                jid: jid.into(),
                password: "fixture-password".into(),
                server: None,
            };
            assert!(changes.save(keyring, &credentials, "probe", ask(), &[]).unwrap());
        };
        let lists_pointer = || keyring.names().unwrap().iter().any(|name| name == "last_user");
        let entry = |jid: &str| format!(r#"{{"jid":"{jid}","password":"fixture-password","server":null}}"#);
        keyring.set(PROBE_KEPT, "fixture-passphrase").unwrap();
        // After an update: A's entry and pointer in the earlier layout, and a
        // third account's entry an earlier version left, then B saved.
        for pass in PROBE_PASSES {
            let saved: &[&str] = match pass {
                "logout" => {
                    sign_in("alice@example.com");
                    sign_in("bob@example.org");
                    if lists_pointer() {
                        &["alice@example.com", "bob@example.org", "last_user"]
                    } else {
                        &["bob@example.org", "last_user"]
                    }
                }
                "logout from what an earlier version left" => {
                    keyring.set("carol@example.net", &entry("carol@example.net")).unwrap();
                    keyring.set("alice@example.com", &entry("alice@example.com")).unwrap();
                    keyring.set("last_user", "alice@example.com").unwrap();
                    sign_in("bob@example.org");
                    if lists_pointer() {
                        &["alice@example.com", "bob@example.org", "carol@example.net", "last_user"]
                    } else {
                        &["bob@example.org", "carol@example.net", "last_user"]
                    }
                }
                "logout after a switch from an internationalized address" => {
                    sign_in("alex@bücher.example");
                    sign_in("bob@example.org");
                    if lists_pointer() {
                        &["bob@example.org", "alex@bücher.example", "last_user"]
                    } else {
                        &["bob@example.org", "last_user"]
                    }
                }
                _ => &[],
            };
            println!("{pass}: before the erase {:?}", present());
            assert_ne!(fail_after, Some(pass), "failure injected after {pass}");
            assert_eq!(present(), saved);
            if !saved.is_empty() {
                assert_eq!(credentials::load(keyring).unwrap().unwrap().jid, "bob@example.org");
            }
            assert!(changes.record(false, known, "probe".into(), ask(), &[], true));
            changes.erase(keyring).unwrap();
            println!("{pass}: after the erase {:?}", present());
            assert!(present().is_empty());
            // Compared without printing it, so a failure shows no secret.
            assert!(keyring.get(PROBE_KEPT).unwrap().as_deref() == Some("fixture-passphrase"), "{PROBE_KEPT} changed");
        }
        println!("each erase removed every remembered sign-in and kept {PROBE_KEPT}");
    }

    /// Items of one service and account counted straight from the Secret
    /// Service, which `keyring` would refuse to read as ambiguous.
    #[cfg(target_os = "linux")]
    fn secret_service_count(service: &str, account: &str) -> usize {
        use std::collections::HashMap;
        use zbus::blocking::{Connection, Proxy};
        use zbus::zvariant::OwnedObjectPath;
        let connection = Connection::session().unwrap();
        let secrets = Proxy::new(&connection, "org.freedesktop.secrets", "/org/freedesktop/secrets", "org.freedesktop.Secret.Service").unwrap();
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) = secrets
            .call("SearchItems", &(HashMap::from([("service", service), ("username", account)]),))
            .unwrap();
        unlocked.len() + locked.len()
    }

    /// Writes an item the way `keyring` lays it out, without replacing a
    /// matching one: a duplicate, or with no target as keyring 1 wrote it.
    #[cfg(target_os = "linux")]
    fn secret_service_add(service: &str, account: &str, target: Option<&str>, secret: &str) {
        use std::collections::HashMap;
        use zbus::blocking::{Connection, Proxy};
        use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value};
        const BUS: &str = "org.freedesktop.secrets";
        let connection = Connection::session().unwrap();
        let secrets = Proxy::new(&connection, BUS, "/org/freedesktop/secrets", "org.freedesktop.Secret.Service").unwrap();
        let (_, session): (OwnedValue, OwnedObjectPath) = secrets.call("OpenSession", &("plain", Value::from(""))).unwrap();
        let mut attributes = HashMap::from([("service", service), ("username", account), ("application", "rust-keyring")]);
        attributes.extend(target.map(|target| ("target", target)));
        let properties = HashMap::from([
            ("org.freedesktop.Secret.Item.Label", Value::from("Fluux keyring probe")),
            ("org.freedesktop.Secret.Item.Attributes", Value::from(attributes)),
        ]);
        let secret: (ObjectPath, Vec<u8>, Vec<u8>, &str) =
            (session.as_ref(), Vec::new(), secret.as_bytes().to_vec(), "text/plain");
        let collection = Proxy::new(&connection, BUS, "/org/freedesktop/secrets/aliases/default", "org.freedesktop.Secret.Collection").unwrap();
        let (_, prompt): (OwnedObjectPath, OwnedObjectPath) =
            collection.call("CreateItem", &(properties, secret, false)).unwrap();
        assert_eq!(prompt.as_str(), "/", "the probe keyring asked to unlock");
    }

    // FLM-2197: the real Windows Credential Manager or Linux Secret Service,
    // under a service of its own, so no sign-in the app saved is touched.
    // FLUUX_KEYRING_PROBE_FAIL names a pass (or "duplicates") to fail after,
    // and the next run's first check shows the failed run left nothing.
    #[cfg(not(target_os = "macos"))]
    #[test]
    #[ignore = "writes to the keyring of the account running it; run on a disposable account"]
    fn desktop_keyring_probe() {
        let fail_after = std::env::var("FLUUX_KEYRING_PROBE_FAIL").ok();
        #[cfg(windows)]
        let scratch = ScratchFolder(std::env::temp_dir().join(format!("fluux-keyring-probe-{}", std::process::id())));
        // A store as the app finds it in a later run once a sweep succeeded
        // on this PC: its mark says so, so an erase lists nothing and reaches
        // entries by the names the app holds. Without a mark, its erase
        // would fail instead, since a sweep then cannot be recorded.
        #[cfg(windows)]
        let swept_on_this_pc = |service: &'static str| {
            let mark = scratch.0.join("swept").join(service).join(CREDENTIAL_SWEEP_FILE);
            std::fs::create_dir_all(mark.parent().unwrap()).unwrap();
            std::fs::write(&mark, SWEPT).unwrap();
            DesktopKeyring {
                service,
                sweep_mark: Some(mark),
                swept: Box::leak(Box::new(std::sync::atomic::AtomicBool::new(false))),
            }
        };
        #[cfg(windows)]
        let keyring = swept_on_this_pc(PROBE_SERVICE);
        #[cfg(not(windows))]
        let keyring = DesktopKeyring { service: PROBE_SERVICE };
        #[cfg(target_os = "linux")]
        const OTHER_SERVICE: &str = "com.processone.fluux.keyring-probe-other";
        // Counted raw, since keyring refuses to read duplicates as ambiguous.
        #[cfg(target_os = "linux")]
        for service in [PROBE_SERVICE, OTHER_SERVICE] {
            for name in PROBE_SIGN_INS.into_iter().chain([PROBE_KEPT]) {
                assert_eq!(secret_service_count(service, name), 0, "{service} already holds {name}");
            }
        }
        // Windows lists nothing; the app names the accounts it used there.
        let known: Vec<String> = if cfg!(target_os = "windows") {
            vec!["alice@example.com".into(), "carol@example.net".into()]
        } else {
            Vec::new()
        };
        keyring_probe(&keyring, &known, fail_after.as_deref());
        // A save under another spelling of the account the pointer names
        // keeps the entry Credential Manager reaches under both, and erases
        // the entry of a distinct target before the pointer moves off it.
        // `one_entry` is what Windows is expected to answer, None where the
        // probe only reports it.
        #[cfg(windows)]
        for (saved, next, one_entry) in PROBE_SPELLINGS {
            use credentials::SecretStore;
            let _cleanup = ProbeCleanup(&keyring);
            let changes = credentials::Coordinator::new();
            let sign_in = |jid: &str, seq: u64| {
                let credentials = StoredCredentials { jid: jid.into(), password: format!("{jid} password"), server: None };
                assert!(changes.save(&keyring, &credentials, "probe", seq, &[]).unwrap());
            };
            sign_in(saved, 1);
            let reached = keyring.get(next).unwrap().is_some();
            if let Some(expected) = one_entry {
                assert_eq!(reached, expected, "Credential Manager reaching {saved} under {next}");
            }
            assert_eq!(keyring.same_item(saved, next).unwrap(), reached, "{saved} and {next}");
            sign_in(next, 2);
            assert_eq!(credentials::load(&keyring).unwrap().unwrap().jid, next);
            println!(
                "{saved} then {next}: after the second save {saved} reaches {:?} and {next} reaches {:?}",
                keyring.stored_target(saved).unwrap(),
                keyring.stored_target(next).unwrap()
            );
            assert_eq!(keyring.get(saved).unwrap().is_some(), reached, "{saved} after a save under {next}");
            assert!(changes.record(false, &[next.to_string()], "probe".into(), 3, &[], true));
            changes.erase(&keyring).unwrap();
            assert!(keyring.get(saved).unwrap().is_none() && keyring.get(next).unwrap().is_none());
            println!("{saved} then {next}: one entry {reached}; the save kept it {reached}, the erase removed both");
        }
        // FLM-2206: the first logout's erase on this PC lists every
        // credential once and removes the sign-ins an earlier version left
        // for accounts nothing names; a later logout's erase lists nothing
        // and still removes the accounts the device names. A service whose
        // name ends with the probe's keeps its entry, and so does an entry
        // under another spelling of a swept account whose user name is not
        // that account, which Windows reads under the swept spelling too.
        #[cfg(windows)]
        {
            use credentials::SecretStore;
            const LOOKALIKE_SERVICE: &str = "other.com.processone.fluux.keyring-probe";
            let mark = scratch.0.join("local").join(CREDENTIAL_SWEEP_FILE);
            let probe = DesktopKeyring {
                service: PROBE_SERVICE,
                sweep_mark: Some(mark.clone()),
                swept: Box::leak(Box::new(std::sync::atomic::AtomicBool::new(false))),
            };
            let lookalike = swept_on_this_pc(LOOKALIKE_SERVICE);
            for name in PROBE_SIGN_INS.into_iter().chain([PROBE_KEPT]) {
                assert!(lookalike.get(name).unwrap().is_none(), "{LOOKALIKE_SERVICE} already holds {name}");
            }
            let _cleanup = (ProbeCleanup(&probe), ProbeCleanup(&lookalike));
            let earlier_version = |store: &DesktopKeyring, jid: &str| {
                let entry = format!(r#"{{"jid":"{jid}","password":"fixture-password","server":null}}"#);
                store.set(jid, &entry).unwrap();
            };
            let changes = credentials::Coordinator::new();
            let sign_in = |seq: u64| {
                let credentials = StoredCredentials { jid: "bob@example.org".into(), password: "fixture-password".into(), server: None };
                assert!(changes.save(&probe, &credentials, "probe", seq, &[]).unwrap());
            };
            let logout = |seq: u64, known: &[String]| {
                assert!(changes.record(false, known, "probe".into(), seq, &[], true));
                changes.erase(&probe).unwrap();
            };
            let saved = |names: &[&str]| -> Vec<String> {
                names.iter().filter(|name| probe.get(name).unwrap().is_some()).map(|name| name.to_string()).collect()
            };
            let recorded = || std::fs::read(&mark).is_ok_and(|state| state == SWEPT);
            // The target and user name of the entry Windows reads under
            // `target`, which may be stored under another spelling.
            let read = |target: &str| -> Option<(String, String)> {
                let entry = Entry::new_with_target(target, PROBE_SERVICE, "").unwrap();
                let credential = entry.get_credential().downcast_ref::<keyring::windows::WinCredential>().unwrap();
                match credential.get_credential() {
                    Ok(found) => Some((found.target_name, found.username)),
                    Err(keyring::Error::NoEntry) => None,
                    Err(error) => panic!("reading {target}: {error}"),
                }
            };
            let swept_alias = format!("ᾀlice@example.com.{PROBE_SERVICE}");
            let refused_alias = format!("ᾈlice@example.com.{PROBE_SERVICE}");
            earlier_version(&probe, "dora@example.org");
            earlier_version(&probe, "ᾀlice@example.com");
            Entry::new_with_target(&refused_alias, PROBE_SERVICE, "dave@example.org")
                .unwrap()
                .set_password("fixture-password")
                .unwrap();
            assert_eq!(read(&swept_alias), Some((swept_alias.clone(), "ᾀlice@example.com".to_string())));
            println!("before the sweep, {refused_alias} reads as {:?}", read(&refused_alias));
            earlier_version(&lookalike, "dora@example.org");
            probe.set(PROBE_KEPT, "fixture-passphrase").unwrap();
            sign_in(1);
            assert!(!recorded());
            logout(2, &[]);
            assert_eq!(saved(&["dora@example.org", "bob@example.org", "last_user"]), Vec::<String>::new());
            assert!(probe.get(PROBE_KEPT).unwrap().as_deref() == Some("fixture-passphrase"), "{PROBE_KEPT} changed");
            assert!(lookalike.get("dora@example.org").unwrap().is_some(), "{LOOKALIKE_SERVICE} lost its entry");
            // Read under the swept spelling, Windows now reaches the refused
            // entry: the spellings are aliases, and only the swept one went.
            assert_eq!(read(&swept_alias), Some((refused_alias.clone(), "dave@example.org".to_string())));
            assert_eq!(read(&refused_alias), Some((refused_alias.clone(), "dave@example.org".to_string())));
            assert!(recorded());
            println!("first logout's erase: removed dora@example.org, which nothing named, bob@example.org and {swept_alias}; kept {PROBE_KEPT}, the {LOOKALIKE_SERVICE} entry and {refused_alias} for dave@example.org; sweep recorded");
            probe.delete_target(&refused_alias, "dave@example.org").unwrap();
            earlier_version(&probe, "erin@example.org");
            earlier_version(&probe, "carol@example.net");
            sign_in(3);
            logout(4, &["carol@example.net".to_string()]);
            assert_eq!(saved(&["erin@example.org", "carol@example.net", "bob@example.org", "last_user"]), ["erin@example.org"]);
            println!("second logout's erase: no listing; removed bob@example.org and carol@example.net, which the device named, and left erin@example.org, which nothing named");
        }
        // Duplicates, an item keyring 1 wrote without a target, and another
        // service's item under the same account, which stays.
        #[cfg(target_os = "linux")]
        {
            let other = DesktopKeyring { service: OTHER_SERVICE };
            let _cleanup = (ProbeCleanup(&keyring), ProbeCleanup(&other));
            let earlier_version = |jid: &str| {
                let credentials = StoredCredentials { jid: jid.into(), password: "fixture-password".into(), server: None };
                serde_json::to_string(&credentials).unwrap()
            };
            secret_service_add(PROBE_SERVICE, "alice@example.com", Some("default"), &earlier_version("alice@example.com"));
            secret_service_add(PROBE_SERVICE, "alice@example.com", Some("default"), &earlier_version("alice@example.com"));
            secret_service_add(PROBE_SERVICE, "carol@example.net", None, &earlier_version("carol@example.net"));
            secret_service_add(OTHER_SERVICE, "alice@example.com", Some("default"), &earlier_version("alice@example.com"));
            assert_eq!(secret_service_count(PROBE_SERVICE, "alice@example.com"), 2);
            assert_eq!(secret_service_count(PROBE_SERVICE, "carol@example.net"), 1);
            assert_ne!(fail_after.as_deref(), Some("duplicates"), "failure injected after duplicates");
            let erase_all = || {
                let changes = credentials::Coordinator::new();
                assert!(changes.record(false, &[], "probe".into(), 1, &[], true));
                changes.erase(&keyring).unwrap();
            };
            erase_all();
            assert_eq!(secret_service_count(PROBE_SERVICE, "alice@example.com"), 0);
            assert_eq!(secret_service_count(PROBE_SERVICE, "carol@example.net"), 0);
            assert_eq!(secret_service_count(OTHER_SERVICE, "alice@example.com"), 1);
            println!("the erase removed duplicate and targetless items and kept {OTHER_SERVICE}");
            // A duplicated pointer, which keyring refuses to read as
            // ambiguous, stops no erase, whether the logout's own erase or a
            // sign-in saved after the logout runs it; that sign-in stays,
            // named by the one pointer it writes.
            for save_after_logout in [false, true] {
                let changes = credentials::Coordinator::new();
                let sign_in = |jid: &str, seq: u64| {
                    let credentials = StoredCredentials { jid: jid.into(), password: "fixture-password".into(), server: None };
                    assert!(changes.save(&keyring, &credentials, "probe", seq, &[]).unwrap());
                };
                sign_in("alice@example.com", 1);
                secret_service_add(PROBE_SERVICE, "last_user", Some("default"), "alice@example.com");
                assert_eq!(secret_service_count(PROBE_SERVICE, "last_user"), 2);
                assert!(changes.record(false, &[], "probe".into(), 2, &[], true));
                if save_after_logout {
                    sign_in("bob@example.org", 3);
                }
                changes.erase(&keyring).unwrap();
                assert_eq!(secret_service_count(PROBE_SERVICE, "alice@example.com"), 0);
                if save_after_logout {
                    assert_eq!(secret_service_count(PROBE_SERVICE, "last_user"), 1);
                    assert_eq!(credentials::load(&keyring).unwrap().unwrap().jid, "bob@example.org");
                    erase_all();
                } else {
                    assert_eq!(secret_service_count(PROBE_SERVICE, "last_user"), 0);
                }
                assert_eq!(secret_service_count(PROBE_SERVICE, "bob@example.org"), 0);
                println!("duplicated pointer, sign-in saved after the logout {save_after_logout}: erased, next sign-in kept");
            }
        }
    }

    #[derive(Default)]
    struct MemoryStore(std::cell::RefCell<std::collections::BTreeMap<String, String>>);

    impl credentials::SecretStore for MemoryStore {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            Ok(self.0.borrow().get(account).cloned())
        }
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            self.0.borrow_mut().insert(account.into(), secret.into());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.0.borrow_mut().remove(account);
            Ok(())
        }
    }

    // FLM-2197: a keyring probe that fails part way still erases what it
    // wrote, so a failed run on a real keyring leaves no test credentials.
    #[test]
    fn keyring_probe_erases_what_it_wrote_when_it_fails() {
        let store = MemoryStore::default();
        let known = ["alice@example.com", "carol@example.net"].map(String::from);
        keyring_probe(&store, &known, None);
        for pass in PROBE_PASSES {
            let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| keyring_probe(&store, &known, Some(pass))));
            assert!(run.is_err(), "{pass}");
            assert!(store.0.borrow().is_empty(), "{pass}: {:?}", store.0.borrow().keys().collect::<Vec<_>>());
        }
    }

    // FLM-2197: a probe that finds entries it did not write stops before
    // arming its cleanup, so a run beside existing entries leaves them.
    #[test]
    fn keyring_probe_leaves_entries_it_did_not_write() {
        for name in PROBE_SIGN_INS.into_iter().chain([PROBE_KEPT]) {
            let store = MemoryStore::default();
            store.0.borrow_mut().insert(name.into(), "existing".into());
            let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| keyring_probe(&store, &[], None)));
            assert!(run.is_err(), "{name}");
            assert_eq!(store.0.borrow().get(name).map(String::as_str), Some("existing"), "{name}");
        }
    }

    // FLM-2206: the Windows sweep reads every app's credentials and erases
    // only sign-ins this app's keyring service wrote.
    #[test]
    fn takes_only_this_services_entries_from_a_credential_listing() {
        let listing = [
            ("alice@example.com.com.processone.fluux", "alice@example.com"),
            ("ᾀlice@example.com.com.processone.fluux", "ᾈlice@example.com"),
            ("last_user.com.processone.fluux", "last_user"),
            ("openpgp_passphrase:alice@example.com.com.processone.fluux", "openpgp_passphrase:alice@example.com"),
            ("bob@example.org.other.com.processone.fluux", "bob@example.org"),
            ("bob@example.org.com.processone.fluux.keyring-probe", "bob@example.org"),
            ("git:https://github.com", "alice"),
            ("MicrosoftAccount:user=alice@example.com", "alice@example.com"),
            ("com.processone.fluux", "alice@example.com"),
        ];
        let accounts: Vec<String> = listing
            .into_iter()
            .filter_map(|(target, user)| service_account(target, user, "com.processone.fluux"))
            .collect();
        assert_eq!(
            accounts,
            ["alice@example.com", "ᾀlice@example.com", "last_user", "openpgp_passphrase:alice@example.com"]
        );
    }

    type Accept<'a> = &'a dyn Fn(&str, &str) -> Option<String>;

    /// A listing of `rows`, as Credential Manager answers it, kept as
    /// `credential_manager_sign_ins` keeps them: only what the sweep's filter
    /// accepts.
    fn listed<'a>(rows: &'a [(&str, &str)]) -> impl FnOnce(Accept) -> Result<Vec<(String, String)>, String> + 'a {
        move |accept| {
            Ok(rows.iter().filter_map(|(target, user)| Some((target.to_string(), accept(target, user)?))).collect())
        }
    }

    fn not_listed(_: Accept) -> Result<Vec<(String, String)>, String> {
        panic!("listed every credential again")
    }

    // FLM-2206 review: the Windows sweep deletes only the entries its filter
    // took, each under the target it was listed with, and once one succeeded
    // on this PC, a later run lists nothing.
    #[test]
    fn sweeps_the_listed_sign_ins_under_their_own_targets_once_on_this_pc() {
        use std::sync::atomic::AtomicBool;
        let scratch = ScratchFolder(std::env::temp_dir().join(format!("fluux-sweep-once-{}", std::process::id())));
        let mark = scratch.0.join("local").join(CREDENTIAL_SWEEP_FILE);
        let rows = [
            ("carol@example.net.com.processone.fluux", "carol@example.net"),
            ("ᾀlice@example.com.com.processone.fluux", "ᾈlice@example.com"),
            ("ᾈlice@example.com.com.processone.fluux", "dave@example.com"),
            ("last_user.com.processone.fluux", "last_user"),
            ("openpgp_passphrase:carol@example.net.com.processone.fluux", "openpgp_passphrase:carol@example.net"),
            ("mcp-token.com.processone.fluux", "mcp-token"),
            ("bob@example.org.other.com.processone.fluux", "bob@example.org"),
        ];
        let mut deleted = Vec::new();
        let swept = AtomicBool::new(false);
        sweep_once(Some(&mark), &swept, "com.processone.fluux", listed(&rows), |target, account| {
            deleted.push(format!("{target} as {account}"));
            Ok(())
        })
        .unwrap();
        assert_eq!(
            deleted,
            [
                "carol@example.net.com.processone.fluux as carol@example.net",
                "ᾀlice@example.com.com.processone.fluux as ᾀlice@example.com",
            ]
        );
        assert_eq!(std::fs::read(&mark).unwrap(), b"swept");
        let next_run = AtomicBool::new(false);
        sweep_once(Some(&mark), &next_run, "com.processone.fluux", not_listed, |_, _| Ok(())).unwrap();
    }

    // FLM-2206 review: without a sweep record it can read and write, Windows
    // lists nothing, so a sweep that succeeded does not run on every logout,
    // and the sweep fails, so the logout's notice says the cleanup did not run.
    #[test]
    fn fails_without_listing_while_the_sweep_record_is_unavailable() {
        use std::sync::atomic::AtomicBool;
        let swept = AtomicBool::new(false);
        assert!(sweep_once(None, &swept, "com.processone.fluux", not_listed, |_, _| Ok(())).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let scratch = ScratchFolder(std::env::temp_dir().join(format!("fluux-sweep-unavailable-{}", std::process::id())));
            std::fs::create_dir_all(&scratch.0).unwrap();
            let unreadable = scratch.0.join(CREDENTIAL_SWEEP_FILE);
            std::fs::write(&unreadable, b"swept").unwrap();
            std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o200)).unwrap();
            let read_only = scratch.0.join("read-only");
            std::fs::create_dir(&read_only).unwrap();
            std::fs::set_permissions(&read_only, std::fs::Permissions::from_mode(0o500)).unwrap();
            let unwritable = read_only.join(CREDENTIAL_SWEEP_FILE);
            let unreadable_run = sweep_once(Some(&unreadable), &swept, "com.processone.fluux", not_listed, |_, _| Ok(()));
            let unwritable_run = sweep_once(Some(&unwritable), &swept, "com.processone.fluux", not_listed, |_, _| Ok(()));
            std::fs::set_permissions(&read_only, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert!(unreadable_run.is_err());
            assert!(unwritable_run.is_err());
        }
        assert!(!swept.load(std::sync::atomic::Ordering::Acquire));
    }

    // FLM-2206 review: a sweep that succeeded but could not save its record,
    // here because the record could not be written for a moment, does not
    // list again; the next logout saves the record, which a later run of the
    // app then finds.
    #[test]
    fn saves_the_record_of_a_sweep_at_the_next_logout_without_listing_again() {
        use std::sync::atomic::AtomicBool;
        let scratch = ScratchFolder(std::env::temp_dir().join(format!("fluux-sweep-unsaved-{}", std::process::id())));
        let mark = scratch.0.join(CREDENTIAL_SWEEP_FILE);
        let rows = [("carol@example.net.com.processone.fluux", "carol@example.net")];
        let swept = AtomicBool::new(false);
        sweep_once(Some(&mark), &swept, "com.processone.fluux", listed(&rows), |_, _| {
            std::fs::remove_file(&mark).unwrap();
            std::fs::create_dir(&mark).unwrap();
            Ok(())
        })
        .unwrap();
        assert!(mark.is_dir());
        std::fs::remove_dir(&mark).unwrap();
        std::fs::write(&mark, b"").unwrap();
        sweep_once(Some(&mark), &swept, "com.processone.fluux", not_listed, |_, _| Ok(())).unwrap();
        assert_eq!(std::fs::read(&mark).unwrap(), b"swept");
        let next_run = AtomicBool::new(false);
        sweep_once(Some(&mark), &next_run, "com.processone.fluux", not_listed, |_, _| Ok(())).unwrap();
    }

    // FLM-2206 review: a sweep that succeeded but whose record was not saved
    // before the app quit leaves the empty record it wrote before listing.
    // After a restart, the next logout does not list again, since that sweep
    // may have succeeded, but fails, so its notice says a saved password may
    // remain; the sweep is then recorded, and a later logout neither lists
    // nor fails.
    #[test]
    fn reports_without_listing_when_a_restart_lost_the_record_of_a_sweep() {
        use std::sync::atomic::AtomicBool;
        let scratch = ScratchFolder(std::env::temp_dir().join(format!("fluux-sweep-restart-{}", std::process::id())));
        let mark = scratch.0.join(CREDENTIAL_SWEEP_FILE);
        let rows = [("carol@example.net.com.processone.fluux", "carol@example.net")];
        let before_restart = AtomicBool::new(false);
        sweep_once(Some(&mark), &before_restart, "com.processone.fluux", listed(&rows), |_, _| {
            std::fs::remove_file(&mark).unwrap();
            std::fs::create_dir(&mark).unwrap();
            Ok(())
        })
        .unwrap();
        std::fs::remove_dir(&mark).unwrap();
        std::fs::write(&mark, b"").unwrap();
        let after_restart = AtomicBool::new(false);
        assert!(sweep_once(Some(&mark), &after_restart, "com.processone.fluux", not_listed, |_, _| Ok(())).is_err());
        assert_eq!(std::fs::read(&mark).unwrap(), b"swept");
        let next_run = AtomicBool::new(false);
        sweep_once(Some(&mark), &next_run, "com.processone.fluux", not_listed, |_, _| Ok(())).unwrap();
    }

    // FLM-2206 review: a sweep whose listing or a delete failed is not
    // recorded but records its failure, so the next logout lists again, also
    // where its record can be written but no longer removed: here its folder
    // turns read-only while it lists.
    #[test]
    fn records_no_sweep_when_its_listing_or_a_delete_fails() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let scratch = ScratchFolder(std::env::temp_dir().join(format!("fluux-sweep-failed-{}", std::process::id())));
        let folder = scratch.0.join("local");
        let mark = folder.join(CREDENTIAL_SWEEP_FILE);
        let set_folder_mode = |_mode: u32| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(_mode)).unwrap();
            }
        };
        let rows = [("carol@example.net.com.processone.fluux", "carol@example.net")];
        let swept = AtomicBool::new(false);
        let recorded = || swept.load(Ordering::Acquire) || std::fs::read(&mark).is_ok_and(|state| state == b"swept");
        let failed_listing = sweep_once(Some(&mark), &swept, "com.processone.fluux", |_: Accept| {
            set_folder_mode(0o500);
            Err("listing failed".into())
        }, |_, _| Ok(()));
        let failed_listing_recorded = recorded();
        let failed_delete =
            sweep_once(Some(&mark), &swept, "com.processone.fluux", listed(&rows), |_, _| Err("denied".into()));
        let failed_delete_recorded = recorded();
        let next_logout = sweep_once(Some(&mark), &swept, "com.processone.fluux", listed(&rows), |_, _| Ok(()));
        set_folder_mode(0o700);
        assert_eq!(failed_listing, Err("listing failed".into()));
        assert!(!failed_listing_recorded);
        assert_eq!(failed_delete, Err("denied".into()));
        assert!(!failed_delete_recorded);
        assert_eq!(next_logout, Ok(()));
        assert!(recorded());
    }

    #[test]
    fn test_keepalive_step_steady_state_uses_probe_and_interval() {
        let (payload, wait) =
            keepalive_step(KEEPALIVE_INTERVAL, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN, || true);
        assert!(payload.display_active);
        assert_eq!(payload.slept_ms, 0);
        assert_eq!(wait, KEEPALIVE_INTERVAL);
    }

    #[test]
    fn test_keepalive_step_sleep_gap_immediate_and_carries_slept_ms() {
        let elapsed = Duration::from_secs(9000);
        let (payload, wait) =
            keepalive_step(elapsed, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN, || true);
        assert_eq!(payload.slept_ms, 9_000_000);
        assert_eq!(wait, Duration::ZERO);
    }

    #[test]
    fn test_keepalive_step_probe_read_fresh_each_call() {
        // Probe flips false→true between calls; each payload reflects the
        // value read at that call (guards the stuck-`false` landmine).
        let state = std::cell::Cell::new(false);
        let probe = || {
            let v = state.get();
            state.set(!v);
            v
        };
        let (p1, _) = keepalive_step(KEEPALIVE_INTERVAL, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN, &probe);
        let (p2, _) = keepalive_step(KEEPALIVE_INTERVAL, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN, &probe);
        assert!(!p1.display_active);
        assert!(p2.display_active);
    }

    #[test]
    fn test_keepalive_step_display_inactive_still_emits() {
        // Display off → still produce a payload (the tick keeps arriving so
        // the state machine can learn when the display returns).
        let (payload, wait) =
            keepalive_step(KEEPALIVE_INTERVAL, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN, || false);
        assert!(!payload.display_active);
        assert_eq!(payload.slept_ms, 0);
        assert_eq!(wait, KEEPALIVE_INTERVAL);
    }

    #[test]
    fn test_next_wait_no_gap_uses_interval() {
        assert_eq!(next_wait(None), KEEPALIVE_INTERVAL);
    }

    #[test]
    fn test_next_wait_after_gap_fires_immediately() {
        // A detected sleep gap → fire the next tick immediately (zero wait).
        assert_eq!(next_wait(Some(9_000_000)), Duration::ZERO);
    }

    #[test]
    fn test_detect_sleep_gap_normal_interval_no_gap() {
        // Steady-state 30s tick: not a sleep.
        assert_eq!(
            detect_sleep_gap(KEEPALIVE_INTERVAL, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN),
            None
        );
    }

    #[test]
    fn test_detect_sleep_gap_scheduler_jitter_no_false_positive() {
        // 30s + 89s of jitter is still under the 120s floor → no false positive.
        let elapsed = KEEPALIVE_INTERVAL + Duration::from_secs(89);
        assert_eq!(detect_sleep_gap(elapsed, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN), None);
    }

    #[test]
    fn test_detect_sleep_gap_exact_floor_is_gap() {
        // Exactly interval + margin = 120s → treated as slept (inclusive boundary).
        let elapsed = KEEPALIVE_INTERVAL + SLEEP_GAP_MARGIN;
        assert_eq!(
            detect_sleep_gap(elapsed, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN),
            Some(120_000)
        );
    }

    #[test]
    fn test_detect_sleep_gap_long_sleep_returns_millis() {
        let elapsed = Duration::from_secs(9000);
        assert_eq!(
            detect_sleep_gap(elapsed, KEEPALIVE_INTERVAL, SLEEP_GAP_MARGIN),
            Some(9_000_000)
        );
    }

    #[test]
    fn test_build_keepalive_payload_carries_fields() {
        let payload = build_keepalive_payload(true, 90_000);
        assert!(payload.display_active);
        assert_eq!(payload.slept_ms, 90_000);
    }

    #[test]
    fn test_build_keepalive_payload_inactive_display() {
        let payload = build_keepalive_payload(false, 0);
        assert!(!payload.display_active);
        assert_eq!(payload.slept_ms, 0);
    }

    #[test]
    fn test_keepalive_payload_serializes_camel_case() {
        let payload = KeepalivePayload {
            display_active: true,
            slept_ms: 120_000,
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        assert_eq!(json, r#"{"displayActive":true,"sleptMs":120000}"#);
    }

    #[test]
    fn test_keepalive_payload_is_clone() {
        let payload = KeepalivePayload {
            display_active: false,
            slept_ms: 0,
        };
        let cloned = payload.clone();
        assert!(!cloned.display_active);
        assert_eq!(cloned.slept_ms, 0);
    }
}
