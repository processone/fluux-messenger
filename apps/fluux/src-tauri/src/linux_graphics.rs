//! WebKitGTK rendering switches for Linux.
//!
//! WebKitGTK reads its graphics variables once, while it initializes, so the
//! choice has to be made before `main` runs. The decision and its description
//! are pure and compiled in tests on every platform.
//!
//! By default `WEBKIT_DISABLE_DMABUF_RENDERER` is set to avoid a crash on some
//! Wayland systems: "Error 71 (Protocol error) dispatching to Wayland display."
//! See <https://github.com/tauri-apps/tauri/issues/10702>. It leaves WebKitGTK
//! no way to share rendered buffers, so accelerated compositing is off and
//! pages are painted on the CPU.

use std::ffi::OsStr;

pub const GPU: &str = "FLUUX_GPU";
/// The name before `FLUUX_GPU`, kept for existing launch scripts.
pub const LEGACY_DISABLE_GPU: &str = "FLUUX_DISABLE_GPU";
pub const DISABLE_DMABUF_RENDERER: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
pub const DISABLE_COMPOSITING_MODE: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rendering {
    /// No switch: painted on the CPU, for the Wayland crash above.
    Default,
    /// `FLUUX_GPU=1`: WebKitGTK decides, from its own variables and the driver.
    Accelerated,
    /// `FLUUX_GPU=0`: compositing is refused too. Since WebKitGTK 2.44 this paints
    /// like the default; older versions could still composite another way and fail
    /// with NVIDIA drivers (grey screen, `EGL_BAD_PARAMETER`).
    Disabled,
}

/// `FLUUX_GPU` is `1` or `0`; any other value keeps the default.
/// `FLUUX_DISABLE_GPU` counts whatever its value and wins.
pub fn rendering(gpu: Option<&OsStr>, legacy_disable_gpu: Option<&OsStr>) -> Rendering {
    if legacy_disable_gpu.is_some() || gpu.is_some_and(|value| value == "0") {
        Rendering::Disabled
    } else if gpu.is_some_and(|value| value == "1") {
        Rendering::Accelerated
    } else {
        Rendering::Default
    }
}

/// The variables to set to `1`. `Accelerated` sets none and removes none, so a
/// WebKitGTK variable the user exported still applies.
pub fn webkit_overrides(rendering: Rendering) -> &'static [&'static str] {
    match rendering {
        Rendering::Default => &[DISABLE_DMABUF_RENDERER],
        Rendering::Accelerated => &[],
        Rendering::Disabled => &[DISABLE_DMABUF_RENDERER, DISABLE_COMPOSITING_MODE],
    }
}

/// WebKitGTK reads any value other than `0` as a request to disable.
fn disables(value: Option<&OsStr>) -> bool {
    value.is_some_and(|value| value != "0")
}

/// The startup diagnostics lines, from the WebKitGTK variables in effect.
/// Acceleration is only ever "requested": WebKitGTK can still refuse it.
pub fn describe(
    rendering: Rendering,
    disable_dmabuf: Option<&OsStr>,
    disable_compositing: Option<&OsStr>,
) -> Vec<String> {
    let summary = match rendering {
        Rendering::Default => format!("off (default, set {GPU}=1 to try it)"),
        Rendering::Disabled => format!("off ({GPU}=0 or {LEGACY_DISABLE_GPU} set)"),
        Rendering::Accelerated if disables(disable_dmabuf) => {
            format!("off ({GPU}=1, but {DISABLE_DMABUF_RENDERER} is set)")
        }
        Rendering::Accelerated if disables(disable_compositing) => {
            format!("off ({GPU}=1, but {DISABLE_COMPOSITING_MODE} is set)")
        }
        Rendering::Accelerated => format!("requested ({GPU}=1)"),
    };
    let variable = |name: &str, value: Option<&OsStr>| match value {
        Some(value) => format!("{name}: {}", value.to_string_lossy()),
        None => format!("{name}: not set"),
    };
    vec![
        format!("Accelerated compositing: {summary}"),
        variable(DISABLE_DMABUF_RENDERER, disable_dmabuf),
        variable(DISABLE_COMPOSITING_MODE, disable_compositing),
    ]
}

