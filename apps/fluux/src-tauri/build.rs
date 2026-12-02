fn main() {
    println!("cargo:rerun-if-changed=../desktop-release.json");
    let identity: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string("../desktop-release.json").expect("desktop release identity"),
    )
    .expect("valid desktop release identity");
    let release = identity["version"].as_str().expect("full desktop version");
    println!("cargo:rustc-env=FLUUX_RELEASE_VERSION={release}");
    // Native recovery waits longer than the SDK's bounded disconnect cleanup,
    // including a small IPC/scheduling margin. Derive the shared value at build
    // time instead of pinning a second copy in the desktop adapter.
    let timeouts_path = "../../../packages/fluux-sdk/src/core/modules/connectionTimeouts.ts";
    println!("cargo:rerun-if-changed={timeouts_path}");
    let timeouts = std::fs::read_to_string(timeouts_path).expect("SDK timeout source");
    let sdk_cleanup_ms: u64 = timeouts
        .lines()
        .find_map(|line| {
            line.trim()
                .strip_prefix("export const DISCONNECT_CLEANUP_TIMEOUT_MS = ")
        })
        .expect("SDK disconnect cleanup timeout")
        .trim()
        .trim_end_matches(';')
        .replace('_', "")
        .parse()
        .expect("numeric SDK disconnect cleanup timeout");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(
        out.join("startup_cleanup_timeout.rs"),
        format!("pub const SDK_DISCONNECT_CLEANUP_MS: u64 = {sdk_cleanup_ms};\n"),
    )
    .expect("write derived startup cleanup timeout");
    // Expose git short hash as GIT_HASH env var for compile-time embedding
    let output = std::process::Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output();
    let git_hash = output
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "unknown".to_string());
    println!("cargo:rustc-env=GIT_HASH={}", git_hash);

    // The app binary gets its manifest from tauri-build. Integration tests that
    // create a real window (tests/windows_minimize_to_tray.rs) need the same
    // Common Controls 6 dependency, or they fail to start with
    // STATUS_ENTRYPOINT_NOT_FOUND.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg-tests=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg-tests=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // Small public-AppKit/WebKit adapter; no Swift runtime or signing access.
        let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
            "aarch64" => "arm64",
            "x86_64" => "x86_64",
            _ => panic!("unsupported macOS architecture"),
        };
        for path in ["macos/StartupRecovery.m", "macos/StartupRecovery.h"] {
            println!("cargo:rerun-if-changed={path}");
        }
        assert!(std::process::Command::new("xcrun")
            .args([
                "clang",
                "-fobjc-arc",
                "-fblocks",
                "-arch",
                arch,
                "-mmacosx-version-min=10.13",
                "-c",
                "macos/StartupRecovery.m",
                "-o",
            ])
            .arg(out.join("startup-recovery.o"))
            .arg(format!(
                "-DFLUUX_STARTUP_LAB={}",
                u8::from(std::env::var_os("CARGO_FEATURE_STARTUP_RECOVERY_LAB").is_some())
            ))
            .status()
            .unwrap()
            .success());
        assert!(std::process::Command::new("xcrun")
            .args(["ar", "crs"])
            .arg(out.join("libfluux_startup.a"))
            .arg(out.join("startup-recovery.o"))
            .status()
            .unwrap()
            .success());
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=static=fluux_startup");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=WebKit");
        for variable in ["TAURI_CONFIG", "APPLE_TEAM_ID", "APPLE_SIGNING_IDENTITY"] {
            println!("cargo:rerun-if-env-changed={variable}");
        }
        for path in [
            "../scripts/tauri-macos-share.mjs",
            "../scripts/macos-communication-profile.mjs",
            "macos/net.processone.fluux.provisionprofile",
            "tauri.release-macos.conf.json",
            "tauri.conf.json",
            "tauri.macos.conf.json",
            "Info.plist",
            "Entitlements.plist",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        let status = std::process::Command::new("node")
            .args(["../scripts/tauri-macos-share.mjs", "--prepare"])
            .status()
            .expect("Node.js is required to prepare macOS sharing metadata");
        assert!(status.success(), "Could not prepare macOS sharing metadata");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
        && std::env::var_os("CARGO_FEATURE_MACOS_COMMUNICATION").is_some()
    {
        use std::process::Command;
        let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
            "aarch64" => "arm64",
            "x86_64" => "x86_64",
            _ => panic!("unsupported macOS communication architecture"),
        };
        for path in [
            "macos/CommunicationNotification.m",
            "macos/CommunicationNotification.h",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        assert!(Command::new("xcrun")
            .args([
                "clang",
                "-fobjc-arc",
                "-fblocks",
                "-arch",
                arch,
                "-mmacosx-version-min=10.13",
                "-c",
                "macos/CommunicationNotification.m",
                "-o"
            ])
            .arg(out.join("communication.o"))
            .status()
            .unwrap()
            .success());
        assert!(Command::new("xcrun")
            .args(["ar", "crs"])
            .arg(out.join("libfluux_communication.a"))
            .arg(out.join("communication.o"))
            .status()
            .unwrap()
            .success());
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=static=fluux_communication");
        // Objective-C @available checks need Clang's runtime; Rust's release LTO
        // can discard its own copy of the availability helper.
        let runtime = Command::new("xcrun")
            .args(["clang", "--print-file-name=libclang_rt.osx.a"])
            .output()
            .expect("locate Clang's macOS runtime");
        assert!(
            runtime.status.success(),
            "Could not locate Clang's macOS runtime"
        );
        let runtime = String::from_utf8(runtime.stdout).expect("Clang runtime path is UTF-8");
        let runtime = std::path::Path::new(runtime.trim());
        assert!(
            runtime.is_file(),
            "Clang's macOS runtime archive is missing"
        );
        // The desktop binary does not consume the library target, so pass the
        // archive to each final link rather than bundling it into the Rust rlib.
        println!("cargo:rustc-link-arg={}", runtime.display());
        println!("cargo:rustc-link-lib=framework=Intents");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
    tauri_build::build()
}
