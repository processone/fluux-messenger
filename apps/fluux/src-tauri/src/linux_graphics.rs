//! WebKitGTK rendering choice for Linux.
//!
//! WebKitGTK reads its graphics variables once, when the first webview is
//! created, so the choice has to be made before that and while the process has
//! one thread. The decision and its description are pure and compiled in tests
//! on every platform.
//!
//! By default `WEBKIT_DISABLE_DMABUF_RENDERER` is set to avoid a crash on some
//! Wayland systems: "Error 71 (Protocol error) dispatching to Wayland display."
//! See <https://github.com/tauri-apps/tauri/issues/10702>. It leaves WebKitGTK
//! no way to share rendered buffers, so accelerated compositing is off and
//! pages are painted on the CPU.

use setting::Saved;
use std::ffi::{OsStr, OsString};
use std::path::PathBuf;

pub mod driver;
pub mod setting;

pub const GPU: &str = "FLUUX_GPU";
/// The name before `FLUUX_GPU`, kept for existing launch scripts.
pub const LEGACY_DISABLE_GPU: &str = "FLUUX_DISABLE_GPU";
pub const DISABLE_DMABUF_RENDERER: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
pub const DISABLE_COMPOSITING_MODE: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
/// Names the variables Fluux set itself. A restarted process inherits them, and
/// has to tell them from the ones the user exported.
const SET_BY_FLUUX: &str = "FLUUX_GRAPHICS_VARIABLES";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rendering {
    /// Painted on the CPU, for the Wayland crash above.
    Default,
    /// WebKitGTK decides, from its own variables and the driver.
    Accelerated,
    /// `FLUUX_GPU=0`: compositing is refused too. Since WebKitGTK 2.44 this paints
    /// like the default; older versions could still composite another way and fail
    /// with NVIDIA drivers (grey screen, `EGL_BAD_PARAMETER`).
    Disabled,
}

/// The graphics variables as the user set them.
#[derive(Clone, Debug, Default)]
pub struct Environment {
    pub gpu: Option<OsString>,
    pub legacy_disable_gpu: Option<OsString>,
    pub disable_dmabuf: Option<OsString>,
    pub disable_compositing: Option<OsString>,
}

impl Environment {
    fn read() -> Self {
        Self {
            gpu: std::env::var_os(GPU),
            legacy_disable_gpu: std::env::var_os(LEGACY_DISABLE_GPU),
            disable_dmabuf: std::env::var_os(DISABLE_DMABUF_RENDERER),
            disable_compositing: std::env::var_os(DISABLE_COMPOSITING_MODE),
        }
    }
}

/// How this launch renders, and what that means for the saved setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Plan {
    pub rendering: Rendering,
    /// The variable that decides instead of the saved setting, if any.
    pub decided_by: Option<&'static str>,
    /// What to save before the window opens, so that a crash leaves a trace.
    pub saved: Saved,
    /// The previous accelerated start did not finish, or was never kept.
    pub fell_back: bool,
}

