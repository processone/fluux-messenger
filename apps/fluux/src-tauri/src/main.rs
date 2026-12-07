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
#[cfg(any(target_os = "macos", test))]
mod credentials;
// Refusals of keychain items, answered on every platform for the OpenPGP key storage.
mod keychain_refusal;
#[cfg(any(target_os = "macos", test))]
mod macos_secrets;

// The iOS localStorage file format, tested in the native host test suite.
#[cfg(test)]
mod native_storage;

// Native startup policy is independent of React, XMPP and storage.
#[cfg(any(target_os = "macos", test))]
mod startup_recovery;

// Linux: Apply WebKitGTK GPU workaround env vars BEFORE main() runs.
// This uses ctor to run a static constructor before any other code,
// ensuring the env vars are set before WebKitGTK initializes.
//
// WEBKIT_DISABLE_DMABUF_RENDERER is always set to work around a Wayland crash:
// "Error 71 (Protocol error) dispatching to Wayland display."
// See: https://github.com/tauri-apps/tauri/issues/10702
//
// WEBKIT_DISABLE_COMPOSITING_MODE is additionally set when FLUUX_DISABLE_GPU
// is defined, for NVIDIA EGL display issues (grey screen / EGL_BAD_PARAMETER).
#[cfg(target_os = "linux")]
#[ctor::ctor(unsafe)]
fn set_linux_webkit_env() {
    // Work around WebKitGTK dmabuf renderer crash on Wayland
    std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");

    // Full GPU disable on request (for NVIDIA EGL issues)
    if std::env::var("FLUUX_DISABLE_GPU").is_ok() {
        std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    }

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
#[cfg(not(target_os = "macos"))]
use serde::Deserialize;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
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

// Ordinary builds share diagnostics for continuity across release and Dev;
// disposable GUI builds must use their isolated identity.
const LOG_DIR_NAME: &str = "net.processone.fluux";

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

#[cfg(target_os = "macos")]
use credentials::StoredCredentials;

/// Credentials stored in the OS keychain
#[cfg(not(target_os = "macos"))]
#[derive(Serialize, Deserialize)]
pub struct StoredCredentials {
    pub jid: String,
    pub password: String,
    pub server: Option<String>,
}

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

/// Save credentials to OS keychain.
/// Runs on a background thread to avoid blocking the main thread when
/// macOS shows a keychain authorization dialog.
#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn save_credentials(
    jid: String,
    password: String,
    server: Option<String>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let entry = Entry::new(KEYRING_SERVICE, &jid).map_err(|e| {
            tracing::error!("Keychain: failed to create entry for {}: {}", jid, e);
            format!("Failed to create keyring entry: {}", e)
        })?;

        let credentials = StoredCredentials {
            jid: jid.clone(),
            password,
            server,
        };
        let json = serde_json::to_string(&credentials).map_err(|e| {
            tracing::error!(
                "Keychain: failed to serialize credentials for {}: {}",
                jid,
                e
            );
            format!("Failed to serialize credentials: {}", e)
        })?;

        entry.set_password(&json).map_err(|e| {
            let desc = credential_error(&e, "save");
            tracing::error!("Keychain: {} for {}", desc, jid);
            desc
        })?;

        // Also store the JID as the "last user" so we know which account to load
        let last_user_entry = Entry::new(KEYRING_SERVICE, "last_user").map_err(|e| {
            tracing::error!("Keychain: failed to create last_user entry: {}", e);
            format!("Failed to create last_user entry: {}", e)
        })?;
        last_user_entry
            .set_password(&credentials.jid)
            .map_err(|e| {
                let desc = credential_error(&e, "save last_user");
                tracing::error!("Keychain: {} for {}", desc, jid);
                desc
            })?;

        tracing::info!("Keychain: saved credentials for {}", jid);
        Ok(())
    })
    .await
    .map_err(|e| format!("Keychain task panicked: {}", e))?
}

/// Get credentials from OS keychain.
/// Runs on a background thread to avoid blocking the main thread when
/// macOS shows a keychain authorization dialog.
#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
    tokio::task::spawn_blocking(move || {
        // First get the last used JID
        let last_user_entry = Entry::new(KEYRING_SERVICE, "last_user").map_err(|e| {
            tracing::error!("Keychain: failed to create last_user entry: {}", e);
            format!("Failed to create last_user entry: {}", e)
        })?;

        let jid = match last_user_entry.get_password() {
            Ok(jid) => jid,
            Err(keyring::Error::NoEntry) => {
                tracing::debug!("Keychain: no last_user entry found");
                return Ok(None);
            }
            Err(e) => {
                let desc = credential_error(&e, "read last_user");
                tracing::error!("Keychain: {}", desc);
                return Err(desc);
            }
        };

        // Now get the credentials for that JID
        let entry = Entry::new(KEYRING_SERVICE, &jid).map_err(|e| {
            tracing::error!("Keychain: failed to create entry for {}: {}", jid, e);
            format!("Failed to create keyring entry: {}", e)
        })?;

        match entry.get_password() {
            Ok(json) => {
                let credentials: StoredCredentials = serde_json::from_str(&json).map_err(|e| {
                    tracing::error!("Keychain: failed to parse credentials for {}: {}", jid, e);
                    format!("Failed to parse credentials: {}", e)
                })?;
                tracing::info!("Keychain: loaded credentials for {}", jid);
                Ok(Some(credentials))
            }
            Err(keyring::Error::NoEntry) => {
                tracing::debug!("Keychain: no credentials found for {}", jid);
                Ok(None)
            }
            Err(e) => {
                let desc = credential_error(&e, &format!("read credentials for {}", jid));
                tracing::error!("Keychain: {}", desc);
                Err(desc)
            }
        }
    })
    .await
    .map_err(|e| format!("Keychain task panicked: {}", e))?
}

/// Delete credentials from OS keychain.
/// Runs on a background thread to avoid blocking the main thread when
/// macOS shows a keychain authorization dialog.
#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn delete_credentials() -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        // Get the last used JID
        let last_user_entry = Entry::new(KEYRING_SERVICE, "last_user").map_err(|e| {
            tracing::error!("Keychain: failed to create last_user entry: {}", e);
            format!("Failed to create last_user entry: {}", e)
        })?;

        if let Ok(jid) = last_user_entry.get_password() {
            // Delete the credentials entry
            let entry = Entry::new(KEYRING_SERVICE, &jid).map_err(|e| {
                tracing::error!("Keychain: failed to create entry for {}: {}", jid, e);
                format!("Failed to create keyring entry: {}", e)
            })?;
            match entry.delete_credential() {
                Ok(()) => tracing::info!("Keychain: deleted credentials for {}", jid),
                Err(keyring::Error::NoEntry) => {
                    tracing::debug!("Keychain: no credentials to delete for {}", jid)
                }
                Err(e) => {
                    let desc =
                        classify_keyring_error(&e, &format!("delete credentials for {}", jid));
                    tracing::warn!("Keychain: {}", desc);
                }
            }
        } else {
            tracing::debug!("Keychain: no last_user entry to look up for deletion");
        }

        // Delete the last_user entry
        match last_user_entry.delete_credential() {
            Ok(()) => tracing::debug!("Keychain: deleted last_user entry"),
            Err(keyring::Error::NoEntry) => {
                tracing::debug!("Keychain: no last_user entry to delete")
            }
            Err(e) => {
                let desc = classify_keyring_error(&e, "delete last_user");
                tracing::warn!("Keychain: {}", desc);
            }
        }

        Ok(())
    })
    .await
    .map_err(|e| format!("Keychain task panicked: {}", e))?
}

// All macOS consumers use the same serialized cache, including prewarm and
// OpenPGP. The logical layout is shared with iOS without changing its backend.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn save_credentials(
    jid: String,
    password: String,
    server: Option<String>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        credentials::save(
            macos_secrets::secrets(),
            &credentials::StoredCredentials {
                jid,
                password,
                server,
            },
        )
    })
    .await
    .map_err(|e| format!("Keychain task panicked: {e}"))?
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
    tokio::task::spawn_blocking(|| credentials::load(macos_secrets::secrets()))
        .await
        .map_err(|e| format!("Keychain task panicked: {e}"))?
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn delete_credentials(force: Option<bool>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        if force.unwrap_or(false) {
            credentials::delete_macos_explicit(macos_secrets::secrets())
        } else {
            credentials::delete_macos(macos_secrets::secrets())
        }
    })
        .await
        .map_err(|e| format!("Keychain task panicked: {e}"))?
}

