//! One process at a time may use a profile's sealed store and OpenPGP key.
//!
//! Each process keeps its own copy of trust rows, keychain items and the
//! unlocked OpenPGP key in memory, so a second process on the same profile
//! could write back an older trust row and undo a refusal or a verified mark
//! made in the first. The first process to reach the sealed store or to unlock,
//! replace or delete the OpenPGP key (startup prewarm included) holds an
//! exclusive lock for its whole life; the OS releases it when that process
//! exits or crashes.

use anyhow::{bail, Context, Result};
use std::fs::{File, TryLockError};
use std::path::Path;
use std::sync::{Mutex, PoisonError};

// Earlier versions accept a directory holding only `.lock` files beside the
// profile's identity directory, so they still open a profile this one used.
const DIR: &str = "process";
const FILE: &str = "process.lock";
pub(super) const BUSY: &str = "e2ee-profile-busy";
/// The keychain items this process loaded could not be confirmed current
/// when it took the lock: stale, or their revision unreadable for now.
pub(super) const UNCONFIRMED: &str = "e2ee-keys-unconfirmed";

pub(super) fn acquire(root: &Path) -> Result<File> {
    let dir = root.join(DIR);
    super::private_dir(&dir)?;
    let file = super::private_file()
        .read(true)
        .create(true)
        .truncate(false)
        .open(dir.join(FILE))
        .context("Open sealed store profile lock")?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => bail!("{BUSY}: Fluux is already open on this profile"),
        Err(TryLockError::Error(error)) => Err(error).context("Lock sealed store profile"),
    }
}

/// The lock this process holds, kept in the app's state for its whole life.
#[derive(Default)]
pub struct ProfileLock(Mutex<Option<File>>);

impl ProfileLock {
    /// Takes the lock on first use. `admit` runs once, right after the lock is
    /// taken; its failure gives the lock back. A refused attempt holds nothing,
    /// so a later call can take the lock once the other process has quit.
    pub(super) fn hold(&self, root: &Path, admit: impl FnOnce() -> Result<()>) -> Result<()> {
        let mut held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if held.is_none() {
            let file = acquire(root)?;
            admit()?;
            *held = Some(file);
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn release(&self) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::process::{Child, Command, Stdio};

    const CHILD: &str = "FLUUX_PROFILE_LOCK_CHILD";
    const HELD: &str = "profile-lock-held";
    const NAME: &str =
        "e2ee_store::profile_lock::tests::a_second_process_is_refused_until_the_first_one_ends";

    /// Another process holding `root` until it is killed.
    pub(in crate::e2ee_store) fn hold_in_child(root: &Path) -> Child {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([NAME, "--exact", "--nocapture", "--test-threads=1"])
            .env(CHILD, root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        assert!(
            lines.any(|line| line.unwrap().contains(HELD)),
            "the other process never took the lock"
        );
        child
    }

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
        let mut child = hold_in_child(&root);

        let refused = acquire(&root).unwrap_err().to_string();
        assert!(refused.starts_with(&format!("{BUSY}:")), "{refused}");

        // A kill stands for a crash: the holder runs no cleanup.
        child.kill().unwrap();
        child.wait().unwrap();
        drop(acquire(&root).unwrap());
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }
}
