//! The kernel graphics drivers in use, for diagnostics.
//!
//! WebKitGTK reports `Apple GPU` as its renderer on every machine, so the page
//! cannot tell. The kernel lists each graphics card with the driver bound to it,
//! and Flatpak lets the sandbox read that part of `/sys`.

use std::collections::BTreeSet;
use std::path::Path;

const CARDS: &str = "/sys/class/drm";
/// Only NVIDIA's own driver provides this file, not nouveau.
const NVIDIA_VERSION: &str = "/proc/driver/nvidia/version";

/// The drivers separated by commas, such as `amdgpu` or `i915,nvidia/580.95.05`,
/// `none` without a graphics card, or `unknown` if the list cannot be read.
pub fn summary() -> String {
    summarize(Path::new(CARDS), Path::new(NVIDIA_VERSION))
}

fn summarize(cards: &Path, nvidia_version: &Path) -> String {
    let Ok(entries) = std::fs::read_dir(cards) else {
        return "unknown".into();
    };
    let cards: Vec<_> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_str().is_some_and(is_card))
        .collect();
    if cards.is_empty() {
        return "none".into();
    }
    let drivers: BTreeSet<String> = cards
        .iter()
        .map(|card| {
            std::fs::read_link(card.path().join("device/driver"))
                .ok()
                .and_then(|driver| Some(driver.file_name()?.to_string_lossy().into_owned()))
                .unwrap_or_else(|| "unknown".into())
        })
        .collect();
    let version = std::fs::read_to_string(nvidia_version)
        .ok()
        .and_then(|text| parse_nvidia_version(&text));
    let names: Vec<String> = drivers
        .into_iter()
        .map(|driver| match &version {
            Some(version) if driver == "nvidia" => format!("{driver}/{version}"),
            _ => driver,
        })
        .collect();
    names.join(",")
}

/// `card0` is a graphics card; `card0-HDMI-A-1` is one of its outputs, and
/// `renderD128` another way to open it.
fn is_card(name: &str) -> bool {
    name.strip_prefix("card").is_some_and(|number| {
        !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
    })
}

/// The first line names the module, then its version. The proprietary and open
/// modules word it differently.
fn parse_nvidia_version(text: &str) -> Option<String> {
    text.lines()
        .next()?
        .split_whitespace()
        .find(|word| {
            word.contains('.')
                && word
                    .split('.')
                    .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
        })
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outputs_and_render_nodes_are_not_cards() {
        assert!(is_card("card0"));
        assert!(is_card("card12"));
        for name in ["card", "card0-HDMI-A-1", "renderD128", "version"] {
            assert!(!is_card(name), "{name}");
        }
    }

    #[test]
    fn reads_the_version_of_both_nvidia_modules() {
        let proprietary = "NVRM version: NVIDIA UNIX x86_64 Kernel Module  580.95.05  \
                           Tue Sep 23 10:11:16 UTC 2025\nGCC version:  gcc version 15.2.1\n";
        let open = "NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  575.64.03  \
                    Release Build  (root@host)\n";
        assert_eq!(
            parse_nvidia_version(proprietary).as_deref(),
            Some("580.95.05")
        );
        assert_eq!(parse_nvidia_version(open).as_deref(), Some("575.64.03"));
        assert_eq!(parse_nvidia_version("GCC version: none\n"), None);
        assert_eq!(parse_nvidia_version(""), None);
    }

    #[cfg(unix)]
    mod cards {
        use super::*;
        use std::path::PathBuf;

        struct Machine(PathBuf);

        impl Machine {
            fn new(cards: &[(&str, Option<&str>)]) -> Self {
                let name = format!("fluux-graphics-driver-{}", uuid::Uuid::new_v4());
                let machine = Self(std::env::temp_dir().join(name));
                std::fs::create_dir_all(&machine.0).unwrap();
                for (card, driver) in cards {
                    let device = machine.cards().join(card).join("device");
                    std::fs::create_dir_all(&device).unwrap();
                    if let Some(driver) = driver {
                        let target = format!("../../../bus/pci/drivers/{driver}");
                        std::os::unix::fs::symlink(target, device.join("driver")).unwrap();
                    }
                }
                machine
            }

            fn cards(&self) -> PathBuf {
                self.0.join("drm")
            }

            fn nvidia_version(self, version: &str) -> Self {
                let text = format!("NVRM version: NVIDIA UNIX x86_64 Kernel Module  {version}  x");
                std::fs::write(self.0.join("nvidia"), text).unwrap();
                self
            }

            fn summary(&self) -> String {
                summarize(&self.cards(), &self.0.join("nvidia"))
            }
        }

        impl Drop for Machine {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        #[test]
        fn names_the_driver_of_each_card_once() {
            let one = [
                ("card1", Some("amdgpu")),
                ("card1-eDP-1", None),
                ("renderD128", Some("amdgpu")),
            ];
            assert_eq!(Machine::new(&one).summary(), "amdgpu");
            let twins = [("card0", Some("amdgpu")), ("card1", Some("amdgpu"))];
            assert_eq!(Machine::new(&twins).summary(), "amdgpu");
        }

        #[test]
        fn adds_the_version_to_nvidia_only() {
            let hybrid = [("card0", Some("nvidia")), ("card1", Some("i915"))];
            assert_eq!(Machine::new(&hybrid).summary(), "i915,nvidia");
            assert_eq!(
                Machine::new(&hybrid).nvidia_version("580.95.05").summary(),
                "i915,nvidia/580.95.05"
            );
        }

        #[test]
        fn tells_no_card_from_an_unreadable_list_or_driver() {
            let machine = Machine::new(&[]);
            assert_eq!(machine.summary(), "unknown");
            std::fs::create_dir(machine.cards()).unwrap();
            assert_eq!(machine.summary(), "none");
            assert_eq!(Machine::new(&[("card0", None)]).summary(), "unknown");
        }
    }
}