/// Exit the app (called by frontend after graceful disconnect)
#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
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

fn default_log_identity(identifier: &str) -> &str {
    if cfg!(feature = "windows-gui-test") {
        identifier
    } else {
        LOG_DIR_NAME
    }
}

/// Daily log files kept in [`LOG_DAILY_DIR`], so a reporter's folder holds two weeks of
/// context and never grows without bound.
const LOG_FILES_KEPT: usize = 14;

/// Where the default daily logs live, inside the default log folder. Pruning happens only here:
/// releases without registration write to the folder itself, and could hold a file open there.
const LOG_DAILY_DIR: &str = "daily";

/// Whether `name` is exactly a daily log's name, `fluux.YYYY-MM-DD.log` with
/// a date on the calendar. A saved copy such as `fluux.support.log` is the user's file and never
/// matches.
fn is_daily_log_name(name: &str) -> bool {
    let Some(date) = name
        .strip_prefix("fluux.")
        .and_then(|rest| rest.strip_suffix(".log"))
    else {
        return false;
    };
    let shaped = date.len() == 10
        && date.bytes().enumerate().all(|(i, byte)| match i {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    if !shaped {
        return false;
    }
    let number = |range: std::ops::Range<usize>| date[range].parse::<u32>().unwrap_or(0);
    let (year, month, day) = (number(0..4), number(5..7), number(8..10));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    };
    (1..=days).contains(&day)
}

/// The name of the log of a day counted from the Unix epoch.
fn daily_log_name(day: u64) -> String {
    // Howard Hinnant's civil-from-days, over eras of 400 years that start on 1 March.
    let shifted = day + 719_468;
    let era = shifted / 146_097;
    let of_era = shifted % 146_097;
    let year_of_era = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * of_year + 2) / 153;
    let day_of_month = of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 };
    let year = year_of_era + era * 400 + u64::from(month <= 2);
    format!("fluux.{year:04}-{month:02}-{day_of_month:02}.log")
}

/// Remove all but [`LOG_FILES_KEPT`] daily logs: `active`, which is being written, and the
/// latest-dated ones before it. The date in the name orders them: creation times are coarse,
/// absent on some file systems, and changed by copying.
///
/// A log dated after `active` is never removed: files left ahead by a clock change are not
/// ordered against today's by anything that can be trusted.
fn prune_daily_logs(folder: &OwnFolder, active: &str) {
    let Some(entries) = folder.names() else {
        return;
    };
    let mut names: Vec<String> = entries
        .into_iter()
        .filter_map(|name| name.into_string().ok())
        .filter(|name| is_daily_log_name(name) && name.as_str() < active && folder.is_file(name))
        .collect();
    names.sort_unstable_by(|a, b| b.cmp(a));
    let old = &names[names.len().min(LOG_FILES_KEPT - 1)..];
    if old.is_empty() {
        return;
    }
    let held = files_held_open();
    // `/proc` reports resolved paths. Without the folder's, an open file cannot be recognized.
    let Some(resolved) = folder.resolved() else {
        return;
    };
    for name in old {
        if !held.contains(&resolved.join(name)) {
            // A file that cannot be removed now is tried again at the next start or day.
            folder.remove(name);
        }
    }
}

/// Days since the Unix epoch in UTC, where one day's log ends and the next begins.
fn utc_day() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() / 86_400)
}

/// Held while a writer registers and while one prunes, so none can appear in the middle.
const LOG_PRUNE_LOCK: &str = ".fluux-prune.lock";
const LOG_WRITER_PREFIX: &str = ".fluux-writer-";

/// Exactly a name [`Registration::new`] creates, so cleanup never removes a file of anyone else's.
fn is_writer_marker(name: &str) -> bool {
    name.strip_prefix(LOG_WRITER_PREFIX)
        .and_then(|rest| rest.strip_suffix(".lock"))
        .is_some_and(|id| id.len() == 36 && uuid::Uuid::try_parse(id).is_ok())
}

/// A writer's registration in a folder where logs may be pruned: a lock file of its own, held
/// for as long as it lives and never given up. Ordinary and development builds, and a launch
/// whose `--log-file` points into the default folder, can all write there, and which older file
/// another one holds open cannot be known from its date once a clock has been changed. So logs
/// are removed only by a writer that is alone, since Linux would unlink an open file and its
/// owner would go on writing into nothing.
struct Registration {
    /// Where it registered, and the only folder it prunes.
    folder: OwnFolder,
    /// The name the folder was opened by.
    log_dir: std::path::PathBuf,
    name: String,
    _held: std::fs::File,
}

impl Registration {
    /// `None`, and so no pruning, where the folder is a link or cannot take locks.
    fn new(log_dir: &std::path::Path) -> Option<Self> {
        std::fs::create_dir_all(log_dir).ok()?;
        let folder = OwnFolder::open(log_dir)?;
        let gate = folder.open_lock_file(LOG_PRUNE_LOCK)?;
        gate.lock().ok()?;
        // The folder can have been replaced during the wait for the gate.
        if !folder.is_still_at(log_dir) {
            return None;
        }
        // Random, because sandboxed instances sharing the folder can have the same process id.
        let name = format!("{LOG_WRITER_PREFIX}{}.lock", uuid::Uuid::new_v4());
        let held = folder.create_file(&name)?;
        held.lock().ok()?;
        // Once more with the marker made: the folder can have been replaced meanwhile.
        if !folder.is_still_at(log_dir) {
            return None;
        }
        Some(Self {
            folder,
            log_dir: log_dir.to_path_buf(),
            name,
            _held: held,
        })
    }

    /// Prune around `active` if no other writer is registered.
    fn prune_if_alone(&self, active: &str) {
        // A folder that is no longer the daily one is left as it is.
        if !self.folder.is_still_at(&self.log_dir) {
            return;
        }
        let Some(gate) = self.folder.open_lock_file(LOG_PRUNE_LOCK) else {
            return;
        };
        if gate.lock().is_ok() && self.folder.is_still_at(&self.log_dir) && self.is_alone() {
            prune_daily_logs(&self.folder, active);
        }
    }

    /// Whether every other registration is left over from a process that has ended. Those are
    /// removed. Anything that cannot be read counts as a live writer.
    fn is_alone(&self) -> bool {
        let Some(names) = self.folder.names() else {
            return false;
        };
        for name in names {
            let Some(name) = name.to_str() else {
                continue;
            };
            if !is_writer_marker(name) || name == self.name {
                continue;
            }
            let ended = self
                .folder
                .open_existing(name)
                .is_some_and(|other| other.try_lock().is_ok());
            if !ended {
                return false;
            }
            self.folder.remove(name);
        }
        true
    }
}

/// Pins a directory only while it is a plain one, so nothing is created through a link already
/// there. Checked again afterwards, because sharing cannot stop an empty directory from becoming
/// a junction: then the pin landed beyond it and goes as it closes, before any lock is made.
#[cfg(any(windows, test))]
fn pin_if_plain<P>(is_plain: impl Fn() -> bool, pin: impl FnOnce() -> Option<P>) -> Option<P> {
    if !is_plain() {
        return None;
    }
    let pinned = pin()?;
    is_plain().then_some(pinned)
}

/// A real directory, never a link or junction, held open so that every lock, marker, removal and
/// exported log is that directory's even if its name comes to lead elsewhere. Through the name,
/// pruning could reach logs outside it, such as those in the folder above the daily one, and the
/// diagnostics export could read another folder's files.
///
/// Unix resolves each name against the open directory. Windows has no such calls, so the path is
/// pinned instead: it is resolved through every junction above the directory, the handle on the
/// directory refuses to share deletion, and a pin file held open in it keeps it non-empty. It
/// cannot then be renamed or removed, nor made a junction.
struct OwnFolder {
    handle: std::fs::File,
    #[cfg(windows)]
    path: std::path::PathBuf,
    /// An open file that keeps the directory non-empty, so it cannot be made a junction.
    #[cfg(windows)]
    _pin: std::fs::File,
}

#[cfg(unix)]
impl OwnFolder {
    fn open(dir: &std::path::Path) -> Option<Self> {
        use rustix::fs::{Mode, OFlags};
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let handle = rustix::fs::open(dir, flags, Mode::empty()).ok()?;
        Some(Self {
            handle: handle.into(),
        })
    }

