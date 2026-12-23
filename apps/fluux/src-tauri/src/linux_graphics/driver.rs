//! The kernel graphics drivers in use, for diagnostics and to decide whether
//! Fluux tries acceleration by itself.
//!
//! WebKitGTK reports `Apple GPU` as its renderer on every machine, so the page
//! cannot tell. The kernel lists each graphics card with the driver bound to it.

use std::collections::BTreeSet;
use std::path::Path;

const CARDS: &str = "/sys/class/drm";
const DEVICES: &str = "/dev/dri";
/// Only NVIDIA's own driver provides this file, not nouveau.
const NVIDIA_VERSION: &str = "/proc/driver/nvidia/version";

/// AMD and Intel. The Wayland crash is mostly reported with NVIDIA's driver, and
/// virtual graphics cards often have no hardware OpenGL, which makes acceleration
/// slower than painting on the CPU.
const TRUSTED: [&str; 3] = ["amdgpu", "i915", "xe"];

/// The drivers separated by commas, such as `amdgpu` or `i915,nvidia/580.95.05`,
/// `none` without a graphics card, or `unknown` if the list cannot be read.
pub fn summary() -> String {
    summarize(Path::new(CARDS), Path::new(NVIDIA_VERSION))
}

/// Whether every graphics card has a trusted driver and this user may draw with
/// one. Without that permission OpenGL falls back to the CPU.
pub fn is_trusted() -> bool {
    all_trusted(Path::new(CARDS)) && can_draw(Path::new(DEVICES))
}

fn all_trusted(cards: &Path) -> bool {
    drivers(cards).is_some_and(|drivers| {
        !drivers.is_empty() && drivers.iter().all(|name| TRUSTED.contains(&name.as_str()))
    })
}

fn can_draw(devices: &Path) -> bool {
    std::fs::read_dir(devices).is_ok_and(|entries| {
        entries
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("renderD"))
            .any(|entry| {
                std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(entry.path())
                    .is_ok()
            })
    })
}

/// The driver of each graphics card, or `None` if the cards cannot be listed.
fn drivers(cards: &Path) -> Option<BTreeSet<String>> {
    let drivers = std::fs::read_dir(cards)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_name().to_str().is_some_and(is_card))
        .map(|card| {
            std::fs::read_link(card.path().join("device/driver"))
                .ok()
                .and_then(|driver| Some(driver.file_name()?.to_string_lossy().into_owned()))
                .unwrap_or_else(|| "unknown".into())
        })
        .collect();
    Some(drivers)
}

fn summarize(cards: &Path, nvidia_version: &Path) -> String {
    let Some(drivers) = drivers(cards) else {
        return "unknown".into();
    };
    if drivers.is_empty() {
        return "none".into();
    }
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

        #[test]
        fn trusts_a_machine_only_if_every_card_is_amd_or_intel() {
            let trusted = |drivers: &[Option<&str>]| {
                let names: Vec<String> = (0..drivers.len()).map(|n| format!("card{n}")).collect();
                let cards: Vec<_> = names
                    .iter()
                    .map(String::as_str)
                    .zip(drivers.iter().copied())
                    .collect();
                all_trusted(&Machine::new(&cards).cards())
            };
            for drivers in [&[Some("amdgpu")][..], &[Some("i915")], &[Some("xe")]] {
                assert!(trusted(drivers), "{drivers:?}");
            }
            assert!(trusted(&[Some("i915"), Some("amdgpu")]));
            for drivers in [
                &[Some("nvidia")][..],
                &[Some("nouveau")],
                &[Some("virtio_gpu")],
                &[Some("vmwgfx")],
                &[Some("radeon")],
                &[Some("i915"), Some("nvidia")],
                &[Some("amdgpu"), None],
                &[None],
                &[],
            ] {
                assert!(!trusted(drivers), "{drivers:?}");
            }
        }

        #[test]
        fn drawing_needs_a_render_node_this_user_can_open() {
            let machine = Machine::new(&[]);
            let devices = machine.0.join("dri");
            assert!(!can_draw(&devices));
            std::fs::create_dir(&devices).unwrap();
            std::fs::write(devices.join("card0"), "").unwrap();
            assert!(!can_draw(&devices));
            // A directory cannot be opened for writing, whoever runs the test.
            std::fs::create_dir(devices.join("renderD128")).unwrap();
            assert!(!can_draw(&devices));
            std::fs::write(devices.join("renderD129"), "").unwrap();
            assert!(can_draw(&devices));
        }
    }
}
