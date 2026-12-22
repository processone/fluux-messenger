use super::{canonical_account, Account};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

pub(super) const CHANGED_EVENT: &str = "e2ee-store-linux-status-changed";

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StorageMode {
    OsKeyring,
    LocalFile,
    Unknown,
}

/// Record only backing observed during normal store access. A status read must
/// not start Secret Service, open the keyring, or initialize a missing profile.
#[derive(Clone, Default)]
pub struct StorageModes {
    confirmed: Arc<Mutex<BTreeMap<String, StorageMode>>>,
    notify_change: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl StorageModes {
    pub(super) fn with_notifier(mut self, notify: impl Fn() + Send + Sync + 'static) -> Self {
        self.notify_change = Some(Arc::new(notify));
        self
    }

    pub(super) fn status(&self, jid: &str) -> StorageMode {
        canonical_account(jid)
            .ok()
            .and_then(|jid| self.confirmed.lock().ok()?.get(&jid).copied())
            .unwrap_or(StorageMode::Unknown)
    }

    pub(super) fn forget(&self, jid: &str) {
        self.update(jid, None);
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
        self.update(&account.jid, Some(mode));
    }

    fn update(&self, jid: &str, mode: Option<StorageMode>) {
        let changed = self.confirmed.lock().is_ok_and(|mut confirmed| {
            if confirmed.get(jid).copied() == mode {
                return false;
            }
            match mode {
                Some(mode) => {
                    confirmed.insert(jid.to_owned(), mode);
                }
                None => {
                    confirmed.remove(jid);
                }
            }
            true
        });
        if changed {
            if let Some(notify) = &self.notify_change {
                notify();
            }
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
