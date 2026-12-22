//! In-memory secret backend for disposable native startup qualification only.
use super::{AccessScope, Backend, Secrets, StoreError};
use crate::credentials::SecretStore;
use std::{
    collections::BTreeMap,
    fs::File,
    io::Seek,
    os::unix::fs::MetadataExt,
    sync::{Mutex, OnceLock},
    time::Duration,
};

pub struct LabStore {
    items: Mutex<BTreeMap<String, String>>,
    delay: Duration,
    backing: Option<File>,
}
impl Default for LabStore {
    fn default() -> Self {
        let milliseconds = std::env::var("FLUUX_STARTUP_LAB_CREDENTIAL_DELAY_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0)
            .min(10_000);
        // The OMEMO restart fixture alone passes a private, already unlinked
        // file across launches. Never open a named credential file or Keychain.
        let mut items = BTreeMap::new();
        let mut backing = None;
        if std::env::var_os("FLUUX_STARTUP_LAB_RESTART").is_some() {
            let mut file = File::options()
                .read(true)
                .write(true)
                .open("/dev/fd/3")
                .expect("missing disposable lab descriptor");
            let meta = file.metadata().expect("lab descriptor metadata");
            assert!(meta.is_file() && meta.nlink() == 0 && meta.mode() & 0o077 == 0);
            if meta.len() != 0 {
                file.rewind().expect("rewind lab descriptor");
                items = serde_json::from_reader(&file).expect("invalid disposable lab state");
            }
            backing = Some(file);
        }
        Self {
            items: Mutex::new(items),
            delay: Duration::from_millis(milliseconds),
            backing,
        }
    }
}
impl LabStore {
    fn save(&self, items: &BTreeMap<String, String>) -> Result<(), String> {
        if let Some(mut file) = self.backing.as_ref() {
            file.rewind().map_err(|e| e.to_string())?;
            serde_json::to_writer(&mut file, items).map_err(|e| e.to_string())?;
            let end = file.stream_position().map_err(|e| e.to_string())?;
            file.set_len(end).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn access(&self) -> AccessScope {
        let scope = AccessScope::begin();
        std::thread::sleep(self.delay);
        scope
    }
}
impl SecretStore for LabStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        let _access = self.access();
        Ok(self.items.lock().unwrap().get(account).cloned())
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        let _access = self.access();
        let mut items = self.items.lock().unwrap();
        items.insert(account.to_owned(), secret.to_owned());
        self.save(&items)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        let _access = self.access();
        let mut items = self.items.lock().unwrap();
        items.remove(account);
        self.save(&items)
    }
}
impl Backend for LabStore {
    fn read(&self, account: &str) -> Result<Option<String>, StoreError> {
        self.get(account).map_err(StoreError::from)
    }
    fn accounts(&self) -> Result<Vec<String>, StoreError> {
        let _access = self.access();
        Ok(self.items.lock().unwrap().keys().cloned().collect())
    }
}
pub fn secrets() -> &'static Secrets<LabStore> {
    static STORE: OnceLock<Secrets<LabStore>> = OnceLock::new();
    STORE.get_or_init(|| Secrets::new(LabStore::default()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static STARTS: AtomicUsize = AtomicUsize::new(0);
    static ENDS: AtomicUsize = AtomicUsize::new(0);
    fn observe(pending: bool) {
        if pending {
            STARTS.fetch_add(1, Ordering::SeqCst);
        } else {
            ENDS.fetch_add(1, Ordering::SeqCst);
        }
    }
    // FLM-403 F20: execute the real disposable backend, not a second fake observer path.
    #[test]
    fn disposable_backend_observes_reads_writes_and_enumeration() {
        super::super::register_access_observer(observe);
        let store = LabStore {
            items: Mutex::default(),
            delay: Duration::ZERO,
            backing: None,
        };
        let key = super::super::ACCOUNT;
        assert_eq!(store.get(key).unwrap(), None);
        store.set(key, "{}").unwrap();
        assert_eq!(store.read(key).unwrap().as_deref(), Some("{}"));
        assert_eq!(store.accounts().unwrap(), [key]);
        store.delete(key).unwrap();
        assert_eq!(STARTS.load(Ordering::SeqCst), 5);
        assert_eq!(ENDS.load(Ordering::SeqCst), 5);
    }
}
