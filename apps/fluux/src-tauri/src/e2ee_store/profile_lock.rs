//! One process at a time may use a profile's sealed store.
//!
//! Each process keeps its own copy of trust rows and keychain items in memory,
//! so a second process on the same profile could write back an older trust row
//! and undo a refusal or a verified mark made in the first. The first process to
//! open the store holds an exclusive lock for its whole life; the OS releases it
//! when that process exits or crashes.

use anyhow::{bail, Context, Result};
use std::fs::{File, TryLockError};
use std::path::Path;

/// Kept at the top of the store folder, beside the profile's identity directory.
pub(super) const FILE: &str = "process.lock";
pub(super) const BUSY: &str = "e2ee-profile-busy";

pub(super) fn acquire(root: &Path) -> Result<File> {
    super::private_dir(root)?;
    let file = super::private_file()
        .read(true)
        .create(true)
        .truncate(false)
        .open(root.join(FILE))
        .context("Open sealed store profile lock")?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => bail!("{BUSY}: Fluux is already open on this profile"),
        Err(TryLockError::Error(error)) => Err(error).context("Lock sealed store profile"),
    }
}

/// Takes the lock on first use and keeps it until the process ends. A refused
/// attempt holds nothing, so a later call can take the lock once the other
/// process has quit.
#[cfg(all(not(test), not(any(target_os = "ios", target_os = "android"))))]
pub(super) fn hold(root: &Path) -> Result<()> {
    use std::sync::{Mutex, PoisonError};
    static HELD: Mutex<Option<File>> = Mutex::new(None);
    let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
    if held.is_none() {
        *held = Some(acquire(root)?);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::process::{Command, Stdio};

    const CHILD: &str = "FLUUX_PROFILE_LOCK_CHILD";
    const HELD: &str = "profile-lock-held";

    #[test]
    fn a_second_process_is_refused_until_the_first_one_ends() {
        if let Some(root) = std::env::var_os(CHILD) {
            let _lock = acquire(Path::new(&root)).unwrap();
            println!("\n{HELD}");
            // Hold the lock until the parent kills this process.
            let _ = std::io::stdin().read_to_end(&mut Vec::new());
            return;
        }
        let root = std::env::temp_dir()
            .join(format!("fluux-profile-lock-{}", uuid::Uuid::new_v4()))
            .join("e2ee-store-v1");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "e2ee_store::profile_lock::tests::a_second_process_is_refused_until_the_first_one_ends",
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD, &root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        assert!(
            lines.any(|line| line.unwrap().contains(HELD)),
            "the first process never took the lock"
        );

        let refused = acquire(&root).unwrap_err().to_string();
        assert!(refused.starts_with(&format!("{BUSY}:")), "{refused}");

        // A kill stands for a crash: the holder runs no cleanup.
        child.kill().unwrap();
        child.wait().unwrap();
        let held = acquire(&root).unwrap();
        drop(held);
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }
}