    fn file_with(&self, name: &str, extra: rustix::fs::OFlags) -> Option<std::fs::File> {
        use rustix::fs::{Mode, OFlags};
        let flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC | extra;
        rustix::fs::openat(&self.handle, name, flags, Mode::from_raw_mode(0o666))
            .ok()
            .map(Into::into)
    }

    fn open_lock_file(&self, name: &str) -> Option<std::fs::File> {
        self.file_with(name, rustix::fs::OFlags::CREATE)
    }

    fn append(&self, name: &str) -> std::io::Result<std::fs::File> {
        use rustix::fs::{Mode, OFlags};
        let flags = OFlags::WRONLY
            | OFlags::APPEND
            | OFlags::CREATE
            | OFlags::NOFOLLOW
            | OFlags::CLOEXEC;
        let file = rustix::fs::openat(&self.handle, name, flags, Mode::from_raw_mode(0o666))?;
        Ok(file.into())
    }

    fn create_file(&self, name: &str) -> Option<std::fs::File> {
        self.file_with(name, rustix::fs::OFlags::CREATE | rustix::fs::OFlags::EXCL)
    }

    fn open_existing(&self, name: &str) -> Option<std::fs::File> {
        self.file_with(name, rustix::fs::OFlags::empty())
    }

    /// `None` if any entry cannot be read.
    fn names(&self) -> Option<Vec<std::ffi::OsString>> {
        use std::os::unix::ffi::OsStrExt;
        rustix::fs::Dir::read_from(&self.handle)
            .ok()?
            .map(|entry| {
                let entry = entry.ok()?;
                Some(std::ffi::OsStr::from_bytes(entry.file_name().to_bytes()).to_os_string())
            })
            .collect()
    }

    fn stat(&self, name: &str) -> Option<rustix::fs::Stat> {
        rustix::fs::statat(&self.handle, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW).ok()
    }

    fn is_link(&self, name: &str) -> bool {
        self.stat(name)
            .is_some_and(|stat| rustix::fs::FileType::from_raw_mode(stat.st_mode).is_symlink())
    }

    fn is_file(&self, name: &str) -> bool {
        self.stat(name)
            .is_some_and(|stat| rustix::fs::FileType::from_raw_mode(stat.st_mode).is_file())
    }

    fn remove(&self, name: &str) {
        let _ = rustix::fs::unlinkat(&self.handle, name, rustix::fs::AtFlags::empty());
    }

    /// Whether `dir` still names this directory.
    fn is_still_at(&self, dir: &std::path::Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        matches!(
            (self.handle.metadata(), std::fs::symlink_metadata(dir)),
            (Ok(held), Ok(named)) if (held.dev(), held.ino()) == (named.dev(), named.ino())
        )
    }

    /// The directory's current path.
    fn resolved(&self) -> Option<std::path::PathBuf> {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            std::fs::read_link(format!("/proc/self/fd/{}", self.handle.as_raw_fd())).ok()
        }
        // Only Linux lists open files, so nothing is compared with this elsewhere.
        #[cfg(not(target_os = "linux"))]
        {
            Some(std::path::PathBuf::new())
        }
    }
}

#[cfg(windows)]
impl OwnFolder {
    fn open(dir: &std::path::Path) -> Option<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_READ_AND_WRITE: u32 = 0x1 | 0x2;
        // Needed to open a directory at all.
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        // The junction or link itself, not where it leads.
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let path = Self::resolve(dir)?;
        let handle = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(SHARE_READ_AND_WRITE)
            .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT)
            .open(&path)
            .ok()?;
        let pin = pin_if_plain(
            || handle.metadata().is_ok_and(|held| held.is_dir()),
            || Self::pin(&path),
        )?;
        Some(Self {
            handle,
            path,
            _pin: pin,
        })
    }

    /// A new file that Windows removes when it closes.
    fn pin(dir: &std::path::Path) -> Option<std::fs::File> {
        use std::os::windows::fs::OpenOptionsExt;
        const GENERIC_WRITE_AND_DELETE: u32 = 0x4000_0000 | 0x0001_0000;
        const DELETE_ON_CLOSE: u32 = 0x0400_0000;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .access_mode(GENERIC_WRITE_AND_DELETE)
            .share_mode(0)
            .custom_flags(DELETE_ON_CLOSE)
            .open(dir.join(format!(".fluux-pin-{}.tmp", uuid::Uuid::new_v4())))
            .ok()
    }

    /// `dir` by a path with no junction or link above its last name.
    fn resolve(dir: &std::path::Path) -> Option<std::path::PathBuf> {
        // A drive's root has neither, and cannot be a junction.
        let (Some(parent), Some(name)) = (dir.parent(), dir.file_name()) else {
            return std::fs::canonicalize(dir).ok();
        };
        Some(std::fs::canonicalize(parent).ok()?.join(name))
    }

    /// A lock file nobody can delete while it is open, so its folder stays non-empty.
    fn lock_file_options() -> std::fs::OpenOptions {
        use std::os::windows::fs::OpenOptionsExt;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).share_mode(0x1 | 0x2);
        options
    }

    fn open_lock_file(&self, name: &str) -> Option<std::fs::File> {
        Self::lock_file_options()
            .read(true)
            .create(true)
            .truncate(false)
            .open(self.path.join(name))
            .ok()
    }

    fn append(&self, name: &str) -> std::io::Result<std::fs::File> {
        open_append(&self.path.join(name))
    }

    fn is_link(&self, name: &str) -> bool {
        std::fs::symlink_metadata(self.path.join(name)).is_ok_and(|file| file.is_symlink())
    }

    fn create_file(&self, name: &str) -> Option<std::fs::File> {
        Self::lock_file_options()
            .create_new(true)
            .open(self.path.join(name))
            .ok()
    }

    fn open_existing(&self, name: &str) -> Option<std::fs::File> {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(self.path.join(name))
            .ok()
    }

    /// `None` if any entry cannot be read.
    fn names(&self) -> Option<Vec<std::ffi::OsString>> {
        std::fs::read_dir(&self.path)
            .ok()?
            .map(|entry| Some(entry.ok()?.file_name()))
            .collect()
    }

    fn is_file(&self, name: &str) -> bool {
        std::fs::symlink_metadata(self.path.join(name)).is_ok_and(|file| file.is_file())
    }

    fn remove(&self, name: &str) {
        let _ = std::fs::remove_file(self.path.join(name));
    }

    /// Whether `dir` still leads to this directory, and it is still a plain one.
    fn is_still_at(&self, dir: &std::path::Path) -> bool {
        self.handle.metadata().is_ok_and(|held| held.is_dir())
            && Self::resolve(dir).is_some_and(|path| path == self.path)
    }

    fn resolved(&self) -> Option<std::path::PathBuf> {
        Some(self.path.clone())
    }
}

/// Appends to `path` itself, failing where it is a link.
#[cfg(unix)]
fn open_append(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32)
        .open(path)
}

/// Appends to `path` itself, failing where it is a link.
#[cfg(windows)]
fn open_append(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .custom_flags(OPEN_REPARSE_POINT)
        .open(path)?;
    // That flag opens a link itself instead of failing.
    if file.metadata()?.file_type().is_symlink() {
        return Err(std::io::Error::other("the log name is a link"));
    }
    Ok(file)
}

/// Files some process has open. Builds released before registration existed are seen only this
/// way, and only where `/proc` lists them, which is Linux.
fn files_held_open() -> std::collections::HashSet<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|process| std::fs::read_dir(process.path().join("fd")).ok())
            .flatten()
            .flatten()
            .filter_map(|descriptor| std::fs::read_link(descriptor.path()).ok())
            .collect()
    }
    #[cfg(not(target_os = "linux"))]
    {
        Default::default()
    }
}

/// What a log writer may do in its folder.
#[derive(Clone, Copy)]
enum Retention {
    /// The default daily folder: register and prune.
    Prune,
    /// `--log-file` pointing into the default daily folder: never delete, but be seen by those that do.
    Register,
    /// A folder of the user's own: delete nothing and add nothing.
    Leave,
}

/// The folder logs go to and what may be done there. A `--log-file` folder is the user's own:
/// nothing is ever deleted for such a launch, and it registers only when that folder really is
/// the default daily one, so that a writer which does delete can see it.
fn log_destination(
    log_file: Option<&str>,
    default_dir: std::path::PathBuf,
) -> (std::path::PathBuf, Retention) {
    let daily_dir = default_dir.join(LOG_DAILY_DIR);
    let Some(path) = log_file else {
        return (daily_dir, Retention::Prune);
    };
    let dir = match std::path::Path::new(path).parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => std::path::PathBuf::from("."),
    };
    // Neither folder may exist yet; two failures to resolve are not a match.
    let _ = std::fs::create_dir_all(&dir);
    let shared = matches!(
        (std::fs::canonicalize(&dir), std::fs::canonicalize(&daily_dir)),
        (Ok(chosen), Ok(default)) if chosen == default
    );
    if shared {
        // By its own name, which the checks around the locks can verify; `.` could not.
        (daily_dir, Retention::Register)
    } else {
        (dir, Retention::Leave)
    }
}

