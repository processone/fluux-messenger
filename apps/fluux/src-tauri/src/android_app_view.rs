//! Which webview may reach Android-only native state.

use tauri::{Runtime, WebviewWindow};

/// The app's own main view, loaded from its bundled origin. A page the main
/// window navigated to elsewhere must not read native state.
pub(crate) fn is_app_view<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    window.label() == "main"
        && window.url().is_ok_and(|url| {
            matches!(url.scheme(), "tauri" | "http" | "https")
                && matches!(
                    url.host_str(),
                    Some("tauri.localhost" | "localhost" | "127.0.0.1")
                )
        })
}
