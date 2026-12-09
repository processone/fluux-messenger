//! Cross-platform policy for choosing between native window behavior and the
//! system tray. Kept pure so Windows decisions are tested by Linux CI too.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri_plugin_window_state::StateFlags;

/// What the window-state plugin saves on exit and restores when the window is
/// created.
///
/// Decorations stay out. The window's frame is decided by the build
/// (`tauri.windows.conf.json` removes it on Windows), and a state file written
/// by a build that still had one would otherwise put the native title bar back
/// on every launch.
pub fn persisted_window_state() -> StateFlags {
    StateFlags::all().difference(StateFlags::DECORATIONS)
}

/// Smallest and default window size in logical pixels; they match `minWidth`,
/// `minHeight`, `width` and `height` in `tauri.conf.json`.
pub const MIN_WINDOW_SIZE: (f64, f64) = (360.0, 600.0);
pub const DEFAULT_WINDOW_SIZE: (f64, f64) = (1000.0, 700.0);

/// A saved normal size below the window's own minimum can only come from a
/// window that was minimized or hidden when its state was saved (#1820).
/// Restoring it leaves a sliver the user cannot recover from. A maximized or
/// full-screen window fills its display, which can be smaller than the minimum
/// once scaled, so only a normal window is repaired.
pub fn saved_size_is_unusable(width: f64, height: f64, maximized: bool, fullscreen: bool) -> bool {
    !maximized && !fullscreen && (width < MIN_WINDOW_SIZE.0 || height < MIN_WINDOW_SIZE.1)
}

/// Reset a restored window size smaller than the window's minimum (#1820).
pub fn reset_unusable_window_size<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use tauri::LogicalSize;

    let Ok(scale) = window.scale_factor() else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    let size = size.to_logical::<f64>(scale);
    let maximized = window.is_maximized().unwrap_or(false);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    if saved_size_is_unusable(size.width, size.height, maximized, fullscreen) {
        let (width, height) = DEFAULT_WINDOW_SIZE;
        let _ = window.set_size(LogicalSize::new(width, height));
        let _ = window.center();
    }
}

/// Where the main window stood the last time it was neither maximized,
/// minimized nor full screen, in physical pixels like the window-state file.
///
/// On macOS the window-state plugin cannot keep this itself. AppKit reports
/// every frame of the zoom animation as a move only once the zoom has ended,
/// and the plugin shifts its saved earlier position on each move without
/// asking whether the window is maximized. It ends up holding the animation's
/// next-to-last frame, near the screen's top-left corner, and a relaunched
/// maximized window is placed there, so that is where it unmaximizes to.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
pub struct NormalPosition(Mutex<Option<(i32, i32)>>);

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl NormalPosition {
    /// Record the window's position if it stands in its normal frame.
    pub fn note<R: tauri::Runtime>(&self, window: &tauri::WebviewWindow<R>) {
        let in_normal_frame = matches!(window.is_maximized(), Ok(false))
            && matches!(window.is_minimized(), Ok(false))
            && matches!(window.is_fullscreen(), Ok(false));
        if !in_normal_frame {
            return;
        }
        if let Ok(position) = window.outer_position() {
            *self.0.lock().unwrap() = Some((position.x, position.y));
        }
    }

    pub fn get(&self) -> Option<(i32, i32)> {
        *self.0.lock().unwrap()
    }
}

/// Make the saved state of the window `label`, when it was saved maximized,
/// place that window at `position` before maximizing it on the next launch;
/// the plugin keeps that place in `prev_x` and `prev_y`. Returns whether the
/// state changed.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn with_normal_position(
    state: &mut serde_json::Value,
    label: &str,
    position: (i32, i32),
) -> bool {
    let Some(window) = state
        .get_mut(label)
        .and_then(serde_json::Value::as_object_mut)
    else {
        return false;
    };
    if window.get("maximized").and_then(serde_json::Value::as_bool) != Some(true) {
        return false;
    }
    let (x, y) = (
        serde_json::Value::from(position.0),
        serde_json::Value::from(position.1),
    );
    if window.get("prev_x") == Some(&x) && window.get("prev_y") == Some(&y) {
        return false;
    }
    window.insert("prev_x".into(), x);
    window.insert("prev_y".into(), y);
    true
}

