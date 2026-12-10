//! Identity checks for the disposable startup lab.
//!
//! The lab binary refuses to run under the installed or Dev identities and
//! insists on an explicitly provisioned scratch home for both the app and
//! WebKit. The lab's fault switches live where the faults happen: the
//! in-memory secret store reads FLUUX_STARTUP_LAB_CREDENTIAL_DELAY_MS and the
//! AppKit adapter reads FLUUX_STARTUP_LAB_STALL, FLUUX_STARTUP_LAB_HANG_PAGE and
//! FLUUX_STARTUP_LAB_PASTEBOARD.
pub fn assert_identity(identifier: &str) {
    assert_eq!(
        identifier, "net.processone.fluux.startup-lab",
        "startup-recovery-lab refuses installed and Dev identities"
    );
    let lab_home = std::env::var_os("FLUUX_STARTUP_LAB_HOME")
        .filter(|home| !home.is_empty())
        .expect("disposable lab must explicitly identify its scratch home");
    assert_eq!(
        std::env::var_os("HOME").as_ref(),
        Some(&lab_home),
        "lab HOME must be the explicitly provisioned disposable directory"
    );
    assert_eq!(
        std::env::var_os("CFFIXED_USER_HOME").as_ref(),
        Some(&lab_home),
        "lab CFFIXED_USER_HOME must keep WebKit in the disposable directory"
    );
}