/// Where log lines go.
enum LogWriter {
    /// The default daily folder, whose files Fluux opens itself.
    Daily(DailyLog),
    /// A folder of the user's own.
    Chosen(tracing_appender::rolling::RollingFileAppender),
}

/// The day's log in the default daily folder (`fluux.YYYY-MM-DD.log`, or the spare name). Fluux opens it itself,
/// inside the folder it has just registered in, because a file opened by path after registering
/// can land in a folder that took the name meanwhile, where another writer could remove it.
struct DailyLog {
    dir: std::path::PathBuf,
    // Declared before the registration, so that it also closes first.
    file: std::fs::File,
    /// Held for as long as `file` is open. `None` where the folder is a link or cannot take locks.
    registration: Option<Registration>,
    day: u64,
    /// Whether this writer may delete.
    prunes: bool,
    /// Whether the day's first line has still to prune.
    unpruned: bool,
}

/// A name for the day's log that pruning never matches.
fn spare_log_name(day: u64) -> String {
    daily_log_name(day).replace(".log", ".kept.log")
}

/// The day's file in the registered folder. A writer with no registration, or whose day's name is
/// a link, takes the spare name instead: no other writer could see that it holds the file, and
/// through a link its lines would go to a file that can be removed.
fn open_daily_file(
    dir: &std::path::Path,
    registration: Option<&Registration>,
    day: u64,
) -> std::io::Result<std::fs::File> {
    let Some(registration) = registration else {
        std::fs::create_dir_all(dir)?;
        return open_append(&dir.join(spare_log_name(day)));
    };
    let name = daily_log_name(day);
    let opened = registration.folder.append(&name);
    if opened.is_ok() || !registration.folder.is_link(&name) {
        return opened;
    }
    registration.folder.append(&spare_log_name(day))
}

#[cfg(test)]
thread_local! {
    /// Run once between a writer's registration and the opening of its file.
    static BEFORE_DAILY_OPEN: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

impl DailyLog {
    fn open(dir: &std::path::Path, prunes: bool, day: u64) -> std::io::Result<Self> {
        let registration = Registration::new(dir);
        #[cfg(test)]
        if let Some(interfere) = BEFORE_DAILY_OPEN.take() {
            interfere();
        }
        let file = open_daily_file(dir, registration.as_ref(), day)?;
        Ok(Self {
            dir: dir.to_path_buf(),
            file,
            registration,
            day,
            prunes,
            unpruned: true,
        })
    }

    /// Move to `day`'s file. A failure leaves the earlier file open and registered.
    fn roll(&mut self, day: u64) -> std::io::Result<()> {
        let next = Self::open(&self.dir, self.prunes, day)?;
        // The earlier file closes and its registration ends here, before pruning looks for others.
        *self = next;
        Ok(())
    }

    /// Write to `today`'s file, and prune around it after the first line it takes. Nothing is
    /// removed while lines still go to an earlier day's file.
    fn write_on(&mut self, today: u64, buf: &[u8]) -> std::io::Result<usize> {
        if today != self.day {
            // Tried again at the next line; meanwhile this one goes to the earlier file.
            let _ = self.roll(today);
        }
        let written = std::io::Write::write(&mut self.file, buf)?;
        if today == self.day && std::mem::take(&mut self.unpruned) && self.prunes {
            if let Some(registration) = &self.registration {
                // Asked once a day, whether or not another writer made this one defer.
                registration.prune_if_alone(&daily_log_name(self.day));
            }
        }
        Ok(written)
    }
}

impl LogWriter {
    fn write_on(&mut self, today: u64, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Daily(daily) => daily.write_on(today, buf),
            Self::Chosen(appender) => std::io::Write::write(appender, buf),
        }
    }
}

impl std::io::Write for LogWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.write_on(utc_day(), buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Daily(daily) => daily.file.flush(),
            Self::Chosen(appender) => appender.flush(),
        }
    }
}

/// The daily-rotating writer. With [`Retention::Prune`], it keeps only [`LOG_FILES_KEPT`] daily
/// logs, today's included, from its first line on.
fn build_log_writer(
    log_dir: &std::path::Path,
    retention: Retention,
) -> std::io::Result<LogWriter> {
    let prunes = match retention {
        Retention::Prune => true,
        Retention::Register => false,
        Retention::Leave => {
            return tracing_appender::rolling::Builder::new()
                .rotation(tracing_appender::rolling::Rotation::DAILY)
                .filename_prefix("fluux")
                .filename_suffix("log")
                .build(log_dir)
                .map(LogWriter::Chosen)
                .map_err(std::io::Error::other);
        }
    };
    DailyLog::open(log_dir, prunes, utc_day()).map(LogWriter::Daily)
}

/// [`build_log_writer`], or `None` where no file there is safe to write: Fluux starts all the same.
fn open_log_writer(log_dir: &std::path::Path, retention: Retention) -> Option<LogWriter> {
    build_log_writer(log_dir, retention)
        .map_err(|error| {
            eprintln!(
                "File logging is off: no log file could be opened in {}: {error}",
                log_dir.display()
            )
        })
        .ok()
}

fn default_log_directory(identifier: &str) -> std::path::PathBuf {
    let identity = default_log_identity(identifier);
    let base = dirs::data_local_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    let dir = base.join(identity).join("logs");
    #[cfg(target_os = "macos")]
    let dir = dirs::home_dir()
        .map(|home| home.join("Library").join("Logs").join(identity))
        .unwrap_or(dir);
    dir
}