/// Correct the earlier position in the window-state file the plugin has just
/// written (see [`NormalPosition`]). Call it after every save of the plugin,
/// including its own on exit.
#[cfg(target_os = "macos")]
pub fn keep_normal_position<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    use tauri_plugin_window_state::AppHandleExt;

    let Some(position) = app.state::<NormalPosition>().get() else {
        return;
    };
    let Ok(dir) = app.path().app_config_dir() else {
        return;
    };
    let path = dir.join(app.filename());
    let Some(mut state) = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
    else {
        return;
    };
    if !with_normal_position(&mut state, "main", position) {
        return;
    }
    let written = serde_json::to_vec_pretty(&state)
        .map_err(std::io::Error::from)
        .and_then(|bytes| std::fs::write(&path, bytes));
    if let Err(e) = written {
        tracing::warn!(error = %e, "could not keep the window's position before it was maximized");
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    HideToTray,
    Quit,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn close_action(keep_in_tray: bool, tray_available: bool) -> CloseAction {
    if keep_in_tray && tray_available {
        CloseAction::HideToTray
    } else {
        CloseAction::Quit
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn should_hide_on_minimize(
    keep_in_tray: bool,
    tray_available: bool,
    is_minimized: bool,
    already_hidden: bool,
) -> bool {
    keep_in_tray && tray_available && is_minimized && !already_hidden
}

pub struct WindowBehavior {
    keep_in_tray: AtomicBool,
}

impl WindowBehavior {
    #[cfg_attr(not(any(target_os = "linux", target_os = "windows")), allow(dead_code))]
    pub fn keep_in_tray(&self) -> bool {
        self.keep_in_tray.load(Ordering::Relaxed)
    }

    #[cfg_attr(not(any(target_os = "linux", target_os = "windows")), allow(dead_code))]
    pub fn set_keep_in_tray(&self, enabled: bool) {
        self.keep_in_tray.store(enabled, Ordering::Relaxed);
    }
}

impl Default for WindowBehavior {
    fn default() -> Self {
        Self {
            keep_in_tray: AtomicBool::new(true),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_window_state_never_restores_decorations() {
        let flags = persisted_window_state();
        assert!(!flags.contains(StateFlags::DECORATIONS));
        for flag in [
            StateFlags::SIZE,
            StateFlags::POSITION,
            StateFlags::MAXIMIZED,
            StateFlags::VISIBLE,
            StateFlags::FULLSCREEN,
        ] {
            assert!(flags.contains(flag), "{flag:?} must still be persisted");
        }
    }

    #[test]
    fn close_hides_only_with_enabled_available_tray() {
        assert_eq!(close_action(true, true), CloseAction::HideToTray);
        assert_eq!(close_action(false, true), CloseAction::Quit);
        assert_eq!(close_action(true, false), CloseAction::Quit);
        assert_eq!(close_action(false, false), CloseAction::Quit);
    }

    #[test]
    fn minimize_hides_only_in_enabled_available_tray_mode() {
        assert!(should_hide_on_minimize(true, true, true, false));
        assert!(!should_hide_on_minimize(false, true, true, false));
        assert!(!should_hide_on_minimize(true, false, true, false));
        assert!(!should_hide_on_minimize(true, true, false, false));
        assert!(!should_hide_on_minimize(true, true, true, true));
    }

    #[test]
    fn saved_normal_size_below_the_window_minimum_is_unusable() {
        // 144 x 19 is the sliver reported in #1820.
        assert!(saved_size_is_unusable(144.0, 19.0, false, false));
        assert!(saved_size_is_unusable(1000.0, 599.0, false, false));
        assert!(saved_size_is_unusable(359.0, 700.0, false, false));
        assert!(!saved_size_is_unusable(360.0, 600.0, false, false));
        assert!(!saved_size_is_unusable(
            DEFAULT_WINDOW_SIZE.0,
            DEFAULT_WINDOW_SIZE.1,
            false,
            false
        ));
    }

    #[test]
    fn maximized_window_on_a_small_scaled_display_is_kept() {
        // A 1280 x 720 panel at 200% scaling maximizes to 640 x 360 logical.
        assert!(!saved_size_is_unusable(640.0, 360.0, true, false));
        assert!(!saved_size_is_unusable(640.0, 360.0, false, true));
    }

    #[test]
    fn size_saved_by_the_reported_install_is_recovered() {
        // The window-state file from #1820: the plugin stored the minimized
        // sliver (physical pixels, 100% scaling).
        let state: serde_json::Value = serde_json::from_str(
            r#"{"main":{"width":144,"height":19,"x":-32000,"y":-32000,
                "prev_x":100,"prev_y":100,"maximized":false,"visible":true,
                "decorated":false,"fullscreen":false}}"#,
        )
        .unwrap();
        let main = &state["main"];
        let (w, h) = (main["width"].as_f64().unwrap(), main["height"].as_f64().unwrap());
        assert!(saved_size_is_unusable(w, h, false, false));
    }

    // Written on a Mac with one 1920 x 1080 display after a window placed at
    // (300, 200) was zoomed and the app quit: the plugin saved the zoom
    // animation's next-to-last frame as the earlier position.
    const SAVED_AFTER_ZOOM: &str = r#"{"main":{"width":1100,"height":750,"x":0,"y":30,
        "prev_x":2,"prev_y":31,"maximized":true,"visible":true,"decorated":true,
        "fullscreen":false}}"#;

    #[test]
    fn maximized_window_reopens_over_its_place_before_maximizing() {
        // Goal: a window maximized when the app quit goes back to its earlier
        // position when unmaximized after relaunch.
        let mut state: serde_json::Value = serde_json::from_str(SAVED_AFTER_ZOOM).unwrap();
        assert!(with_normal_position(&mut state, "main", (300, 200)));
        let expected: serde_json::Value = serde_json::from_str(
            r#"{"main":{"width":1100,"height":750,"x":0,"y":30,
                "prev_x":300,"prev_y":200,"maximized":true,"visible":true,
                "decorated":true,"fullscreen":false}}"#,
        )
        .unwrap();
        assert_eq!(state, expected);
    }

    #[test]
    fn window_saved_unmaximized_is_left_as_saved() {
        // A window that was not maximized reopens at x and y, which stay as saved.
        let saved = SAVED_AFTER_ZOOM.replace(r#""maximized":true"#, r#""maximized":false"#);
        let mut state: serde_json::Value = serde_json::from_str(&saved).unwrap();
        assert!(!with_normal_position(&mut state, "main", (300, 200)));
        assert_eq!(
            state,
            serde_json::from_str::<serde_json::Value>(&saved).unwrap()
        );
    }

    #[test]
    fn native_state_defaults_enabled_and_round_trips() {
        let state = WindowBehavior::default();
        assert!(state.keep_in_tray());
        state.set_keep_in_tray(false);
        assert!(!state.keep_in_tray());
    }
}
