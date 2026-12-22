use super::{canonical_account, Account};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StorageMode {
    OsKeyring,
    LocalFile,
    Unknown,
}

/// Record only backing observed during normal store access. A status read must
/// not start Secret Service, open the keyring, or initialize a missing profile.
#[derive(Clone, Default)]
pub struct StorageModes(Arc<Mutex<BTreeMap<String, StorageMode>>>);

impl StorageModes {
    pub(super) fn status(&self, jid: &str) -> StorageMode {
        canonical_account(jid)
            .ok()
            .and_then(|jid| self.0.lock().ok()?.get(&jid).copied())
            .unwrap_or(StorageMode::Unknown)
    }

    pub(super) fn forget(&self, jid: &str) {
        if let Ok(mut modes) = self.0.lock() {
            modes.remove(jid);
        }
    }

    pub(super) fn confirm(&self, account: &Account, used_fallback: bool) {
        let mode = if used_fallback {
            if !private_key_file(account) {
                self.forget(&account.jid);
                return;
            }
            StorageMode::LocalFile
        } else {
            StorageMode::OsKeyring
        };
        if let Ok(mut modes) = self.0.lock() {
            modes.insert(account.jid.clone(), mode);
        }
    }
}

#[cfg(unix)]
fn private_key_file(account: &Account) -> bool {
    use std::{fs, os::unix::fs::PermissionsExt};
    fs::symlink_metadata(account.fallback())
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o777 == 0o600)
}

#[cfg(not(unix))]
fn private_key_file(_account: &Account) -> bool {
    false
}