/// The default log folder, while logs go to its `daily` folder: releases without
/// that folder wrote there.
fn earlier_log_directory(
    log_dir: &std::path::Path,
    default_dir: std::path::PathBuf,
) -> Option<std::path::PathBuf> {
    (log_dir == default_dir.join(LOG_DAILY_DIR)).then_some(default_dir)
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

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn begin_graceful_shutdown(
    app: &tauri::AppHandle,
    keepalive_running: &Arc<AtomicBool>,
    graceful_shutdown_started: &Arc<AtomicBool>,
) {
    keepalive_running.store(false, Ordering::Relaxed);
    graceful_shutdown_started.store(true, Ordering::Relaxed);
    let _ = app.emit("graceful-shutdown", ());
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(2));
        handle.exit(0);
    });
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
fn print_startup_diagnostics() {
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
        let compositing_disabled = std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE")
            .map(|v| v == "1")
            .unwrap_or(false);

        eprintln!("WebKitGTK GPU settings:");
        eprintln!("  WEBKIT_DISABLE_DMABUF_RENDERER: always enabled (Wayland crash workaround)");
        eprintln!(
            "  WEBKIT_DISABLE_COMPOSITING_MODE: {}",
            if compositing_disabled {
                "enabled (FLUUX_DISABLE_GPU set)"
            } else {
                "disabled (set FLUUX_DISABLE_GPU to enable)"
            }
        );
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

fn with_updates<R: tauri::Runtime>(app: tauri::Builder<R>) -> tauri::Builder<R> {
    app.plugin(tauri_plugin_updater::Builder::new().build())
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
    // The silent cleanup helper must exit before directory migration, tracing,
    // single-instance handling, plugins or a webview can open personal state.
    #[cfg(target_os = "macos")]
    macos_secrets::run_cleanup_worker();
    tls::init_crypto_provider();

    // Keep the loopback hop to the local XMPP bridge off any system-wide proxy.
    // On Linux this also runs from a pre-main ctor (before WebKitGTK init); on
    // macOS/Windows this is the earliest hook before the webview is created.
    ensure_loopback_no_proxy();

    let context = tauri::generate_context!();
    let identifier = context.config().identifier.clone();
    #[cfg(all(target_os = "macos", feature = "startup-recovery-lab"))]
    startup_recovery::lab::assert_identity(&identifier);
    // Must run before anything opens the app's directories: the log file
    // below, the plugins, and the webview's storage.
    #[cfg(feature = "windows-gui-test")]
    windows_gui_test::initialize(&identifier);
    #[cfg(feature = "windows-gui-test")]
    let identity_migration: Option<identity_migration::DirsReport> = None;
    #[cfg(not(feature = "windows-gui-test"))]
    let identity_migration = identity_migration::migrate_platform_dirs(&identifier);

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
        eprintln!(
            "  FLUUX_DISABLE_GPU     Disable compositing mode (Linux, for NVIDIA EGL issues)"
        );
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
                    .with_writer(non_blocking)
                    .with_ansi(false)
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
        print_startup_diagnostics();
    }

    // Shared flag to signal the keepalive thread to stop on app exit
    let keepalive_running = Arc::new(AtomicBool::new(true));
    let keepalive_flag_for_setup = keepalive_running.clone();
    let keepalive_flag_for_run = keepalive_running.clone();
    // Tracks whether graceful shutdown has already started so we only prevent
    // the first exit request. The second request (from frontend or fallback
    // timer) is allowed to complete and terminate the app.
    let graceful_shutdown_started = Arc::new(AtomicBool::new(false));
    let graceful_shutdown_flag_for_run = graceful_shutdown_started.clone();
    // Tray "Quit" (and the Linux no-tray X-close) start the graceful shutdown
    // themselves, so they must claim the flag too. Otherwise the frontend's
    // follow-up `exit_app` looks like a *first* exit request to the run handler
    // below, which prevents it — leaving the 2s fallback timer as the only way
    // out, i.e. every tray quit force-killed instead of exiting cleanly.
    // Underscore-prefixed: only the linux/windows cfg blocks below consume it.
    let _graceful_shutdown_flag_for_setup = graceful_shutdown_started.clone();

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
        }))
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
    let app = app
        .manage(window_behavior::WindowBehavior::default())
        .manage(LogDirectory(log_dir.clone()))
        // On macOS, decorum's on_window_ready hook repositions the traffic
        // lights at a fixed inset (dot centre ~20px from top) and keeps them
        // there across resize. The AppBar height is matched to that. We do NOT
        // call decorum's per-window APIs — see the note in the macOS setup
        // block. Cross-platform-safe to register everywhere.
        .plugin(tauri_plugin_decorum::init())
        .invoke_handler(tauri::generate_handler![
            get_idle_time,
            save_credentials,
            get_credentials,
            delete_credentials,
            exit_app,
            link_preview::fetch_url_metadata,
            upload::upload_file,
            download::download_file,
            xmpp_proxy::commands::start_xmpp_proxy,
            xmpp_proxy::commands::get_xmpp_tls_status,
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
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            set_keep_in_tray,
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
            #[cfg(target_os = "macos")]
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                startup_recovery::macos::page_started(webview.label());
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
                prewarm_state.prewarm_if_persisted(jid, user_id);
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

                // App menu (standard macOS app menu)
                let app_menu = SubmenuBuilder::new(app, "Fluux Messenger")
                    .item(&PredefinedMenuItem::about(app, Some("About Fluux Messenger"), None)?)
                    .separator()
                    .item(&PredefinedMenuItem::services(app, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::hide(app, Some("Hide Fluux Messenger"))?)
                    .item(&PredefinedMenuItem::hide_others(app, None)?)
                    .item(&PredefinedMenuItem::show_all(app, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::quit(app, Some("Quit Fluux Messenger"))?)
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

                // Window menu
                let window_menu = SubmenuBuilder::new(app, "Window")
                    .item(&PredefinedMenuItem::minimize(app, None)?)
                    .item(&PredefinedMenuItem::maximize(app, Some("Zoom"))?)
                    .separator()
                    .item(&PredefinedMenuItem::close_window(app, None)?)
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
                app.on_menu_event(move |app_handle, event| {
                    match event.id().as_ref() {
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

                let window = main_window.clone();
                let app_handle = app.handle().clone();
                main_window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        // Save window state before hiding (since we're preventing actual close)
                        let _ = app_handle.save_window_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN);
                        let _ = window.hide();
                    }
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
                        let graceful_shutdown_flag = _graceful_shutdown_flag_for_setup.clone();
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
                                    &graceful_shutdown_flag,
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
                let graceful_shutdown_flag_for_close = _graceful_shutdown_flag_for_setup.clone();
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
                        if !linux_tray::should_hide_to_tray(
                            keep_in_tray,
                            tray_built,
                            host_registered,
                        ) {
                            tracing::info!(
                                keep_in_tray,
                                tray_built,
                                host_registered,
                                "Linux: tray disabled or unavailable — X-close quitting"
                            );
                            begin_graceful_shutdown(
                                &app_handle_for_close,
                                &keepalive_flag_for_close,
                                &graceful_shutdown_flag_for_close,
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
                        let graceful_shutdown_flag = _graceful_shutdown_flag_for_setup.clone();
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
                                    &graceful_shutdown_flag,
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
                        let _ = window.request_user_attention(None);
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

    app.run(move |_app_handle, _event| {
        // Handle clicking dock icon to show window again (macOS only)
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = &_event {
            if let Some(window) = _app_handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        // Handle app termination: request graceful shutdown (all platforms)
        if let RunEvent::ExitRequested { api, .. } = &_event {
            // First exit request: trigger graceful shutdown and delay exit.
            // Subsequent request: allow exit to proceed.
            if graceful_shutdown_flag_for_run.swap(true, Ordering::Relaxed) {
                return;
            }

            // Stop the keepalive thread to prevent 100% CPU on exit
            keepalive_flag_for_run.store(false, Ordering::Relaxed);
            // Save window state including position (macOS and Windows only)
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            {
                let _ = _app_handle.save_window_state(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                );
            }
            // Emit event to frontend for graceful disconnect
            let _ = _app_handle.emit("graceful-shutdown", ());
            // Prevent immediate exit - frontend will call exit_app after disconnect
            api.prevent_exit();
            // Set a fallback timer to force exit after 2 seconds
            let handle = _app_handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(2));
                handle.exit(0);
            });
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

    /// A folder holding twenty January daily logs and files a user might keep beside them.
    fn log_folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fluux-log-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        fill_log_folder(&dir);
        dir
    }

    fn fill_log_folder(dir: &std::path::Path) {
        std::fs::create_dir_all(dir).unwrap();
        // Newest first, so creation order disagrees with the dates in the names.
        for day in (1..=20).rev() {
            std::fs::write(dir.join(format!("fluux.2026-01-{day:02}.log")), "old").unwrap();
        }
        for kept in ["fluux.support.log", "fluux.2025-12-01.copy.log", "notes.txt"] {
            std::fs::write(dir.join(kept), "keep").unwrap();
        }
        std::fs::create_dir(dir.join("fluux.2025-01-01.log")).unwrap();
    }

    fn dated_logs(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_type().unwrap().is_file())
            .map(|entry| entry.file_name().into_string().unwrap())
            .filter(|name| is_daily_log_name(name))
            .collect();
        names.sort();
        names
    }

    #[test]
    fn only_real_calendar_dates_name_a_daily_log() {
        assert!(is_daily_log_name("fluux.2024-02-29.log"));
        assert!(is_daily_log_name("fluux.2000-02-29.log"));
        for name in [
            "fluux.2025-02-29.log",
            "fluux.1900-02-29.log",
            "fluux.2025-02-31.log",
            "fluux.2025-04-31.log",
            "fluux.2025-13-01.log",
            "fluux.2025-00-10.log",
            "fluux.2025-01-00.log",
        ] {
            assert!(!is_daily_log_name(name), "{name}");
        }
    }

    #[test]
    fn a_day_number_names_the_log_of_that_date() {
        assert_eq!(daily_log_name(0), "fluux.1970-01-01.log");
        assert_eq!(daily_log_name(19_782), "fluux.2024-02-29.log");
        assert_eq!(daily_log_name(20_453), "fluux.2025-12-31.log");
        assert_eq!(daily_log_name(20_454), "fluux.2026-01-01.log");
    }

    #[test]
    fn logs_dated_after_today_are_neither_removed_nor_counted() {
        use std::io::Write;
        let dir = log_folder("future");
        for day in 1..=20 {
            std::fs::write(dir.join(format!("fluux.2999-01-{day:02}.log")), "ahead").unwrap();
        }
        let today = daily_log_name(utc_day());

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();

        let kept = dated_logs(&dir);
        assert!(kept.contains(&today), "{today} is being written: {kept:?}");
        // Today and the 13 latest before it, plus the 20 dated ahead.
        assert_eq!(kept.len(), 34, "kept: {kept:?}");
        assert_eq!(kept[0], "fluux.2026-01-08.log");
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: the retention filter never removes the file being written, so nothing is removed
    // while a new day's file cannot be opened and lines still go to the earlier one.
    #[test]
    fn nothing_is_removed_while_writes_still_land_in_the_earlier_file() {
        for started in [false, true] {
            let dir = log_folder("midnight");
            let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
            let earlier = utc_day();
            if started {
                writer.write_on(earlier, b"started\n").unwrap();
            }
            std::fs::create_dir(dir.join(daily_log_name(earlier + 1))).unwrap();
            std::fs::write(dir.join("fluux.2026-01-21.log"), "old").unwrap();
            let all = dated_logs(&dir);

            writer.write_on(earlier + 1, b"just after midnight\n").unwrap();

            assert_eq!(dated_logs(&dir), all, "after a first line: {started}");
            let kept = std::fs::read_to_string(dir.join(daily_log_name(earlier))).unwrap();
            assert!(kept.ends_with("just after midnight\n"), "{kept:?}");
            drop(writer);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    // Intent: FLM-1041 part 2, "keep the last 14 daily fluux.*.log files", and the choice to do it
    // with a filter that never deletes saved copies.
    #[test]
    fn startup_keeps_today_and_the_thirteen_latest_dated_logs_on_every_restart() {
        let dir = log_folder("restart");

        let mut first = build_log_writer(&dir, Retention::Prune).unwrap();
        std::io::Write::write_all(&mut first, b"started\n").unwrap();
        let after_first = dated_logs(&dir);
        drop(first);
        let mut again = build_log_writer(&dir, Retention::Prune).unwrap();
        std::io::Write::write_all(&mut again, b"restarted\n").unwrap();

        assert_eq!(after_first.len(), 14, "kept: {after_first:?}");
        assert_eq!(after_first[0], "fluux.2026-01-08.log");
        assert_eq!(after_first[12], "fluux.2026-01-20.log");
        assert_eq!(dated_logs(&dir), after_first);
        for kept in ["fluux.support.log", "fluux.2025-12-01.copy.log", "notes.txt", "fluux.2025-01-01.log"] {
            assert!(dir.join(kept).exists(), "{kept} is not a daily log");
        }
        drop(again);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn is_registered(writer: &LogWriter) -> bool {
        matches!(writer, LogWriter::Daily(daily) if daily.registration.is_some())
    }

    // Intent: the retention filter never unlinks a log another process still holds open.
    #[test]
    fn a_deferred_writer_prunes_on_the_next_day_once_it_is_alone() {
        for contender in [Retention::Prune, Retention::Register] {
            let dir = log_folder("shared");
            let other = build_log_writer(&dir, contender).unwrap();
            let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
            let today = utc_day();

            writer.write_on(today, b"started\n").unwrap();
            assert_eq!(dated_logs(&dir).len(), 21);

            drop(other);
            writer.write_on(today, b"same day\n").unwrap();
            assert_eq!(dated_logs(&dir).len(), 21);
            writer.write_on(today + 1, b"next day\n").unwrap();
            let kept = dated_logs(&dir);
            assert_eq!(kept.len(), 14, "kept: {kept:?}");
            assert_eq!(kept[13], daily_log_name(today + 1));
            drop(writer);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_log_file_launch_into_the_default_folder_is_seen_and_never_prunes() {
        use std::io::Write;
        let dir = log_folder("chosen-default");
        let daily = dir.join("daily");
        fill_log_folder(&daily);
        let alias = dir.join("alias");
        std::os::unix::fs::symlink(&daily, &alias).unwrap();
        let spelled = alias.join("fluux.log");

        let (chosen, retention) = log_destination(spelled.to_str(), dir.clone());
        let mut writer = build_log_writer(&chosen, retention).unwrap();
        writer.write_all(b"alone\n").unwrap();

        assert!(matches!(retention, Retention::Register));
        assert_eq!(chosen, daily);
        assert!(is_registered(&writer));
        assert_eq!(dated_logs(&daily).len(), 21);
        // The folder holding the daily one is, for such a launch, a folder like any other.
        let outside = dir.join("fluux.log");
        let (_, retention) = log_destination(outside.to_str(), dir.clone());
        assert!(matches!(retention, Retention::Leave));
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn default_logs_are_pruned_in_their_subfolder_and_earlier_logs_stay() {
        use std::io::Write;
        let dir = log_folder("isolated");
        fill_log_folder(&dir.join("daily"));

        let (destination, retention) = log_destination(None, dir.clone());
        let mut writer = build_log_writer(&destination, retention).unwrap();
        writer.write_all(b"started\n").unwrap();

        assert_eq!(destination, dir.join("daily"));
        assert_eq!(dated_logs(&destination).len(), 14);
        assert_eq!(dated_logs(&dir).len(), 20);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: logs outside the daily folder are never removed, even if its name leads to them.
    #[cfg(unix)]
    #[test]
    fn a_linked_daily_folder_is_logged_to_and_never_pruned() {
        use std::io::Write;
        use std::os::unix::fs::symlink;
        let dir = log_folder("linked");
        symlink(&dir, dir.join("daily")).unwrap();

        let (destination, retention) = log_destination(None, dir.clone());
        let mut writer = build_log_writer(&destination, retention).unwrap();
        writer.write_all(b"started\n").unwrap();

        assert_eq!(dated_logs(&dir).len(), 20);
        assert!(dir.join(spare_log_name(utc_day())).exists());
        assert!(!dir.join(LOG_PRUNE_LOCK).exists());
        // An explicit launch there must not fall back to a writer that takes a daily log's name.
        let chosen = dir.join("daily").join("fluux.log");
        let (chosen, retention) = log_destination(chosen.to_str(), dir.clone());
        assert!(matches!(retention, Retention::Register));
        let explicit = build_log_writer(&chosen, retention).unwrap();
        assert!(!is_registered(&explicit));
        assert_eq!(dated_logs(&dir).len(), 20);
        drop((writer, explicit));
        std::fs::remove_dir_all(&dir).unwrap();

        // Replaced by a link while Fluux runs, seen at the next day.
        let dir = log_folder("relinked");
        let daily = dir.join("daily");
        let mut writer = build_log_writer(&daily, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();
        std::fs::remove_dir_all(&daily).unwrap();
        symlink(&dir, &daily).unwrap();
        let left_over = dir.join(format!("{LOG_WRITER_PREFIX}{}.lock", uuid::Uuid::new_v4()));
        std::fs::write(&left_over, "").unwrap();
        let tomorrow = utc_day() + 1;
        writer.write_on(tomorrow, b"next day\n").unwrap();

        assert_eq!(dated_logs(&dir).len(), 20);
        assert!(dir.join(spare_log_name(tomorrow)).exists());
        assert!(!dir.join(LOG_PRUNE_LOCK).exists());
        assert!(left_over.exists());
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Returns once a thread is queued for the lock on `path`, as the kernel lists it.
    #[cfg(target_os = "linux")]
    fn wait_for_a_blocked_lock(path: &std::path::Path) {
        use std::os::unix::fs::MetadataExt;
        let inode = format!(":{}", std::fs::metadata(path).unwrap().ino());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !std::fs::read_to_string("/proc/locks").unwrap().lines().any(|line| {
            line.contains("->") && line.split_whitespace().any(|field| field.ends_with(&inode))
        }) {
            assert!(std::time::Instant::now() < deadline, "no writer waited for the gate");
            std::thread::yield_now();
        }
    }

    /// A daily folder and its gate, opened but not locked.
    #[cfg(target_os = "linux")]
    fn daily_folder_with_gate(name: &str) -> (std::path::PathBuf, std::fs::File) {
        let dir = log_folder(name);
        fill_log_folder(&dir.join("daily"));
        let gate = OwnFolder::open(&dir.join("daily"))
            .unwrap()
            .open_lock_file(LOG_PRUNE_LOCK)
            .unwrap();
        (dir, gate)
    }

    /// Runs `queued` against the locked gate, calls `meanwhile` once it waits there, then lets it
    /// go. The scope's closure owns the gate, so a panic in it releases the lock before the scope
    /// joins the waiting thread.
    #[cfg(target_os = "linux")]
    fn behind_the_gate<T: Send>(
        gate: std::fs::File,
        gate_path: &std::path::Path,
        queued: impl FnOnce() -> T + Send,
        meanwhile: impl FnOnce(),
    ) -> T {
        gate.lock().unwrap();
        std::thread::scope(move |threads| {
            let gate = gate;
            let waiting = threads.spawn(queued);
            wait_for_a_blocked_lock(gate_path);
            meanwhile();
            drop(gate);
            waiting.join().unwrap()
        })
    }

    #[cfg(target_os = "linux")]
    fn replace_daily_with_a_link(dir: &std::path::Path) {
        std::fs::rename(dir.join("daily"), dir.join("moved")).unwrap();
        std::os::unix::fs::symlink(dir, dir.join("daily")).unwrap();
    }

    // Intent: logs outside the daily folder stay, even if it is replaced while Fluux waits.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_daily_folder_linked_during_the_wait_to_prune_is_left_alone() {
        use std::io::Write;
        let (dir, gate) = daily_folder_with_gate("swapped-prune");
        let mut writer = build_log_writer(&dir.join("daily"), Retention::Prune).unwrap();
        let marker = format!("{LOG_WRITER_PREFIX}{}.lock", uuid::Uuid::new_v4());
        std::fs::write(dir.join(&marker), "").unwrap();
        std::fs::write(dir.join("daily").join(&marker), "").unwrap();

        behind_the_gate(
            gate,
            &dir.join("daily").join(LOG_PRUNE_LOCK),
            || writer.write_all(b"started\n").unwrap(),
            || replace_daily_with_a_link(&dir),
        );

        assert_eq!(dated_logs(&dir).len(), 20);
        assert!(dir.join(&marker).exists());
        // The folder that was checked, now under another name: twenty seeded and today's.
        assert_eq!(dated_logs(&dir.join("moved")).len(), 21);
        assert!(dir.join("moved").join(&marker).exists());
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_daily_folder_linked_during_the_wait_to_register_gets_no_marker() {
        let (dir, gate) = daily_folder_with_gate("swapped-register");

        let writer = behind_the_gate(
            gate,
            &dir.join("daily").join(LOG_PRUNE_LOCK),
            || build_log_writer(&dir.join("daily"), Retention::Prune).unwrap(),
            || replace_daily_with_a_link(&dir),
        );

        assert!(!is_registered(&writer));
        let markers = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|entry| {
                is_writer_marker(&entry.as_ref().unwrap().file_name().to_string_lossy())
            })
            .count();
        assert_eq!(markers, 0);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_failure_while_the_gate_is_held_ends_the_test_instead_of_hanging_it() {
        let (dir, gate) = daily_folder_with_gate("failed-setup");

        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            behind_the_gate(
                gate,
                &dir.join("daily").join(LOG_PRUNE_LOCK),
                || build_log_writer(&dir.join("daily"), Retention::Prune).unwrap(),
                || panic!("setup failed"),
            )
        }));

        let panic = outcome.err().expect("the callback fails");
        assert_eq!(panic.downcast_ref::<&str>(), Some(&"setup failed"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: logs outside the verified daily folder stay, whatever its name comes to lead to
    // after it was checked.
    #[cfg(unix)]
    #[test]
    fn removal_stays_in_the_verified_folder_after_its_name_is_replaced() {
        for replacement in ["link", "folder"] {
            let dir = log_folder(&format!("verified-{replacement}"));
            let daily = dir.join("daily");
            fill_log_folder(&daily);
            let verified = OwnFolder::open(&daily).unwrap();
            std::fs::rename(&daily, dir.join("moved")).unwrap();
            if replacement == "link" {
                std::os::unix::fs::symlink(&dir, &daily).unwrap();
            } else {
                fill_log_folder(&daily);
            }

            prune_daily_logs(&verified, "fluux.2026-02-01.log");

            assert_eq!(dated_logs(&dir.join("moved")).len(), 13, "{replacement}");
            assert_eq!(dated_logs(&dir).len(), 20, "{replacement}");
            assert_eq!(dated_logs(&daily).len(), 20, "{replacement}");
            drop(verified);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    // Intent: a daily log is opened in the folder its writer registered in, whatever has taken
    // that folder's name since.
    #[cfg(unix)]
    #[test]
    fn the_days_file_is_opened_in_the_folder_registered_in() {
        let dir = log_folder("bound-open");
        let daily = dir.join("daily");
        let registration = Registration::new(&daily).unwrap();
        std::fs::rename(&daily, dir.join("moved")).unwrap();
        std::fs::create_dir(&daily).unwrap();
        // 2025-06-01.
        let day = 20_240;

        open_daily_file(&daily, Some(&registration), day).unwrap();

        assert!(dir.join("moved").join(daily_log_name(day)).exists());
        assert!(!daily.join(daily_log_name(day)).exists());
        drop(registration);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: the retention filter never unlinks a log another process is writing, at startup
    // or after the daily folder is replaced and a new day begins.
    #[cfg(unix)]
    #[test]
    fn a_writer_is_registered_beside_every_file_it_opens() {
        use std::io::Write;
        for retention in [Retention::Prune, Retention::Register] {
            for rolls_over in [false, true] {
                let dir = log_folder("opens");
                let daily = dir.join("daily");
                let mut first = build_log_writer(&daily, retention).unwrap();
                if rolls_over {
                    std::fs::rename(&daily, dir.join("moved")).unwrap();
                    first.write_on(utc_day() + 1, b"next day\n").unwrap();
                }
                fill_log_folder(&daily);

                let mut second = build_log_writer(&daily, Retention::Prune).unwrap();
                second.write_all(b"started\n").unwrap();

                // The twenty seeded logs stay beside today's, and beside the next day's file where
                // the first writer moved to it: it is still there to be seen.
                let kept = dated_logs(&daily);
                let expected = if rolls_over { 22 } else { 21 };
                assert_eq!(kept.len(), expected, "rolls over: {rolls_over}, {kept:?}");
                drop((first, second));
                std::fs::remove_dir_all(&dir).unwrap();
            }
        }
    }

    // Intent: a daily log opens in the folder its writer registered in and stays protected there,
    // at startup and at rollover, whatever takes the folder's name between the two steps.
    #[cfg(unix)]
    #[test]
    fn a_folder_replaced_between_registration_and_open_still_receives_the_protected_log() {
        for retention in [Retention::Prune, Retention::Register] {
            for rolls_over in [false, true] {
                let dir = log_folder("between");
                let daily = dir.join("daily");
                let moved = dir.join("moved");
                let day = utc_day() + u64::from(rolls_over);
                fill_log_folder(&daily);
                // Enough later logs for the first writer's file to be due for removal.
                for later in 1..=13 {
                    std::fs::write(daily.join(daily_log_name(day + later)), "later").unwrap();
                }
                let replace = {
                    let (daily, moved) = (daily.clone(), moved.clone());
                    move || {
                        BEFORE_DAILY_OPEN.set(Some(Box::new(move || {
                            std::fs::rename(&daily, &moved).unwrap();
                            std::fs::create_dir(&daily).unwrap();
                        })))
                    }
                };
                let first = if rolls_over {
                    // Registration only, so that its startup removes nothing.
                    let mut first = build_log_writer(&daily, Retention::Register).unwrap();
                    if let LogWriter::Daily(log) = &mut first {
                        log.prunes = matches!(retention, Retention::Prune);
                        log.unpruned = false;
                    }
                    replace();
                    first.write_on(day, b"next day\n").unwrap();
                    first
                } else {
                    replace();
                    build_log_writer(&daily, retention).unwrap()
                };
                assert!(moved.join(daily_log_name(day)).exists());
                assert!(!daily.join(daily_log_name(day)).exists());
                let before = dated_logs(&moved);

                let mut second = build_log_writer(&moved, Retention::Prune).unwrap();
                second.write_on(utc_day(), b"started\n").unwrap();
                second.write_on(day + 30, b"much later\n").unwrap();

                let after = dated_logs(&moved);
                assert!(before.iter().all(|log| after.contains(log)), "{after:?}");
                drop((first, second));
                std::fs::remove_dir_all(&dir).unwrap();
            }
        }
    }

    // Intent: safe retention never keeps the app from starting, also where no log name is safe.
    #[test]
    fn a_log_that_cannot_be_opened_leaves_the_caller_running_without_one() {
        let dir = log_folder("blocked");
        std::fs::create_dir(dir.join(LOG_PRUNE_LOCK)).unwrap();
        std::fs::create_dir(dir.join(spare_log_name(utc_day()))).unwrap();

        assert!(open_log_writer(&dir, Retention::Prune).is_none());

        assert_eq!(dated_logs(&dir).len(), 20);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: safe retention never keeps the app from starting, also for a registered writer
    // whose day's name is a link and whose spare name cannot be opened.
    #[cfg(unix)]
    #[test]
    fn a_registered_writer_with_no_safe_name_leaves_the_caller_running_without_one() {
        let dir = log_folder("blocked-registered");
        let today = utc_day();
        let old = dir.join("fluux.2026-01-01.log");
        link_file(&old, &dir.join(daily_log_name(today)));
        std::fs::create_dir(dir.join(spare_log_name(today))).unwrap();

        assert!(open_log_writer(&dir, Retention::Register).is_none());

        assert_eq!(std::fs::read_to_string(&old).unwrap(), "old");
        // The writer did register, so both opens that failed were the registered ones.
        assert!(dir.join(LOG_PRUNE_LOCK).is_file());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(any(unix, windows))]
    fn link_file(target: &std::path::Path, link: &std::path::Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        // Needs an administrator or developer mode.
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(target, link).unwrap();
    }

    // Intent: the retention filter never removes the file receiving diagnostics, also where the
    // day's name is a link to an older log.
    #[cfg(any(unix, windows))]
    #[test]
    #[cfg_attr(windows, ignore = "needs permission to create file links: run with --ignored")]
    fn a_linked_day_name_is_not_written_through() {
        for retention in [Retention::Prune, Retention::Register] {
            for rolls_over in [false, true] {
                let dir = log_folder("linked-day");
                let day = utc_day() + u64::from(rolls_over);
                let old = dir.join("fluux.2026-01-01.log");
                let before = std::fs::read_to_string(&old).unwrap();
                link_file(&old, &dir.join(daily_log_name(day)));

                let mut writer = build_log_writer(&dir, retention).unwrap();
                if let LogWriter::Daily(log) = &mut writer {
                    // The older log has to be there to be compared.
                    log.prunes = false;
                }
                writer.write_on(day, b"line\n").unwrap();

                assert_eq!(std::fs::read_to_string(&old).unwrap(), before);
                let spare = std::fs::read_to_string(dir.join(spare_log_name(day))).unwrap();
                assert_eq!(spare, "line\n", "rolls over: {rolls_over}");
                drop(writer);
                std::fs::remove_dir_all(&dir).unwrap();
            }
        }
    }

    // Intent: the retention filter never removes the file receiving diagnostics, also for a
    // writer that could not register because its folder was replaced while it waited to.
    #[cfg(target_os = "linux")]
    #[test]
    fn an_unregistered_writers_log_is_out_of_reach_of_pruning() {
        let (dir, gate) = daily_folder_with_gate("unregistered");
        let daily = dir.join("daily");
        let mut writer = behind_the_gate(
            gate,
            &daily.join(LOG_PRUNE_LOCK),
            || build_log_writer(&daily, Retention::Register).unwrap(),
            || {
                std::fs::rename(&daily, dir.join("moved")).unwrap();
                std::fs::create_dir(&daily).unwrap();
            },
        );
        assert!(!is_registered(&writer));
        let today = utc_day();
        writer.write_on(today, b"line\n").unwrap();
        // Closed, so that only its name can protect it.
        drop(writer);
        for later in 1..=13 {
            std::fs::write(daily.join(daily_log_name(today + later)), "later").unwrap();
        }

        let mut other = build_log_writer(&daily, Retention::Prune).unwrap();
        other.write_on(today, b"started\n").unwrap();
        other.write_on(today + 30, b"much later\n").unwrap();

        let spare = std::fs::read_to_string(daily.join(spare_log_name(today))).unwrap();
        assert_eq!(spare, "line\n");
        drop(other);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: the retention filter never unlinks a log another process is writing, wherever its
    // folder has been moved.
    #[cfg(unix)]
    #[test]
    fn a_writer_stays_registered_where_its_file_is_still_open() {
        use std::io::Write;
        let dir = log_folder("still-open");
        let daily = dir.join("daily");
        let moved = dir.join("moved");
        fill_log_folder(&daily);
        let mut first = build_log_writer(&daily, Retention::Register).unwrap();
        first.write_all(b"before\n").unwrap();
        std::fs::rename(&daily, &moved).unwrap();
        std::fs::create_dir(&daily).unwrap();
        // The same day, so the open file, now in the moved folder, takes the line.
        first.write_all(b"after\n").unwrap();

        let mut second = build_log_writer(&moved, Retention::Prune).unwrap();
        second.write_all(b"started\n").unwrap();

        assert_eq!(dated_logs(&moved).len(), 21);
        drop((first, second));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: nothing is created through a daily folder that is already a link, and none is kept
    // that became one while it was being pinned.
    #[test]
    fn a_folder_is_pinned_only_while_it_is_a_plain_one() {
        for (checks, made, kept) in [
            ([false, false], 0, false),
            ([true, false], 1, false),
            ([true, true], 1, true),
        ] {
            let asked = std::cell::Cell::new(0);
            let mut pins = 0;
            let is_plain = || {
                asked.set(asked.get() + 1);
                checks[asked.get() - 1]
            };

            let pinned = pin_if_plain(is_plain, || {
                pins += 1;
                Some(())
            });

            assert_eq!((pins, pinned.is_some()), (made, kept), "{checks:?}");
        }
    }

    #[test]
    fn a_log_file_launch_elsewhere_leaves_its_folder_alone() {
        let missing = std::env::temp_dir().join(format!("fluux-log-none-{}", std::process::id()));
        let elsewhere = log_folder("elsewhere");
        let path = elsewhere.join("fluux.log");

        // The default folder does not resolve, and a bare name means the current directory.
        let (dir, retention) = log_destination(path.to_str(), missing.clone());
        assert_eq!(dir, elsewhere);
        assert!(matches!(retention, Retention::Leave));
        let (dir, retention) = log_destination(Some("fluux.log"), missing);
        assert_eq!(dir, std::path::Path::new("."));
        assert!(matches!(retention, Retention::Leave));
        std::fs::remove_dir_all(&elsewhere).unwrap();
    }

    #[test]
    fn only_a_marker_fluux_made_is_cleared_as_left_over() {
        use std::io::Write;
        let dir = log_folder("markers");
        let ended = ".fluux-writer-0e9a2c8e-3f43-4a53-9b39-6b6b3b0f6a11.lock";
        let others = [".writer-notes.lock", ".fluux-writer-notes.lock"];
        for name in others.iter().chain([&ended]) {
            std::fs::write(dir.join(name), "").unwrap();
        }

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();

        assert!(!dir.join(ended).exists());
        for name in others {
            assert!(dir.join(name).exists(), "{name} is not Fluux's");
        }
        assert_eq!(dated_logs(&dir).len(), 14);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_that_cannot_take_locks_is_logged_to_and_never_pruned() {
        use std::io::Write;
        let dir = log_folder("unlockable");
        std::fs::create_dir(dir.join(LOG_PRUNE_LOCK)).unwrap();

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"still logged\n").unwrap();

        assert_eq!(dated_logs(&dir).len(), 20);
        let today = std::fs::read_to_string(dir.join(spare_log_name(utc_day()))).unwrap();
        assert_eq!(today, "still logged\n");
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // A build from before registration holds its file with no lock.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_log_held_open_by_an_unregistered_writer_is_not_unlinked() {
        use std::io::Write;
        let dir = log_folder("held");
        let held = std::fs::OpenOptions::new()
            .append(true)
            .open(dir.join("fluux.2026-01-01.log"))
            .unwrap();

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();

        let kept = dated_logs(&dir);
        assert_eq!(kept.len(), 15, "kept: {kept:?}");
        assert_eq!(kept[0], "fluux.2026-01-01.log");
        drop(held);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_new_day_prunes_again_and_a_chosen_folder_is_never_pruned() {
        use std::io::Write;
        let dir = log_folder("rotation");

        let mut chosen = build_log_writer(&dir, Retention::Leave).unwrap();
        chosen.write_on(utc_day() + 1, b"line\n").unwrap();
        assert_eq!(dated_logs(&dir).len(), 21);

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();
        std::fs::write(dir.join("fluux.2026-01-21.log"), "old").unwrap();
        writer.write_all(b"same day\n").unwrap();
        assert_eq!(dated_logs(&dir).len(), 15);
        let today = utc_day();
        std::fs::write(dir.join("fluux.2026-01-22.log"), "old").unwrap();
        writer.write_on(today + 1, b"next day\n").unwrap();
        assert_eq!(dated_logs(&dir).len(), 14);
        drop((chosen, writer));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