/// Environment variables win over the saved setting and leave it untouched.
///
/// `FLUUX_GPU` is `1` or `0`; any other value counts as not set.
/// `FLUUX_DISABLE_GPU` counts whatever its value and wins. An exported
/// WebKitGTK variable keeps acceleration off, which only `FLUUX_GPU=1` leaves
/// to WebKitGTK.
pub fn plan(saved: Saved, env: &Environment) -> Plan {
    let gpu = |expected: &str| env.gpu.as_deref().is_some_and(|value| value == expected);
    let decided = if env.legacy_disable_gpu.is_some() {
        Some((LEGACY_DISABLE_GPU, Rendering::Disabled))
    } else if gpu("0") {
        Some((GPU, Rendering::Disabled))
    } else if gpu("1") {
        Some((GPU, Rendering::Accelerated))
    } else if disables(env.disable_dmabuf.as_deref()) {
        Some((DISABLE_DMABUF_RENDERER, Rendering::Default))
    } else if disables(env.disable_compositing.as_deref()) {
        Some((DISABLE_COMPOSITING_MODE, Rendering::Default))
    } else {
        None
    };
    if let Some((variable, rendering)) = decided {
        return Plan {
            rendering,
            decided_by: Some(variable),
            saved,
            fell_back: false,
        };
    }
    let (rendering, next, fell_back) = match saved {
        Saved::Off => (Rendering::Default, Saved::Off, false),
        Saved::Trial => (Rendering::Accelerated, Saved::TrialStarted, false),
        Saved::On => (Rendering::Accelerated, Saved::OnStarting, false),
        Saved::TrialStarted | Saved::OnStarting => (Rendering::Default, Saved::Off, true),
    };
    Plan {
        rendering,
        decided_by: None,
        saved: next,
        fell_back,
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
    plan: &Plan,
    disable_dmabuf: Option<&OsStr>,
    disable_compositing: Option<&OsStr>,
) -> Vec<String> {
    let summary = match (plan.rendering, plan.decided_by) {
        (Rendering::Accelerated, by) => {
            let source = match by {
                Some(_) => format!("{GPU}=1"),
                None => "Settings".into(),
            };
            if disables(disable_dmabuf) {
                format!("off ({source}, but {DISABLE_DMABUF_RENDERER} is set)")
            } else if disables(disable_compositing) {
                format!("off ({source}, but {DISABLE_COMPOSITING_MODE} is set)")
            } else {
                format!("requested ({source})")
            }
        }
        (_, Some(variable)) => format!("off ({variable} is set)"),
        (_, None) if plan.fell_back => {
            "off (the last accelerated start did not finish or was not kept)".into()
        }
        (_, None) => format!("off (default, try it in Settings or with {GPU}=1)"),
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

/// The choice made for this launch.
pub struct Launch {
    pub plan: Plan,
    /// Where the setting is saved, or `None` without a configuration directory.
    pub file: Option<PathBuf>,
}

impl Launch {
    pub fn describe(&self) -> Vec<String> {
        let env = Environment::read();
        let mut lines = describe(
            &self.plan,
            env.disable_dmabuf.as_deref(),
            env.disable_compositing.as_deref(),
        );
        lines.push(format!("Graphics driver: {}", driver::summary()));
        lines
    }
}

/// Reads the environment and the saved setting, and sets the WebKitGTK
/// variables. Saves nothing: a second copy of Fluux gets this far before the
/// single-instance guard ends it, and must not disturb the running one.
///
/// Must run while the process has one thread.
pub fn start(identifier: &str) -> Launch {
    forget_inherited_variables();
    let file = dirs::config_dir().map(|dir| dir.join(identifier).join(setting::FILE_NAME));
    let saved = file.as_deref().map(setting::load).unwrap_or_default();
    let plan = plan(saved, &Environment::read());
    apply(plan.rendering);
    Launch { plan, file }
}

fn apply(rendering: Rendering) {
    let set: Vec<&str> = webkit_overrides(rendering)
        .iter()
        .copied()
        .filter(|name| !disables(std::env::var_os(name).as_deref()))
        .collect();
    for name in &set {
        std::env::set_var(name, "1");
    }
    if !set.is_empty() {
        std::env::set_var(SET_BY_FLUUX, set.join(","));
    }
}

fn forget_inherited_variables() {
    let Some(names) = std::env::var_os(SET_BY_FLUUX) else {
        return;
    };
    for name in [DISABLE_DMABUF_RENDERER, DISABLE_COMPOSITING_MODE] {
        if names.to_string_lossy().split(',').any(|set| set == name) {
            std::env::remove_var(name);
        }
    }
    std::env::remove_var(SET_BY_FLUUX);
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_SAVED: [Saved; 5] = [
        Saved::Off,
        Saved::Trial,
        Saved::TrialStarted,
        Saved::On,
        Saved::OnStarting,
    ];

    fn env(variables: &[(&str, &str)]) -> Environment {
        let get = |name: &str| {
            variables
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        };
        Environment {
            gpu: get(GPU),
            legacy_disable_gpu: get(LEGACY_DISABLE_GPU),
            disable_dmabuf: get(DISABLE_DMABUF_RENDERER),
            disable_compositing: get(DISABLE_COMPOSITING_MODE),
        }
    }

    fn summary(plan: &Plan, dmabuf: Option<&str>, compositing: Option<&str>) -> String {
        describe(plan, dmabuf.map(OsStr::new), compositing.map(OsStr::new)).swap_remove(0)
    }

    #[test]
    fn saved_setting_decides_without_variables() {
        let cases = [
            (Saved::Off, Rendering::Default, Saved::Off, false),
            (
                Saved::Trial,
                Rendering::Accelerated,
                Saved::TrialStarted,
                false,
            ),
            (Saved::TrialStarted, Rendering::Default, Saved::Off, true),
            (Saved::On, Rendering::Accelerated, Saved::OnStarting, false),
            (Saved::OnStarting, Rendering::Default, Saved::Off, true),
        ];
        for (saved, rendering, next, fell_back) in cases {
            assert_eq!(
                plan(saved, &env(&[])),
                Plan {
                    rendering,
                    decided_by: None,
                    saved: next,
                    fell_back
                },
                "{saved:?}"
            );
        }
    }

    #[test]
    fn a_start_that_never_finished_is_not_accelerated_twice() {
        for saved in [Saved::Trial, Saved::On] {
            let first = plan(saved, &env(&[]));
            assert_eq!(first.rendering, Rendering::Accelerated);
            let second = plan(first.saved, &env(&[]));
            assert_eq!(second.rendering, Rendering::Default);
            // And the fallback itself is stable.
            let third = plan(second.saved, &env(&[]));
            assert_eq!(
                (third.rendering, third.fell_back),
                (Rendering::Default, false)
            );
        }
    }

    #[test]
    fn variables_win_and_leave_the_saved_setting_alone() {
        let cases: [(&[(&str, &str)], Rendering, &str); 8] = [
            (&[(GPU, "1")], Rendering::Accelerated, GPU),
            (&[(GPU, "0")], Rendering::Disabled, GPU),
            (
                &[(LEGACY_DISABLE_GPU, "")],
                Rendering::Disabled,
                LEGACY_DISABLE_GPU,
            ),
            (
                &[(LEGACY_DISABLE_GPU, "0"), (GPU, "1")],
                Rendering::Disabled,
                LEGACY_DISABLE_GPU,
            ),
            (
                &[(DISABLE_DMABUF_RENDERER, "1")],
                Rendering::Default,
                DISABLE_DMABUF_RENDERER,
            ),
            (
                &[(DISABLE_COMPOSITING_MODE, "")],
                Rendering::Default,
                DISABLE_COMPOSITING_MODE,
            ),
            // WebKitGTK gets both, and refuses.
            (
                &[(GPU, "1"), (DISABLE_DMABUF_RENDERER, "1")],
                Rendering::Accelerated,
                GPU,
            ),
            (
                &[(GPU, "off"), (DISABLE_DMABUF_RENDERER, "1")],
                Rendering::Default,
                DISABLE_DMABUF_RENDERER,
            ),
        ];
        for saved in ALL_SAVED {
            for (variables, rendering, decided_by) in cases {
                assert_eq!(
                    plan(saved, &env(variables)),
                    Plan {
                        rendering,
                        decided_by: Some(decided_by),
                        saved,
                        fell_back: false
                    },
                    "{saved:?} {variables:?}"
                );
            }
        }
    }

    #[test]
    fn unknown_gpu_values_and_zero_webkit_values_count_as_not_set() {
        for value in ["", "off", "false", "true", "2"] {
            assert_eq!(plan(Saved::Off, &env(&[(GPU, value)])).decided_by, None);
        }
        let zeros = env(&[
            (DISABLE_DMABUF_RENDERER, "0"),
            (DISABLE_COMPOSITING_MODE, "0"),
        ]);
        let plan = plan(Saved::Off, &zeros);
        assert_eq!(
            (plan.rendering, plan.decided_by),
            (Rendering::Default, None)
        );
    }

    #[test]
    fn only_the_accelerated_choice_leaves_the_webkit_variables_alone() {
        assert_eq!(
            webkit_overrides(Rendering::Default),
            ["WEBKIT_DISABLE_DMABUF_RENDERER"]
        );
        assert!(webkit_overrides(Rendering::Accelerated).is_empty());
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
            describe(&plan(Saved::Off, &env(&[])), Some(OsStr::new("1")), None),
            [
                "Accelerated compositing: off (default, try it in Settings or with FLUUX_GPU=1)",
                "WEBKIT_DISABLE_DMABUF_RENDERER: 1",
                "WEBKIT_DISABLE_COMPOSITING_MODE: not set",
            ]
        );
        assert_eq!(
            summary(&plan(Saved::On, &env(&[(GPU, "0")])), Some("1"), Some("1")),
            "Accelerated compositing: off (FLUUX_GPU is set)"
        );
        assert_eq!(
            summary(&plan(Saved::OnStarting, &env(&[])), Some("1"), None),
            "Accelerated compositing: off \
             (the last accelerated start did not finish or was not kept)"
        );
        assert_eq!(
            summary(&plan(Saved::On, &env(&[])), None, None),
            "Accelerated compositing: requested (Settings)"
        );
    }

    #[test]
    fn diagnostics_say_when_an_exported_variable_defeats_the_switch() {
        let requested = plan(Saved::Off, &env(&[(GPU, "1")]));
        let text = "Accelerated compositing: requested (FLUUX_GPU=1)";
        assert_eq!(summary(&requested, None, None), text);
        assert_eq!(summary(&requested, Some("0"), Some("0")), text);
        assert_eq!(
            summary(&requested, Some("1"), None),
            "Accelerated compositing: off \
             (FLUUX_GPU=1, but WEBKIT_DISABLE_DMABUF_RENDERER is set)"
        );
        // An empty value disables too: WebKitGTK only makes an exception for `0`.
        assert_eq!(
            summary(&requested, None, Some("")),
            "Accelerated compositing: off \
             (FLUUX_GPU=1, but WEBKIT_DISABLE_COMPOSITING_MODE is set)"
        );
    }
}
