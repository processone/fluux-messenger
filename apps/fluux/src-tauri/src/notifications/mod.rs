//! Native notification presentation + click routing.
//!
//! Local notifications only (the running app shows an OS notification for a
//! message it already received). Server-initiated push is out of scope — see
//! the design spec. Web Push lives entirely on the JS side behind `!isTauri`.

pub mod backend;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
#[cfg_attr(feature = "startup-recovery-lab", path = "startup_lab.rs")]
mod macos;
pub mod settings_pane;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "macos")]
use backend::AuthState;
use backend::{NativeNotification, NavTarget};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

/// App handle used by native activation callbacks.
static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// Latest click received before the React listener is ready. A user can only
/// act on one notification at a time, so the most recent click is authoritative.
static PENDING_TARGET: Mutex<Option<NavTarget>> = Mutex::new(None);

/// Explicit readiness avoids racing a cold-start activation against React
/// mounting: a webview window can exist before its event listener does.
static LISTENER_READY: AtomicBool = AtomicBool::new(false);

/// Wire up the active backend. Called from the Tauri `setup` hook.
pub fn setup(app: &AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
    #[cfg(target_os = "macos")]
    macos::setup(app);
    #[cfg(target_os = "linux")]
    linux::setup(app);
    #[cfg(target_os = "windows")]
    windows::setup(app);
}

/// Restore the application and route a native notification click. Platform
/// backends call this from OS callback threads.
pub(crate) fn activate_target(target: NavTarget) {
    let app = APP_HANDLE.get();

    if let Some(window) = app.and_then(|a| a.get_webview_window("main")) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        // Linux may visually raise a window without focusing its WebKitGTK
        // child. The frontend already listens for this event to focus the
        // webview; it is harmless elsewhere.
        let _ = window.emit("tray-restore-focus", ());
    }

    if LISTENER_READY.load(Ordering::SeqCst) {
        if let Some(app) = app {
            let _ = app.emit("notification-activated", target);
            return;
        }
    }

    *PENDING_TARGET.lock().unwrap_or_else(|e| e.into_inner()) = Some(target);
}

// Tauri commands take their arguments flat, one per JS payload field.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn post_notification(
    title: String,
    body: String,
    nav_type: String,
    nav_target: String,
    message_id: Option<String>,
    account_id: Option<String>,
    avatar_path: Option<String>,
    silent: bool,
) -> Result<(), String> {
    let notification = NativeNotification {
        title,
        body,
        target: NavTarget {
            nav_type,
            nav_target,
            message_id,
            account_id,
        },
        avatar_path,
        silent,
    };

    #[cfg(target_os = "macos")]
    return macos::post(notification);
    #[cfg(target_os = "linux")]
    return linux::post(notification);
    #[cfg(target_os = "windows")]
    return windows::post(notification);
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let _ = notification;
    #[allow(unreachable_code)]
    Err("native desktop notifications are unsupported on this platform".to_string())
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub fn post_windows_message_alert(
    window: tauri::WebviewWindow,
    notification: Option<NativeNotification>,
    tag: Option<String>,
) -> Result<bool, String> {
    // Decide both native effects here, not from an earlier foreground reply in the WebView.
    if crate::windows_foreground::get_windows_foreground(window.clone()).unwrap_or(false) {
        return Ok(true);
    }
    let _ = window.request_user_attention(Some(tauri::UserAttentionType::Critical));
    if let Some(notification) = notification {
        windows::post_message(notification, tag)?;
    }
    Ok(false)
}

// Async so Tauri runs them off the main thread: the macOS helpers block on an
// async OS callback, which would otherwise freeze the UI (sync commands run on
// the main thread).
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn notification_permission_state() -> AuthState {
    tauri::async_runtime::spawn_blocking(macos::authorization_state)
        .await
        .unwrap_or(AuthState::NotDetermined)
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn notification_settings_state() -> Result<backend::NotificationSettingsState, String> {
    tauri::async_runtime::spawn_blocking(macos::notification_settings_state)
        .await
        .map_err(|_| "Could not read notification settings".to_string())?
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn request_notification_permission() -> AuthState {
    tauri::async_runtime::spawn_blocking(macos::request_authorization)
        .await
        .unwrap_or(AuthState::NotDetermined)
}

#[tauri::command]
pub fn take_pending_notification_target() -> Option<NavTarget> {
    PENDING_TARGET
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
}

#[tauri::command]
pub fn set_notification_listener_ready(ready: bool) {
    LISTENER_READY.store(ready, Ordering::SeqCst);
}

#[tauri::command]
pub async fn dismiss_notifications(
    _app: AppHandle,
    nav_type: String,
    nav_target: String,
    account_id: Option<String>,
    tags: Option<Vec<String>>,
) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    let _ = tags;
    #[cfg(target_os = "macos")]
    return macos::dismiss(&nav_type, &nav_target, account_id.as_deref());
    #[cfg(target_os = "linux")]
    return tauri::async_runtime::spawn_blocking(move || {
        linux::dismiss(&nav_type, &nav_target, account_id.as_deref())
    })
    .await
    .map_err(|error| format!("Linux notification dismissal task failed: {error}"))?;
    #[cfg(target_os = "windows")]
    {
        let (send, receive) = tokio::sync::oneshot::channel();
        // Use the same WinRT-initialized UI thread as the synchronous post command.
        _app.run_on_main_thread(move || {
            let _ = send.send(windows::dismiss(
                &nav_type,
                &nav_target,
                account_id.as_deref(),
                tags,
            ));
        })
        .map_err(|_| "Could not schedule Windows toast dismissal".to_string())?;
        return receive
            .await
            .map_err(|_| "Windows toast dismissal did not finish".to_string())?;
    }
    #[allow(unreachable_code)]
    Ok(())
}

/// Two-phase communication delivery: preparation never schedules an alert.
#[tauri::command]
pub async fn prepare_communication_notification(
    payload: serde_json::Value,
) -> Result<Option<String>, String> {
    #[cfg(all(target_os = "macos", feature = "macos-communication"))]
    return tauri::async_runtime::spawn_blocking(move || macos::prepare_communication(payload))
        .await
        .map_err(|_| "notification preparation failed".to_string())?;
    #[cfg(not(all(target_os = "macos", feature = "macos-communication")))]
    {
        let _ = payload;
        Ok(None)
    }
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationNames {
    title: String,
    sender_name: String,
    room_name: Option<String>,
}

#[tauri::command]
pub async fn finish_communication_notification(
    token: String,
    commit: bool,
    names: Option<NotificationNames>,
) -> Result<(), String> {
    #[cfg(all(target_os = "macos", feature = "macos-communication"))]
    {
        let names = names
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| "invalid notification names")?;
        tauri::async_runtime::spawn_blocking(move || {
            macos::finish_communication(&token, commit, names)
        })
        .await
        .map_err(|_| "notification finalization failed".to_string())
    }
    #[cfg(not(all(target_os = "macos", feature = "macos-communication")))]
    {
        let _ = (token, commit, names);
        Ok(())
    }
}

#[tauri::command]
pub fn clear_communication_account(account_id: String) {
    #[cfg(all(target_os = "macos", feature = "macos-communication"))]
    macos::cancel_communication(serde_json::json!({ "accountId": account_id }));
    #[cfg(not(all(target_os = "macos", feature = "macos-communication")))]
    let _ = account_id;
}
