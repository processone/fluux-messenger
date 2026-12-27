//! XMPP credentials and iOS session secrets, over a logical secret store.
//!
//! Credentials use a logical JSON entry under the JID and a `last_user`
//! pointer. macOS packs these entries into one item; iOS, Windows and Linux
//! keep separate keychain items.
//! An iOS session secret is an item under `<kind>:<bare JID>`.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

// Only the macOS store answers about refused items; iOS builds this module too.
#[cfg(any(target_os = "macos", test))]
use crate::keychain_refusal::{RefusalState, RefusedRetry};

const LAST_USER: &str = "last_user";

/// Credentials stored in the keychain.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub struct StoredCredentials {
    pub jid: String,
    pub password: String,
    pub server: Option<String>,
}

/// A keychain, reduced to the generic password items this module uses.
pub trait SecretStore {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, secret: &str) -> Result<(), String>;
    /// Succeeds when the item does not exist.
    fn delete(&self, account: &str) -> Result<(), String>;
    /// The account names of every item in this store, read from item
    /// attributes without decrypting a secret. A store that offers no listing
    /// of this app's items alone answers none.
    fn names(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    /// Restore: stage an account's new secret in the fresh item only. It
    /// protects nothing until `commit_fresh`, so a failed restore changes no read.
    #[cfg(any(target_os = "macos", test))]
    fn fresh_write(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Err("Fresh start is unavailable for this store".into())
    }
    /// Whether the account was restored into the fresh item.
    #[cfg(any(target_os = "macos", test))]
    fn restored(&self, _account: &str) -> Result<bool, String> {
        Ok(false)
    }
    /// Drop a staged secret after a failed restore.
    #[cfg(any(target_os = "macos", test))]
    fn abort_fresh(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
    /// Promote the staged secret and route the account to the fresh item from
    /// now on, in every launch.
    #[cfg(any(target_os = "macos", test))]
    fn commit_fresh(&self, _account: &str) -> Result<(), String> {
        Err("Fresh start is unavailable for this store".into())
    }
    /// Explicit erase may retry this account and its copies once, never
    /// unrelated old items; ordinary logout must not clear any denial.
    #[cfg(any(target_os = "macos", test))]
    fn retry_denied_access(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
    /// Whether this launch holds the user's refusal of the current bundle
    /// that `account` reads. It inspects only what this launch already cached and
    /// never asks the OS: offering a retry must not cause one.
    #[cfg(any(target_os = "macos", test))]
    fn refused_access(&self, _account: &str) -> Result<RefusalState, String> {
        Ok(RefusalState::NotHeld)
    }
    /// The user's explicit request to read the current bundle refused for
    /// `account` once more: one attempt, and only for a refusal this launch
    /// holds. A restored account never reads its old items again.
    #[cfg(any(target_os = "macos", test))]
    fn retry_refused_access(&self, _account: &str) -> Result<RefusedRetry, String> {
        Ok(RefusedRetry::NothingRefused)
    }
    /// Recovery values already loaded with the combined item; never an OS read.
    #[cfg(any(target_os = "macos", test))]
    fn recovery_candidates(&self, _account: &str) -> Result<Vec<String>, String> { Ok(Vec::new()) }
}

/// Whether an item holds credentials: it is named by a bare JID. The other
/// secrets kept beside them are named `<kind>:<JID>` or carry no JID, and an
/// XMPP local part cannot contain ':' (RFC 7622), so none of them matches.
fn holds_credentials(name: &str) -> bool {
    name.split_once('@').is_some_and(|(local, domain)| {
        !local.is_empty() && !local.contains(':') && !domain.is_empty() && !domain.contains('/')
    })
}

/// Saves outside `COORDINATOR`, for a fixture that sets up a store.
#[cfg(test)]
pub fn save(store: &impl SecretStore, credentials: &StoredCredentials) -> Result<(), String> {
    write_entry(store, credentials)?;
    store.set(LAST_USER, &credentials.jid)
}

fn write_entry(store: &impl SecretStore, credentials: &StoredCredentials) -> Result<(), String> {
    let json = serde_json::to_string(credentials)
        .map_err(|e| format!("Failed to serialize credentials: {e}"))?;
    store.set(&credentials.jid, &json)
}

pub fn load(store: &impl SecretStore) -> Result<Option<StoredCredentials>, String> {
    let Some(jid) = store.get(LAST_USER)? else {
        return Ok(None);
    };
    let Some(json) = store.get(&jid)? else {
        return Ok(None);
    };
    serde_json::from_str(&json)
        .map(Some)
        .map_err(|e| format!("Failed to parse credentials: {e}"))
}

/// `Coordinator::erase` outside `COORDINATOR`, for a fixture.
#[cfg(test)]
pub fn delete(store: &impl SecretStore) -> Result<(), String> {
    erase(store, &[], &[])
}

/// An explicit `Coordinator::erase` outside `COORDINATOR`, for a fixture.
#[cfg(test)]
pub fn delete_explicit(store: &impl SecretStore) -> Result<(), String> {
    store.retry_denied_access(LAST_USER)?;
    erase(store, &[], &[])
}

/// Erases each item holding credentials, whichever account and app version
/// saved it, and the pointer's account even when the store cannot list its
/// items. `known` adds accounts the app saved or remembers using on this
/// device, for a store that cannot list its items (Windows); it can name only
/// an item holding credentials. `spared` were saved after the erase was asked
/// for, the latest last, and stay. Every account is tried after one fails;
/// one that survives is found again by the next erase, and the pointer stays
/// while the entry it names survives. macOS may report an old-copy cleanup
/// failure after it already erased the entry itself; the pointer then goes too.
fn erase(store: &impl SecretStore, known: &[String], spared: &[String]) -> Result<(), String> {
    let keep = |jid: &str| spared.iter().any(|kept| kept == jid);
    let pointer = store.get(LAST_USER);
    let listing = store.names();
    let mut accounts: BTreeSet<String> = match &listing {
        Ok(names) => names.iter().cloned().collect(),
        Err(_) => BTreeSet::new(),
    };
    accounts.extend(known.iter().cloned());
    accounts.retain(|name| holds_credentials(name));
    if let Ok(Some(jid)) = &pointer {
        accounts.insert(jid.clone());
    }
    accounts.retain(|jid| !keep(jid));
    let mut first_error = listing.err();
    let mut failed = BTreeSet::new();
    for jid in &accounts {
        if let Err(error) = store.delete(jid) {
            failed.insert(jid.clone());
            first_error.get_or_insert(error);
        }
    }
    match pointer {
        Ok(Some(jid)) => {
            let entry_survives = keep(&jid) || (failed.contains(&jid) && !matches!(store.get(&jid), Ok(None)));
            if !entry_survives {
                if let Err(error) = store.delete(LAST_USER) {
                    first_error.get_or_insert(error);
                }
            }
        }
        Ok(None) => {}
        // An unreadable pointer (on Linux, duplicate items that keyring
        // refuses to read as ambiguous) must not stop the erase. It goes, and
        // the latest sign-in saved after the erase was asked for names itself
        // again, so the next launch still loads it.
        Err(_) => {
            let replaced = store.delete(LAST_USER).and_then(|()| match spared.last() {
                Some(jid) => store.set(LAST_USER, jid),
                None => Ok(()),
            });
            if let Err(error) = replaced {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}

/// Orders every save and erase of saved sign-ins in one place, and keeps
/// what resuming them needs in a file, so neither a page reload nor an app
/// restart lets a logout leave a password saved before it, or erase one
/// saved after it.
///
/// Each change takes its place when its command reaches the app (a
/// [`Ticket`]), before it waits for the store: a save left running by a
/// reload or a deadline cannot land after a later logout, and an erase spares
/// the sign-ins saved after it. Recording an erase touches no store, so
/// logout can record it before the page goes, and every later caller resumes
/// that same erase instead of asking a newer one.
pub struct Coordinator {
    /// Held across each change to the store, so a save and an erase never
    /// interleave; recording an erase does not wait for it.
    store: Mutex<()>,
    state: Mutex<State>,
    file: OnceLock<PathBuf>,
}

/// The place of a change, taken when its command reaches the app.
#[derive(Clone, Copy)]
pub struct Ticket(u64);

struct State {
    /// The latest ticket handed out in this launch.
    next: u64,
    /// The ticket of the latest erase recorded in this launch.
    erased_at: u64,
    /// The ticket of each account's latest save in this launch.
    saved_at: BTreeMap<String, u64>,
    kept: Kept,
}

/// What the file keeps across restarts: no password, only account names.
#[derive(Default, Serialize, Deserialize)]
struct Kept {
    /// Accounts this app saved a sign-in for, as spelled when saved, until an
    /// erase removes it: a store that lists nothing (Windows) is erased by
    /// these exact names.
    #[serde(default)]
    saved: BTreeSet<String>,
    /// The erase asked for and not yet confirmed.
    #[serde(default)]
    erase: Option<PendingErase>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct PendingErase {
    /// Full wipe: macOS retries a refusal of its combined item once.
    explicit: bool,
    /// The accounts the device remembered when the erase was asked for.
    accounts: BTreeSet<String>,
    /// Saved after the erase was asked for, the latest last: the erase keeps them.
    spared: Vec<String>,
    /// 0 for an erase recorded in an earlier launch, before every ticket of this one.
    #[serde(skip)]
    ticket: u64,
}

pub static COORDINATOR: Coordinator = Coordinator::new();

pub const COORDINATOR_FILE_NAME: &str = "credential-changes.json";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // The order stays valid after a panic in another change.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Default for Coordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl Coordinator {
    pub const fn new() -> Self {
        Self {
            store: Mutex::new(()),
            state: Mutex::new(State { next: 0, erased_at: 0, saved_at: BTreeMap::new(), kept: Kept { saved: BTreeSet::new(), erase: None } }),
            file: OnceLock::new(),
        }
    }

    /// Keeps the state in `path` from now on, resuming what it holds. Called
    /// once, at setup, before any credential command.
    pub fn keep_in(&self, path: PathBuf) {
        let kept = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                // It may have held an erase: assume one, which the next erase
                // request runs, rather than leave a password a logout meant to remove.
                tracing::error!("Credential changes file unreadable ({error}); assuming an erase is pending");
                Kept { saved: BTreeSet::new(), erase: Some(PendingErase::default()) }
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Kept::default(),
            Err(error) => {
                tracing::error!("Credential changes file unreadable ({error}); assuming an erase is pending");
                Kept { saved: BTreeSet::new(), erase: Some(PendingErase::default()) }
            }
        };
        lock(&self.state).kept = kept;
        if self.file.set(path).is_err() {
            tracing::error!("Credential changes file set twice; keeping the first");
        }
    }

    /// Writes the kept state. Memory moves even when the file cannot be
    /// written: the change still holds in this launch, and only a restart
    /// loses it.
    fn persist(&self, state: &State) -> Result<(), String> {
        let Some(path) = self.file.get() else {
            return Ok(());
        };
        let result = (|| {
            let bytes = serde_json::to_vec(&state.kept).map_err(|e| e.to_string())?;
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(|e| format!("create dir: {e}"))?;
            }
            let staged = path.with_extension("json.tmp");
            let mut file = std::fs::File::create(&staged).map_err(|e| format!("create: {e}"))?;
            file.write_all(&bytes).map_err(|e| format!("write: {e}"))?;
            file.sync_all().map_err(|e| format!("sync: {e}"))?;
            std::fs::rename(&staged, path).map_err(|e| format!("rename: {e}"))
        })();
        result.map_err(|error| {
            tracing::error!("Credential changes file not written: {error}");
            format!("Credential changes could not be kept: {error}")
        })
    }

    /// The place of a change whose command just reached the app.
    pub fn ticket(&self) -> Ticket {
        let mut state = lock(&self.state);
        state.next += 1;
        Ticket(state.next)
    }

    /// Saves, unless an erase, or a save of the same account, that took a
    /// later place already ran or was recorded: then it writes nothing and
    /// answers false. A save that an erase recorded while it wrote answers
    /// false too, since that erase removes it. Behind another account's later
    /// save, it leaves `last_user` there.
    pub fn save(&self, store: &impl SecretStore, credentials: &StoredCredentials, ticket: Ticket) -> Result<bool, String> {
        let Ticket(at) = ticket;
        let _store = lock(&self.store);
        let latest = {
            let state = lock(&self.state);
            let superseded = state.saved_at.get(&credentials.jid).is_some_and(|&saved| saved > at);
            if at < state.erased_at || superseded {
                return Ok(false);
            }
            state.saved_at.values().all(|&saved| saved < at)
        };
        // Counted only once written: a save that failed left the older
        // password there, which an erase asked for before it must not spare.
        write_entry(store, credentials)?;
        // The pointer this save replaces names the sign-in before it as
        // spelled when saved, maybe by an earlier version: a store that lists
        // nothing (Windows) finds it only by that spelling.
        let replaced = if latest { store.get(LAST_USER).ok().flatten() } else { None };
        let (stands, kept) = {
            let mut state = lock(&self.state);
            state.saved_at.insert(credentials.jid.clone(), at);
            state.kept.saved.insert(credentials.jid.clone());
            state.kept.saved.extend(replaced.filter(|jid| holds_credentials(jid)));
            if let Some(erase) = state.kept.erase.as_mut().filter(|erase| erase.ticket < at) {
                erase.spared.retain(|jid| jid != &credentials.jid);
                erase.spared.push(credentials.jid.clone());
            }
            (at > state.erased_at, self.persist(&state))
        };
        if latest && stands {
            store.set(LAST_USER, &credentials.jid)?;
        }
        kept.map(|()| stands)
    }

    /// Records an erase of every saved sign-in, later than every change
    /// before it, without touching the store. An erase still pending gains
    /// these accounts and this place, and stays explicit once asked so.
    pub fn record_erase(&self, explicit: bool, accounts: &[String]) -> Result<(), String> {
        let mut state = lock(&self.state);
        state.next += 1;
        let at = state.next;
        state.erased_at = at;
        let erase = state.kept.erase.get_or_insert_with(PendingErase::default);
        erase.explicit |= explicit;
        erase.accounts.extend(accounts.iter().filter(|account| holds_credentials(account)).cloned());
        erase.spared.clear();
        erase.ticket = at;
        self.persist(&state)
    }

    /// Runs the pending erase, if any; without one it touches no store. It
    /// stays pending until it succeeds, and one recorded while it ran stays
    /// for its own caller.
    pub fn erase(&self, store: &impl SecretStore) -> Result<(), String> {
        let _store = lock(&self.store);
        let (pending, known, spared) = {
            let state = lock(&self.state);
            let Some(pending) = state.kept.erase.clone() else {
                return Ok(());
            };
            let known: Vec<String> = pending.accounts.iter().chain(&state.kept.saved).cloned().collect();
            // Saves of this launch can write out of ticket order; the erase
            // reads the latest last. Earlier launches' saves come first, as kept.
            let mut spared = pending.spared.clone();
            spared.sort_by_key(|jid| state.saved_at.get(jid).copied().unwrap_or(0));
            (pending, known, spared)
        };
        #[cfg(any(target_os = "macos", test))]
        if pending.explicit {
            store.retry_denied_access(LAST_USER)?;
        }
        let erased = erase(store, &known, &spared);
        let mut state = lock(&self.state);
        if erased.is_err() || state.kept.erase.as_ref().is_none_or(|still| still.ticket != pending.ticket) {
            return erased;
        }
        state.kept.erase = None;
        state.kept.saved.retain(|jid| pending.spared.contains(jid));
        self.persist(&state)
    }

    /// Loads the latest sign-in once any pending erase has run: after a
    /// restart that came before a logout's erase, the password it removes
    /// is never loaded.
    pub fn load(&self, store: &impl SecretStore) -> Result<Option<StoredCredentials>, String> {
        self.erase(store)?;
        load(store)
    }
}

/// The secrets, other than credentials, that the app keeps per account.
#[cfg(any(target_os = "ios", test))]
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SecretKind {
    /// An XEP-0484 FAST token, as the JSON the app stores.
    FastToken,
}

/// The keychain account of an account's secret. The JID comes from the
/// webview, so anything but a bare JID is refused rather than allowed to
/// name another item.
#[cfg(any(target_os = "ios", test))]
pub fn secret_account(kind: SecretKind, jid: &str) -> Result<String, String> {
    let valid = !jid.is_empty()
        && jid.len() <= 3071
        && jid.contains('@')
        && !jid.contains('/')
        && !jid.chars().any(|c| c.is_whitespace() || c.is_control());
    if !valid {
        return Err("Expected a bare JID".to_string());
    }
    let prefix = match kind {
        SecretKind::FastToken => "fast-token",
    };
    Ok(format!("{prefix}:{jid}"))
}

#[cfg(target_os = "ios")]
pub mod commands {
    use super::{secret_account, SecretKind, SecretStore, StoredCredentials, COORDINATOR};
    use crate::ios_keychain::IosKeychain;

    async fn blocking<T: Send + 'static>(
        operation: &'static str,
        task: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let result = tokio::task::spawn_blocking(task)
            .await
            .map_err(|e| format!("Keychain task panicked: {e}"))?;
        if let Err(e) = &result {
            tracing::error!("Keychain: {operation} failed: {e}");
        }
        result
    }

    #[tauri::command]
    pub async fn save_credentials(jid: String, password: String, server: Option<String>) -> Result<bool, String> {
        let ticket = COORDINATOR.ticket();
        blocking("save", move || {
            COORDINATOR.save(&IosKeychain, &StoredCredentials { jid, password, server }, ticket)
        })
        .await
    }

    #[tauri::command]
    pub async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
        blocking("read", || COORDINATOR.load(&IosKeychain)).await
    }

    #[tauri::command]
    pub async fn record_credential_erase(explicit: bool, accounts: Vec<String>) -> Result<(), String> {
        COORDINATOR.record_erase(explicit, &accounts)
    }

    #[tauri::command]
    pub async fn delete_credentials() -> Result<(), String> {
        blocking("delete", || COORDINATOR.erase(&IosKeychain)).await
    }

    #[tauri::command]
    pub async fn get_secret(kind: SecretKind, jid: String) -> Result<Option<String>, String> {
        let account = secret_account(kind, &jid)?;
        blocking("read secret", move || IosKeychain.get(&account)).await
    }

    #[tauri::command]
    pub async fn set_secret(kind: SecretKind, jid: String, secret: String) -> Result<(), String> {
        let account = secret_account(kind, &jid)?;
        blocking("save secret", move || IosKeychain.set(&account, &secret)).await
    }

    #[tauri::command]
    pub async fn delete_secret(kind: SecretKind, jid: String) -> Result<(), String> {
        let account = secret_account(kind, &jid)?;
        blocking("delete secret", move || IosKeychain.delete(&account)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    #[derive(Default)]
    struct FakeStore {
        items: RefCell<HashMap<String, String>>,
        failing_delete: Option<&'static str>,
        failing_set: Option<&'static str>,
        unlisted: bool,
    }

    impl SecretStore for FakeStore {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            Ok(self.items.borrow().get(account).cloned())
        }
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            if self.failing_set == Some(account) {
                return Err("denied".to_string());
            }
            self.items
                .borrow_mut()
                .insert(account.to_string(), secret.to_string());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            if self.failing_delete == Some(account) {
                return Err("denied".to_string());
            }
            self.items.borrow_mut().remove(account);
            Ok(())
        }
        fn names(&self) -> Result<Vec<String>, String> {
            if self.unlisted {
                return Err("listing refused".to_string());
            }
            Ok(self.items.borrow().keys().cloned().collect())
        }
    }

    fn left(store: &FakeStore) -> Vec<String> {
        let mut names: Vec<_> = store.items.borrow().keys().cloned().collect();
        names.sort_unstable();
        names
    }

    fn alice() -> StoredCredentials {
        StoredCredentials {
            jid: "alice@example.com".to_string(),
            password: "secret".to_string(),
            server: Some("xmpp.example.com".to_string()),
        }
    }

    #[test]
    fn loads_the_saved_credentials_of_the_last_user() {
        let store = FakeStore::default();
        save(&store, &alice()).unwrap();
        save(
            &store,
            &StoredCredentials {
                jid: "bob@example.com".to_string(),
                password: "other".to_string(),
                server: None,
            },
        )
        .unwrap();

        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    #[test]
    fn uses_the_desktop_item_layout() {
        let store = FakeStore::default();
        save(&store, &alice()).unwrap();

        let items = store.items.borrow();
        assert_eq!(items.get("last_user").map(String::as_str), Some("alice@example.com"));
        let json: serde_json::Value = serde_json::from_str(&items["alice@example.com"]).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"jid": "alice@example.com", "password": "secret", "server": "xmpp.example.com"})
        );
    }

    #[test]
    fn loads_nothing_from_an_empty_keychain_or_a_dangling_last_user() {
        let store = FakeStore::default();
        assert_eq!(load(&store).unwrap(), None);

        store.set("last_user", "ghost@example.com").unwrap();
        assert_eq!(load(&store).unwrap(), None);
    }

    #[test]
    fn delete_removes_every_item() {
        let store = FakeStore::default();
        save(&store, &alice()).unwrap();

        delete(&store).unwrap();

        assert!(store.items.borrow().is_empty());
        assert_eq!(load(&store).unwrap(), None);
    }

    #[test]
    fn names_a_secret_after_its_kind_and_account() {
        assert_eq!(
            secret_account(SecretKind::FastToken, "alice@example.com").unwrap(),
            "fast-token:alice@example.com"
        );
    }

    #[test]
    fn refuses_a_secret_for_anything_but_a_bare_jid() {
        for jid in ["", "last_user", "alice@example.com/phone", "alice@example.com\n", "a b@example.com"] {
            assert!(secret_account(SecretKind::FastToken, jid).is_err(), "{jid:?}");
        }
    }

    #[test]
    fn delete_keeps_last_user_when_the_credentials_survive() {
        let store = FakeStore {
            failing_delete: Some("alice@example.com"),
            ..FakeStore::default()
        };
        save(&store, &alice()).unwrap();

        assert!(delete(&store).is_err());
        assert_eq!(
            store.items.borrow().get("last_user").map(String::as_str),
            Some("alice@example.com")
        );
    }
    // FLM-79 S1: macOS finishes pointer cleanup after bundled credential erasure.
    #[test]
    fn macos_finishes_pointer_cleanup_before_reporting_old_copy_error() {
        struct ErasedThenRefused(FakeStore);
        impl SecretStore for ErasedThenRefused {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.0.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.0.set(a, v)
            }
            fn names(&self) -> Result<Vec<String>, String> {
                self.0.names()
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.0.delete(a)?;
                if a == "alice@example.com" {
                    Err("old copy refused".into())
                } else {
                    Ok(())
                }
            }
        }
        let store = ErasedThenRefused(FakeStore::default());
        save(&store, &alice()).unwrap();
        assert_eq!(delete(&store).unwrap_err(), "old copy refused");
        assert!(store.get(LAST_USER).unwrap().is_none());
        assert!(store.get("alice@example.com").unwrap().is_none());
        let store = FakeStore {
            failing_delete: Some("alice@example.com"),
            ..FakeStore::default()
        };
        save(&store, &alice()).unwrap();
        assert!(delete(&store).is_err());
        assert!(
            store.get(LAST_USER).unwrap().is_some(),
            "keep the pointer when bundled erasure itself failed"
        );
    }

    fn bob() -> StoredCredentials {
        StoredCredentials {
            jid: "bob@example.com".to_string(),
            password: "other".to_string(),
            server: None,
        }
    }

    // FLM-2197: switching between remembered accounts left the earlier
    // account's password where no logout could erase it.
    #[test]
    fn erases_an_earlier_account_left_by_a_switch() {
        let store = FakeStore::default();
        save(&store, &alice()).unwrap();
        save(&store, &bob()).unwrap();

        delete(&store).unwrap();

        assert!(store.items.borrow().is_empty(), "{:?}", store.items.borrow());
    }

    // FLM-2197: passwords an earlier version saved stay after the update; a
    // switch it made left the earlier account where no pointer names it.
    #[test]
    fn erases_sign_ins_an_earlier_version_left() {
        let store = FakeStore::default();
        store
            .set(
                "alice@example.com",
                r#"{"jid":"alice@example.com","password":"secret","server":"xmpp.example.com"}"#,
            )
            .unwrap();
        store
            .set("bob@example.com", r#"{"jid":"bob@example.com","password":"other","server":null}"#)
            .unwrap();
        store.set("last_user", "bob@example.com").unwrap();

        delete(&store).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197: logout erases sign-ins only; the other secrets kept under the
    // same keychain service belong to their own features.
    #[test]
    fn keeps_the_other_secrets_beside_the_sign_ins() {
        let store = FakeStore::default();
        for other in [
            "fast-token:alice@example.com",
            "openpgp_passphrase:alice@example.com",
            "e2ee-store-v1:0b5c3e1d",
            "mcp-token",
        ] {
            store.set(other, "kept").unwrap();
        }
        save(&store, &alice()).unwrap();
        save(&store, &bob()).unwrap();

        delete(&store).unwrap();

        assert_eq!(
            left(&store),
            ["e2ee-store-v1:0b5c3e1d", "fast-token:alice@example.com", "mcp-token", "openpgp_passphrase:alice@example.com"]
        );
    }

    // FLM-2197: an account whose erase failed must stay findable, or the
    // retry that the next logout makes could not reach it.
    #[test]
    fn finds_a_failed_account_again_at_the_next_erase() {
        let mut store = FakeStore {
            failing_delete: Some("alice@example.com"),
            ..FakeStore::default()
        };
        save(&store, &alice()).unwrap();
        save(&store, &bob()).unwrap();

        assert_eq!(delete(&store).unwrap_err(), "denied");
        assert_eq!(left(&store), ["alice@example.com"]);

        store.failing_delete = None;
        delete(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197: a store that cannot list its items still loses the sign-in
    // the pointer names, and the erase reports what it could not do.
    #[test]
    fn erases_the_latest_sign_in_when_the_store_cannot_list() {
        let store = FakeStore {
            unlisted: true,
            ..FakeStore::default()
        };
        save(&store, &alice()).unwrap();

        assert_eq!(delete(&store).unwrap_err(), "listing refused");
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    /// A store that offers no listing of this app's items, as on Windows.
    struct Unlisted(FakeStore);
    impl SecretStore for Unlisted {
        fn get(&self, a: &str) -> Result<Option<String>, String> {
            self.0.get(a)
        }
        fn set(&self, a: &str, v: &str) -> Result<(), String> {
            self.0.set(a, v)
        }
        fn delete(&self, a: &str) -> Result<(), String> {
            self.0.delete(a)
        }
    }

    fn saved(coordinator: &Coordinator, store: &impl SecretStore, credentials: &StoredCredentials) -> bool {
        let ticket = coordinator.ticket();
        coordinator.save(store, credentials, ticket).unwrap()
    }

    /// A coordinator file in a folder of its own, removed afterwards.
    struct Scratch(PathBuf);
    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("fluux-credentials-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }
        fn file(&self) -> PathBuf {
            self.0.join(COORDINATOR_FILE_NAME)
        }
        fn launch(&self) -> Coordinator {
            let coordinator = Coordinator::new();
            coordinator.keep_in(self.file());
            coordinator
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // FLM-2197: Windows lists no items of this app alone. The accounts the
    // app remembers using on the device reach the sign-in a switch left
    // behind, and they can name no other secret.
    #[test]
    fn erases_the_accounts_the_app_remembers_when_the_store_offers_no_listing() {
        let store = Unlisted(FakeStore::default());
        store.set("fast-token:alice@example.com", "kept").unwrap();
        save(&store, &alice()).unwrap();
        save(&store, &bob()).unwrap();
        let coordinator = Coordinator::new();

        coordinator.record_erase(false, &["alice@example.com", "fast-token:alice@example.com", "last_user"].map(String::from)).unwrap();
        coordinator.erase(&store).unwrap();

        assert_eq!(left(&store.0), ["fast-token:alice@example.com"]);
    }

    // FLM-2197 review: Windows finds an item only by the exact spelling it
    // was saved under, and the device's own record of accounts may hold
    // another spelling of an internationalized address. A switch's save
    // still writing when the logout is recorded leaves its entry where no
    // pointer names it; the app keeps its spelling, across a restart.
    #[test]
    fn erases_a_sign_in_saved_during_the_logout_by_its_exact_spelling_after_a_restart() {
        struct LogoutDuringWrite<'a> {
            store: FakeStore,
            logout: &'a Coordinator,
            during: &'static str,
        }
        impl SecretStore for LogoutDuringWrite<'_> {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                if a == self.during {
                    self.logout.record_erase(false, &["alex@xn--bcher-kva.example".to_string()]).unwrap();
                }
                self.store.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.store.delete(a)
            }
        }
        let scratch = Scratch::new("exact-spelling");
        let first = scratch.launch();
        let store = LogoutDuringWrite { store: FakeStore::default(), logout: &first, during: "alex@bücher.example" };
        assert!(saved(&first, &store, &bob()));
        let idn = StoredCredentials { jid: "alex@bücher.example".to_string(), ..alice() };
        assert!(!saved(&first, &store, &idn));
        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
        let store = Unlisted(store.store);
        drop(first);

        scratch.launch().erase(&store).unwrap();

        assert!(left(&store.0).is_empty(), "{:?}", left(&store.0));
    }

    // FLM-2197 review: an earlier version saved A under an internationalized
    // spelling; this version's switch to B replaces the pointer that named
    // it, and the device's record holds only another spelling.
    #[test]
    fn erases_the_sign_in_a_switch_replaced_by_the_spelling_its_pointer_held() {
        let scratch = Scratch::new("replaced-pointer");
        let store = Unlisted(FakeStore::default());
        save(&store, &StoredCredentials { jid: "alex@bücher.example".to_string(), ..alice() }).unwrap();
        let first = scratch.launch();
        assert!(saved(&first, &store, &bob()));
        first.record_erase(false, &["alex@xn--bcher-kva.example".to_string()]).unwrap();
        drop(first);

        scratch.launch().erase(&store).unwrap();

        assert!(left(&store.0).is_empty(), "{:?}", left(&store.0));
    }

    // FLM-2197: a save asked for before a logout, arriving after the logout's
    // erase ran (a reload or a deadline left it behind), writes nothing.
    #[test]
    fn drops_a_save_asked_for_before_an_erase_that_already_ran() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let before = coordinator.ticket();
        coordinator.record_erase(false, &[]).unwrap();
        coordinator.erase(&store).unwrap();

        assert!(!coordinator.save(&store, &alice(), before).unwrap());

        assert!(left(&store).is_empty(), "{:?}", left(&store));
        assert!(saved(&coordinator, &store, &bob()));
        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197: A saved, logout, B saved: whatever order the saves and the
    // erase reach the store in, A is erased and B stays the remembered
    // sign-in. The logout records its erase when asked; its run comes later.
    #[test]
    fn applies_saves_and_erases_in_the_order_they_were_asked_for() {
        let events = ["save A", "record", "save B", "erase"];
        let mut orders = Vec::new();
        for a in 0..4 {
            for b in 0..4 {
                for c in 0..4 {
                    for d in 0..4 {
                        let order = [events[a], events[b], events[c], events[d]];
                        let at = |event: &str| order.iter().position(|e| *e == event).unwrap();
                        let distinct = [a, b, c, d].iter().collect::<BTreeSet<_>>().len() == 4;
                        // B is asked for after the logout, and the erase runs after it is recorded.
                        if distinct && at("record") < at("save B") && at("record") < at("erase") {
                            orders.push(order);
                        }
                    }
                }
            }
        }
        assert_eq!(orders.len(), 8);
        for order in orders {
            let coordinator = Coordinator::new();
            let store = FakeStore::default();
            let save_a = coordinator.ticket();
            for event in order {
                match event {
                    "save A" => {
                        coordinator.save(&store, &alice(), save_a).unwrap();
                    }
                    "record" => coordinator.record_erase(false, &[]).unwrap(),
                    "save B" => assert!(saved(&coordinator, &store, &bob()), "{order:?}"),
                    _ => coordinator.erase(&store).unwrap(),
                }
            }
            assert_eq!(left(&store), ["bob@example.com", "last_user"], "{order:?}");
            assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com", "{order:?}");
        }
    }

    // FLM-2197 review: a logout recorded before a restart, whose erase had
    // not run yet, still erases before anything loads the password.
    #[test]
    fn runs_a_logout_erase_left_pending_by_a_restart_before_loading() {
        let scratch = Scratch::new("pending-erase");
        let store = FakeStore::default();
        let first = scratch.launch();
        assert!(saved(&first, &store, &alice()));
        first.record_erase(false, &[]).unwrap();
        drop(first);

        assert_eq!(scratch.launch().load(&store).unwrap(), None);
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a sign-in saved after the logout, before or after the
    // restart that left its erase pending, stays and stays remembered.
    #[test]
    fn keeps_a_sign_in_saved_after_the_logout_across_a_restart() {
        for saved_before_restart in [true, false] {
            let scratch = Scratch::new("spared-save");
            let store = FakeStore::default();
            let first = scratch.launch();
            assert!(saved(&first, &store, &alice()));
            first.record_erase(false, &[]).unwrap();
            if saved_before_restart {
                assert!(saved(&first, &store, &bob()));
            }
            drop(first);

            let second = scratch.launch();
            if !saved_before_restart {
                assert!(saved(&second, &store, &bob()));
            }
            assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com", "{saved_before_restart}");
            assert_eq!(left(&store), ["bob@example.com", "last_user"], "{saved_before_restart}");
        }
    }

    // FLM-2197: an erase that fails stays pending, through a restart, until
    // one succeeds.
    #[test]
    fn keeps_an_erase_pending_until_it_succeeds() {
        let scratch = Scratch::new("failed-erase");
        let mut store = FakeStore { failing_delete: Some("alice@example.com"), ..FakeStore::default() };
        let first = scratch.launch();
        assert!(saved(&first, &store, &alice()));
        first.record_erase(false, &[]).unwrap();
        assert_eq!(first.erase(&store).unwrap_err(), "denied");
        drop(first);

        store.failing_delete = None;
        scratch.launch().erase(&store).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a clear-data logout's erase may retry a read macOS
    // refused, and an ordinary logout's may not. Each keeps its mode through
    // a restart before it runs, and a later ordinary logout leaves it explicit.
    #[test]
    fn keeps_a_full_wipe_explicit_across_a_restart() {
        struct Retries {
            store: FakeStore,
            retried: RefCell<Vec<String>>,
        }
        impl SecretStore for Retries {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.store.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.store.delete(a)
            }
            fn names(&self) -> Result<Vec<String>, String> {
                self.store.names()
            }
            fn retry_denied_access(&self, account: &str) -> Result<(), String> {
                self.retried.borrow_mut().push(account.into());
                Ok(())
            }
        }
        for (explicit, retried) in [(true, vec![LAST_USER.to_string()]), (false, vec![])] {
            let scratch = Scratch::new("explicit-erase");
            let store = Retries { store: FakeStore::default(), retried: RefCell::default() };
            let first = scratch.launch();
            assert!(saved(&first, &store, &alice()));
            first.record_erase(explicit, &[]).unwrap();
            first.record_erase(false, &[]).unwrap();
            drop(first);

            scratch.launch().erase(&store).unwrap();

            assert_eq!(*store.retried.borrow(), retried, "{explicit}");
            assert!(left(&store.store).is_empty(), "{explicit}: {:?}", left(&store.store));
        }
    }

    // FLM-2197: a file that cannot be read may have held an erase; the app
    // assumes one rather than load a password a logout meant to remove.
    #[test]
    fn assumes_an_erase_when_its_file_is_unreadable() {
        let scratch = Scratch::new("unreadable");
        let store = FakeStore::default();
        save(&store, &alice()).unwrap();
        std::fs::create_dir_all(&scratch.0).unwrap();
        std::fs::write(scratch.file(), b"{\"erase\":").unwrap();

        assert_eq!(scratch.launch().load(&store).unwrap(), None);
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197: without a pending erase, an erase asks nothing of the store,
    // so a logout with nothing saved shows no macOS authorization prompt.
    #[test]
    fn touches_no_store_when_no_erase_is_pending() {
        struct Untouchable;
        impl SecretStore for Untouchable {
            fn get(&self, _: &str) -> Result<Option<String>, String> {
                panic!("read")
            }
            fn set(&self, _: &str, _: &str) -> Result<(), String> {
                panic!("write")
            }
            fn delete(&self, _: &str) -> Result<(), String> {
                panic!("delete")
            }
        }
        let coordinator = Coordinator::new();
        coordinator.erase(&Untouchable).unwrap();

        coordinator.record_erase(false, &[]).unwrap();
        coordinator.erase(&FakeStore::default()).unwrap();
        coordinator.erase(&Untouchable).unwrap();
    }

    // FLM-2197 review: on Linux, duplicate pointer items make the pointer
    // unreadable (keyring answers Ambiguous). The erase still reaches every
    // older sign-in, and the one saved after the logout is remembered again.
    #[test]
    fn erases_despite_a_duplicated_pointer_and_keeps_the_next_sign_in() {
        struct Duplicated {
            store: FakeStore,
            duplicated: std::cell::Cell<bool>,
        }
        impl SecretStore for Duplicated {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                if a == LAST_USER && self.duplicated.get() {
                    return Err("ambiguous".into());
                }
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.store.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                if a == LAST_USER {
                    self.duplicated.set(false);
                }
                self.store.delete(a)
            }
            fn names(&self) -> Result<Vec<String>, String> {
                self.store.names()
            }
        }
        for save_after_logout in [false, true] {
            let store = Duplicated { store: FakeStore::default(), duplicated: false.into() };
            let coordinator = Coordinator::new();
            assert!(saved(&coordinator, &store, &alice()));
            coordinator.record_erase(false, &[]).unwrap();
            if save_after_logout {
                assert!(saved(&coordinator, &store, &bob()));
            }
            store.duplicated.set(true);

            coordinator.erase(&store).unwrap();

            if save_after_logout {
                assert_eq!(left(&store.store), ["bob@example.com", "last_user"]);
                assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
            } else {
                assert!(left(&store.store).is_empty(), "{:?}", left(&store.store));
            }
        }
    }

    // FLM-2197: a password changed while the sign-in's own save still runs
    // must land last (ChangePasswordModal), whichever save arrives first.
    #[test]
    fn keeps_the_newer_password_of_an_account_saved_twice() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let sign_in = coordinator.ticket();
        let changed = StoredCredentials { password: "changed".to_string(), ..alice() };

        assert!(saved(&coordinator, &store, &changed));
        assert!(!coordinator.save(&store, &alice(), sign_in).unwrap());

        assert_eq!(load(&store).unwrap().unwrap().password, "changed");
    }

    // FLM-2197: a newer save that fails keeps the older password in place,
    // so a logout asked for before that save still erases it.
    #[test]
    fn erases_an_older_password_a_failed_save_left_in_place() {
        let coordinator = Coordinator::new();
        let mut store = FakeStore::default();
        assert!(saved(&coordinator, &store, &alice()));
        coordinator.record_erase(false, &[]).unwrap();
        store.failing_set = Some("alice@example.com");
        let changed = StoredCredentials { password: "changed".to_string(), ..alice() };
        let ticket = coordinator.ticket();
        assert!(coordinator.save(&store, &changed, ticket).is_err());

        coordinator.erase(&store).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197: a full wipe after a logout whose erase is still pending is
    // an erase of its own: it removes the sign-in saved between the two.
    #[test]
    fn a_later_erase_removes_a_sign_in_an_earlier_erase_spared() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        assert!(saved(&coordinator, &store, &alice()));
        coordinator.record_erase(false, &[]).unwrap();
        assert!(saved(&coordinator, &store, &bob()));

        coordinator.record_erase(true, &[]).unwrap();
        coordinator.erase(&store).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197: a full wipe applies the same order as a logout.
    #[test]
    fn explicit_erase_applies_the_same_order() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let before = coordinator.ticket();
        coordinator.record_erase(true, &[]).unwrap();
        assert!(saved(&coordinator, &store, &bob()));

        coordinator.erase(&store).unwrap();
        assert!(!coordinator.save(&store, &alice(), before).unwrap());

        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
    }
}