#[cfg(target_os = "linux")]
fn requested_rendering() -> Rendering {
    rendering(
        std::env::var_os(GPU).as_deref(),
        std::env::var_os(LEGACY_DISABLE_GPU).as_deref(),
    )
}

/// Must run before WebKitGTK initializes and while the process has one thread.
#[cfg(target_os = "linux")]
pub fn apply() {
    for name in webkit_overrides(requested_rendering()) {
        std::env::set_var(name, "1");
    }
}

#[cfg(target_os = "linux")]
pub fn describe_current() -> Vec<String> {
    describe(
        requested_rendering(),
        std::env::var_os(DISABLE_DMABUF_RENDERER).as_deref(),
        std::env::var_os(DISABLE_COMPOSITING_MODE).as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choose(gpu: Option<&str>, legacy_disable_gpu: Option<&str>) -> Rendering {
        rendering(gpu.map(OsStr::new), legacy_disable_gpu.map(OsStr::new))
    }

    fn summary(rendering: Rendering, dmabuf: Option<&str>, compositing: Option<&str>) -> String {
        describe(
            rendering,
            dmabuf.map(OsStr::new),
            compositing.map(OsStr::new),
        )
        .swap_remove(0)
    }

    #[test]
    fn without_a_switch_only_the_dmabuf_renderer_is_disabled() {
        assert_eq!(choose(None, None), Rendering::Default);
        assert_eq!(
            webkit_overrides(Rendering::Default),
            ["WEBKIT_DISABLE_DMABUF_RENDERER"]
        );
    }

    #[test]
    fn one_leaves_the_webkit_variables_alone() {
        assert_eq!(choose(Some("1"), None), Rendering::Accelerated);
        assert!(webkit_overrides(Rendering::Accelerated).is_empty());
    }

    #[test]
    fn an_unknown_value_keeps_the_default() {
        for value in ["", "off", "false", "true", "2"] {
            assert_eq!(choose(Some(value), None), Rendering::Default, "{value:?}");
        }
    }

    #[test]
    fn zero_refuses_compositing_and_the_legacy_name_wins_whatever_its_value() {
        assert_eq!(choose(Some("0"), None), Rendering::Disabled);
        for value in ["1", "0", ""] {
            assert_eq!(choose(None, Some(value)), Rendering::Disabled, "{value:?}");
            assert_eq!(
                choose(Some("1"), Some(value)),
                Rendering::Disabled,
                "{value:?}"
            );
        }
        assert_eq!(
            webkit_overrides(Rendering::Disabled),
            [
                "WEBKIT_DISABLE_DMABUF_RENDERER",
                "WEBKIT_DISABLE_COMPOSITING_MODE"
            ]
        );
    }

    #[test]
    fn diagnostics_list_the_choice_and_the_variables_in_effect() {
        assert_eq!(
            describe(Rendering::Default, Some(OsStr::new("1")), None),
            [
                "Accelerated compositing: off (default, set FLUUX_GPU=1 to try it)",
                "WEBKIT_DISABLE_DMABUF_RENDERER: 1",
                "WEBKIT_DISABLE_COMPOSITING_MODE: not set",
            ]
        );
        assert_eq!(
            summary(Rendering::Disabled, Some("1"), Some("1")),
            "Accelerated compositing: off (FLUUX_GPU=0 or FLUUX_DISABLE_GPU set)"
        );
    }

    #[test]
    fn diagnostics_say_when_an_exported_variable_defeats_the_switch() {
        let accelerated = Rendering::Accelerated;
        let requested = "Accelerated compositing: requested (FLUUX_GPU=1)";
        assert_eq!(summary(accelerated, None, None), requested);
        assert_eq!(summary(accelerated, Some("0"), Some("0")), requested);
        assert_eq!(
            summary(accelerated, Some("1"), None),
            "Accelerated compositing: off \
             (FLUUX_GPU=1, but WEBKIT_DISABLE_DMABUF_RENDERER is set)"
        );
        // An empty value disables too: WebKitGTK only makes an exception for `0`.
        assert_eq!(
            summary(accelerated, None, Some("")),
            "Accelerated compositing: off \
             (FLUUX_GPU=1, but WEBKIT_DISABLE_COMPOSITING_MODE is set)"
        );
    }
}
