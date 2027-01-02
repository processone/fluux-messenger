//! XMPP credentials and iOS session secrets, over a logical secret store.
//!
//! Credentials use a logical JSON entry under the JID and a `last_user`
//! pointer. macOS packs these entries into one item; iOS, Windows and Linux
//! keep separate keychain items.
//! An iOS session secret is an item under `<kind>:<bare JID>`.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Mutex, MutexGuard, PoisonError};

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
    /// Windows: erases the sign-ins an earlier version left for accounts
    /// nothing names, which only a listing of every app's credentials finds,
    /// until one such sweep succeeds on this PC. Only the first run of an
    /// erase a logout or a sign-in with Remember me unticked recorded sweeps.
    /// The other stores list their own items in `names`.
    fn sweep_earlier(&self) -> Result<(), String> {
        Ok(())
    }
    /// Whether `names` lists this app's items. A store that cannot (Windows)
    /// finds an entry only by the exact name a pointer or the webview holds,
    /// apart from what its sweep finds.
    fn lists_items(&self) -> bool {
        false
    }
    /// Whether two account names reach the same item of this store. A store
    /// whose names match in ways this app cannot reproduce (Windows) asks
    /// itself, and an error leaves both items in place.
    fn same_item(&self, a: &str, b: &str) -> Result<bool, String> {
        Ok(a == b)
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
    /// Whether what this launch cached is still the latest saved version, so it
    /// may be laid over data another process wrote since. Never asks the OS.
    fn verify_cached_current(&self) -> Result<(), String> {
        Ok(())
    }
}

/// Whether an item holds credentials: it is named by a bare JID. The other
/// secrets kept beside them are named `<kind>:<JID>` or carry no JID, and an
/// XMPP local part cannot contain ':' (RFC 7622), so none of them matches.
pub(crate) fn holds_credentials(name: &str) -> bool {
    name.split_once('@').is_some_and(|(local, domain)| {
        !local.is_empty() && !local.contains(':') && !domain.is_empty() && !domain.contains('/')
    })
}

fn write(store: &impl SecretStore, credentials: &StoredCredentials) -> Result<(), String> {
    let json = serde_json::to_string(credentials)
        .map_err(|e| format!("Failed to serialize credentials: {e}"))?;
    store.set(&credentials.jid, &json)?;
    store.set(LAST_USER, &credentials.jid)
}

/// Saves outside `COORDINATOR`, for a fixture that sets up a store.
#[cfg(test)]
pub fn save(store: &impl SecretStore, credentials: &StoredCredentials) -> Result<(), String> {
    write(store, credentials)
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
    erase(store, &[])
}

/// An explicit `Coordinator::erase` outside `COORDINATOR`, for a fixture.
#[cfg(test)]
pub fn delete_explicit(store: &impl SecretStore) -> Result<(), String> {
    store.retry_denied_access(LAST_USER)?;
    erase(store, &[])
}

/// Erases each item holding credentials, whichever account and app version
/// saved it, and the pointer's account even when the store cannot list its
/// items. `known` adds accounts the app remembers using on this device, for a
/// store that cannot list its items (Windows); it can name only an item
/// holding credentials. Every account is tried after one fails; one that
/// survives is found again by the next erase. macOS may report an old-copy
/// cleanup failure after it already erased the entry itself.
fn erase(store: &impl SecretStore, known: &[String]) -> Result<(), String> {
    let pointer = store.get(LAST_USER);
    let listing = store.names();
    let pointer_listed = lists_pointer(&listing);
    let mut accounts: BTreeSet<String> = match &listing {
        Ok(names) => names.iter().cloned().collect(),
        Err(_) => BTreeSet::new(),
    };
    accounts.extend(known.iter().cloned());
    accounts.retain(|name| holds_credentials(name));
    accounts.extend(pointer.as_ref().ok().and_then(Option::as_ref).cloned());
    let mut first_error = listing.err();
    if let (Err(error), false) = (&pointer, pointer_listed) {
        first_error.get_or_insert(error.clone());
    }
    let mut failed = BTreeSet::new();
    for jid in &accounts {
        if let Err(error) = store.delete(jid) {
            failed.insert(jid);
            first_error.get_or_insert(error);
        }
    }
    let pointer_stays = match &pointer {
        Ok(Some(jid)) => failed.contains(jid) && !matches!(store.get(jid), Ok(None)),
        // macOS reads only its current layout but lists a pointer an earlier
        // release left, or an old copy of it, which then goes too.
        Ok(None) => !pointer_listed,
        // An unreadable pointer (on Linux, duplicate items that keyring
        // refuses to read as ambiguous) must not stop the erase: it goes too,
        // where the listing finds every entry it could name.
        Err(_) => !pointer_listed,
    };
    if !pointer_stays {
        if let Err(error) = store.delete(LAST_USER) {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}


/// Whether the store's own listing names the pointer, and so every entry the
/// pointer could name: then an unreadable pointer may go. A store that lists
/// nothing (Windows) finds an entry only by the spelling its pointer holds,
/// outside its one sweep of what earlier versions left, so a save or an erase
/// that cannot read the pointer keeps it and fails, to try again.
fn lists_pointer(listing: &Result<Vec<String>, String>) -> bool {
    listing.as_ref().is_ok_and(|names| names.iter().any(|name| name == LAST_USER))
}

/// Orders the saves and erases of saved sign-ins that a page asks for, and
/// keeps an erase that has not succeeded for as long as the app runs.
///
/// A page draws an id when it loads and numbers its requests in the order
/// its callers asked for them. Each request also names the pages its window
/// loaded before it: a request of theirs that reaches the app after it is
/// older than anything it asks, so it writes nothing and records no erase,
/// which could otherwise erase a sign-in saved since. Logout records its erase before it reaches the
/// keychain, without touching the store, so a reload of the page right after
/// still has it run: the app starts the erase when it is recorded, and every
/// later save, read or erase runs it again until it succeeds. A save its page
/// asked for before an erase it recorded writes nothing, whenever it reaches
/// the app; a save first runs an erase recorded before it, and fails while
/// that erase fails. Nothing is kept across an app restart: an erase that has
/// not succeeded by then is lost, and the person logs out again.
pub struct Coordinator {
    /// Held across each change to the store, so a save and an erase never
    /// interleave; recording an erase does not wait for it.
    store: Mutex<()>,
    state: Mutex<State>,
}

struct State {
    /// The place of the latest erase each page recorded, by the page's id.
    erased: BTreeMap<String, u64>,
    /// Pages a later page of their window named: they are gone.
    retired: BTreeSet<String>,
    /// The erase recorded and not yet run to success.
    pending: Option<PendingErase>,
    /// Counts the erases recorded.
    recorded: u64,
}

#[derive(Default)]
struct PendingErase {
    /// A full wipe's one retry of a read macOS refused in this launch, used
    /// by the erase's next run: a later run, such as the next read of the
    /// saved sign-in, keeps a refusal the person repeated.
    explicit: bool,
    /// The one sweep of a logout's erase, or a sign-in's with Remember me
    /// unticked, used by the erase's next run: a later run, such as the
    /// next read of the saved sign-in, does not sweep, and the next such
    /// erase sweeps again.
    sweep: bool,
    /// Why that sweep failed: each later run fails with it, so the logout's
    /// notice shows it and no save goes through, until a sweep succeeds.
    sweep_failure: Option<String>,
    /// The accounts the device remembered when the erase was asked for.
    accounts: BTreeSet<String>,
    /// Which recording it holds, so a run leaves one recorded while it ran
    /// pending.
    recording: u64,
}

/// Starts the error of a save refused because an erase recorded before it
/// failed: the app saves no password until every older one is erased, and the
/// sign-in form says why Remember me did not work and what to retry.
pub const EARLIER_ERASE_PENDING_PREFIX: &str = "earlier-erase-pending:";

pub static COORDINATOR: Coordinator = Coordinator::new();

impl State {
    /// Retires the pages `earlier` names, and answers whether `page` is
    /// still current.
    fn admit(&mut self, page: &str, earlier: &[String]) -> bool {
        self.retired.extend(earlier.iter().cloned());
        !self.retired.contains(page)
    }
}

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
            state: Mutex::new(State { erased: BTreeMap::new(), retired: BTreeSet::new(), pending: None, recorded: 0 }),
        }
    }

    /// Saves, as the request `seq` of page `page`, whose window loaded the
    /// pages `earlier` before it, unless that page recorded an erase it asked
    /// for later or a later page of its window reached the app: then it writes
    /// nothing and answers false. It first runs an erase recorded before it,
    /// and fails while that erase fails.
    pub fn save(
        &self,
        store: &impl SecretStore,
        credentials: &StoredCredentials,
        page: &str,
        seq: u64,
        earlier: &[String],
    ) -> Result<bool, String> {
        if !lock(&self.state).admit(page, earlier) {
            return Ok(false);
        }
        let _store = lock(&self.store);
        {
            let state = lock(&self.state);
            if state.retired.contains(page) || state.erased.get(page).is_some_and(|&erased| erased > seq) {
                return Ok(false);
            }
        }
        self.run_erase(store).map_err(|error| format!("{EARLIER_ERASE_PENDING_PREFIX}{error}"))?;
        // A store that lists nothing (Windows) finds an entry only by the
        // spelling a pointer or the device's accounts hold: the entry of the
        // account this save replaces goes before the pointer moves off it.
        if !store.lists_items() {
            if let Some(replaced) = store.get(LAST_USER)?.filter(|replaced| holds_credentials(replaced)) {
                if !store.same_item(&replaced, &credentials.jid)? {
                    store.delete(&replaced).map_err(|error| format!("{EARLIER_ERASE_PENDING_PREFIX}{error}"))?;
                }
            }
        }
        write(store, credentials)?;
        Ok(true)
    }

    /// Records an erase of every saved sign-in, the request `seq` of page
    /// `page`, whose window loaded the pages `earlier` before it, without
    /// touching the store. An erase still pending gains its accounts, a full
    /// wipe's retry and, for a logout or a sign-in with Remember me unticked
    /// (`sweep`), a sweep. A request its page already sent, or one asked for
    /// before an erase its page recorded, records nothing and answers true: it
    /// would erase a sign-in saved after it. One from a page a later page of
    /// its window named records nothing and answers false: its page is gone,
    /// and that later page may have saved a sign-in since.
    pub fn record(&self, explicit: bool, accounts: &[String], page: String, seq: u64, earlier: &[String], sweep: bool) -> bool {
        let mut state = lock(&self.state);
        if !state.admit(&page, earlier) {
            return false;
        }
        if state.erased.get(&page).is_some_and(|&erased| erased >= seq) {
            return true;
        }
        state.erased.insert(page, seq);
        state.recorded += 1;
        let recording = state.recorded;
        let pending = state.pending.get_or_insert_with(PendingErase::default);
        pending.explicit |= explicit;
        pending.sweep |= sweep;
        pending.accounts.extend(accounts.iter().filter(|account| holds_credentials(account)).cloned());
        pending.recording = recording;
        true
    }

    /// Records the erase a page asked for, as `record` does, then starts it on
    /// the blocking pool with `erase`, which runs it on a store: a delete that
    /// reached the app before this request found nothing to erase. The erase
    /// goes on after this returns. A request from a page that is gone records
    /// and starts nothing, and fails.
    #[allow(clippy::too_many_arguments)]
    pub fn record_and_start(
        &'static self,
        explicit: bool,
        accounts: &[String],
        page: String,
        seq: u64,
        earlier: &[String],
        sweep: bool,
        erase: impl FnOnce(&'static Coordinator) -> Result<(), String> + Send + 'static,
    ) -> Result<tauri::async_runtime::JoinHandle<()>, String> {
        if !self.record(explicit, accounts, page, seq, earlier, sweep) {
            return Err("The erase came from a page this window has since reloaded".into());
        }
        Ok(tauri::async_runtime::spawn_blocking(move || {
            if let Err(e) = erase(self) {
                tracing::error!("Keychain: erase failed: {e}");
            }
        }))
    }

    /// Runs the pending erase, if any; without one it touches no store. It
    /// stays pending until it succeeds, and one recorded while it ran stays
    /// for its own caller.
    pub fn erase(&self, store: &impl SecretStore) -> Result<(), String> {
        let _store = lock(&self.store);
        self.run_erase(store)
    }

    /// `erase`, with the store already held.
    fn run_erase(&self, store: &impl SecretStore) -> Result<(), String> {
        let (recording, known, retry, sweep) = {
            let mut state = lock(&self.state);
            let Some(pending) = state.pending.as_mut() else {
                return Ok(());
            };
            let known: Vec<String> = pending.accounts.iter().cloned().collect();
            (pending.recording, known, std::mem::take(&mut pending.explicit), std::mem::take(&mut pending.sweep))
        };
        #[cfg(any(target_os = "macos", test))]
        if retry {
            store.retry_denied_access(LAST_USER)?;
        }
        #[cfg(not(any(target_os = "macos", test)))]
        let _ = retry;
        let swept = sweep.then(|| store.sweep_earlier());
        let erased = erase(store, &known);
        let mut state = lock(&self.state);
        let Some(pending) = state.pending.as_mut() else {
            return erased;
        };
        if let Some(swept) = swept {
            pending.sweep_failure = swept.err();
        }
        erased?;
        if let Some(failure) = &pending.sweep_failure {
            return Err(failure.clone());
        }
        if pending.recording == recording {
            state.pending = None;
        }
        Ok(())
    }

    /// Loads the latest sign-in once any pending erase has run: a password a
    /// logout erases is never loaded, also while its erase still fails.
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

    /// Saves as the request `seq` of page `page` (see [`super::Coordinator`]).
    #[tauri::command]
    pub async fn save_credentials(
        jid: String,
        password: String,
        server: Option<String>,
        page: String,
        seq: u64,
        earlier: Vec<String>,
    ) -> Result<bool, String> {
        let credentials = StoredCredentials { jid, password, server };
        blocking("save", move || COORDINATOR.save(&IosKeychain, &credentials, &page, seq, &earlier)).await
    }

    #[tauri::command]
    pub async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
        blocking("read", || COORDINATOR.load(&IosKeychain)).await
    }

    /// Records a logout's erase without waiting for the keychain, then
    /// starts it: a delete that reached the app first found nothing to erase.
    /// The keychain lists its own items, so `sweep` changes nothing here.
    #[tauri::command]
    pub fn record_credential_erase(
        explicit: bool,
        accounts: Vec<String>,
        page: String,
        seq: u64,
        earlier: Vec<String>,
        sweep: bool,
    ) -> Result<(), String> {
        COORDINATOR
            .record_and_start(explicit, &accounts, page, seq, &earlier, sweep, |coordinator| coordinator.erase(&IosKeychain))
            .map(drop)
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
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    #[derive(Default)]
    struct FakeStore {
        items: RefCell<HashMap<String, String>>,
        failing_delete: Option<&'static str>,
        unlisted: bool,
    }

    impl SecretStore for FakeStore {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            Ok(self.items.borrow().get(account).cloned())
        }
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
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
        fn lists_items(&self) -> bool {
            true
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

    fn bob() -> StoredCredentials {
        StoredCredentials {
            jid: "bob@example.com".to_string(),
            password: "other".to_string(),
            server: None,
        }
    }

    /// A page of the webview: its requests carry its id and their place in
    /// the order its callers asked for them.
    struct Page {
        id: &'static str,
        asked: Cell<u64>,
    }
    impl Page {
        fn new(id: &'static str) -> Self {
            Self { id, asked: Cell::new(0) }
        }
        fn ask(&self) -> u64 {
            self.asked.set(self.asked.get() + 1);
            self.asked.get()
        }
        fn save(&self, coordinator: &Coordinator, store: &impl SecretStore, credentials: &StoredCredentials) -> Result<bool, String> {
            coordinator.save(store, credentials, self.id, self.ask(), &[])
        }
        fn record(&self, coordinator: &Coordinator, explicit: bool, accounts: &[String]) {
            assert!(coordinator.record(explicit, accounts, self.id.to_string(), self.ask(), &[], true));
        }
    }

    #[test]
    fn loads_the_saved_credentials_of_the_last_user() {
        let store = FakeStore::default();
        save(&store, &alice()).unwrap();
        save(&store, &bob()).unwrap();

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

        Page::new("p").record(&coordinator, false, &["alice@example.com", "fast-token:alice@example.com", "last_user"].map(String::from));
        coordinator.erase(&store).unwrap();

        assert_eq!(left(&store.0), ["fast-token:alice@example.com"]);
    }

    // FLM-2197 review: Windows finds an item only by the exact spelling it
    // was saved under, and the device's own record of accounts may hold
    // another spelling of an internationalized address. A switch replaces
    // the pointer that named the earlier sign-in, so that sign-in goes
    // first, by the spelling its pointer held; while it cannot go, the
    // switch saves nothing and leaves the pointer.
    #[test]
    fn erases_the_sign_in_a_switch_replaced_by_the_spelling_its_pointer_held() {
        let mut store = Unlisted(FakeStore { failing_delete: Some("alex@bücher.example"), ..FakeStore::default() });
        save(&store, &StoredCredentials { jid: "alex@bücher.example".to_string(), ..alice() }).unwrap();
        let coordinator = Coordinator::new();
        let page = Page::new("p");

        assert_eq!(page.save(&coordinator, &store, &bob()).unwrap_err(), "earlier-erase-pending:denied");
        assert_eq!(load(&store).unwrap().unwrap().jid, "alex@bücher.example");

        store.0.failing_delete = None;
        assert!(page.save(&coordinator, &store, &bob()).unwrap());
        assert_eq!(left(&store.0), ["bob@example.com", "last_user"]);

        // The same account again: its own entry is not the one replaced, so a
        // delete of it that would fail is never asked for.
        store.0.failing_delete = Some("bob@example.com");
        assert!(page.save(&coordinator, &store, &StoredCredentials { password: "changed".into(), ..bob() }).unwrap());
        assert_eq!(load(&store).unwrap().unwrap().password, "changed");
        store.0.failing_delete = None;

        page.record(&coordinator, false, &["alex@xn--bcher-kva.example".to_string()]);
        coordinator.erase(&store).unwrap();
        assert!(left(&store.0).is_empty(), "{:?}", left(&store.0));
    }

    /// A store that lists nothing and finds an item under another case of its
    /// name, as Windows Credential Manager does with its own case table, for
    /// which ASCII case stands in here. Two names reach one item when each
    /// finds the same stored name, which is how the Windows store answers.
    struct CaseBlind {
        store: FakeStore,
        failing_set: Cell<bool>,
        failing_lookup: Cell<bool>,
    }
    impl CaseBlind {
        fn new() -> Self {
            CaseBlind { store: FakeStore::default(), failing_set: false.into(), failing_lookup: false.into() }
        }
        fn found(&self, account: &str) -> Option<String> {
            self.store.items.borrow().keys().find(|name| name.eq_ignore_ascii_case(account)).cloned()
        }
        fn stored_as(&self, account: &str) -> String {
            self.found(account).unwrap_or_else(|| account.to_string())
        }
    }
    impl SecretStore for CaseBlind {
        fn get(&self, a: &str) -> Result<Option<String>, String> {
            self.store.get(&self.stored_as(a))
        }
        fn set(&self, a: &str, v: &str) -> Result<(), String> {
            if self.failing_set.get() {
                return Err("write failed".into());
            }
            self.store.set(&self.stored_as(a), v)
        }
        fn delete(&self, a: &str) -> Result<(), String> {
            self.store.delete(&self.stored_as(a))
        }
        fn same_item(&self, a: &str, b: &str) -> Result<bool, String> {
            if self.failing_lookup.get() {
                return Err("lookup failed".into());
            }
            Ok(self.found(a).is_some_and(|found| self.found(b) == Some(found)))
        }
    }

    // FLM-2207 review: when the store cannot tell whether a save's name
    // reaches the entry the pointer names, the save fails and leaves that
    // entry and the pointer as they were, instead of deleting the entry the
    // save might have replaced in place.
    #[test]
    fn keeps_the_replaced_entry_when_the_store_cannot_compare_names() {
        let store = CaseBlind::new();
        save(&store, &alice()).unwrap();
        store.failing_lookup.set(true);

        assert_eq!(Page::new("p").save(&Coordinator::new(), &store, &bob()).unwrap_err(), "lookup failed");

        assert_eq!(load(&store).unwrap().unwrap(), alice());
        assert_eq!(left(&store.store), ["alice@example.com", "last_user"]);
    }

    // FLM-2197 review: on Windows, a save under another case of the same
    // account replaces its entry in place, so a failed write leaves the
    // password that worked and the pointer to it; another account's entry
    // still goes before the pointer moves off it.
    #[test]
    fn keeps_the_entry_a_save_under_another_case_replaces_in_place() {
        let store = CaseBlind::new();
        save(&store, &StoredCredentials { jid: "Alice@example.com".into(), ..alice() }).unwrap();
        let coordinator = Coordinator::new();
        let page = Page::new("p");

        store.failing_set.set(true);
        assert_eq!(page.save(&coordinator, &store, &alice()).unwrap_err(), "write failed");
        assert_eq!(load(&store).unwrap().unwrap(), StoredCredentials { jid: "Alice@example.com".into(), ..alice() });

        store.failing_set.set(false);
        assert!(page.save(&coordinator, &store, &StoredCredentials { password: "changed".into(), ..alice() }).unwrap());
        assert_eq!(load(&store).unwrap().unwrap().password, "changed");
        assert!(page.save(&coordinator, &store, &bob()).unwrap());
        assert_eq!(left(&store.store), ["bob@example.com", "last_user"]);
    }

    // FLM-2197 review: a store that lists its items keeps a save to its own
    // slots, as before; the listing is for the erase.
    #[test]
    fn saves_without_listing_a_store_that_lists_its_items() {
        struct NoListing(FakeStore);
        impl SecretStore for NoListing {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.0.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.0.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.0.delete(a)
            }
            fn names(&self) -> Result<Vec<String>, String> {
                panic!("listed")
            }
            fn lists_items(&self) -> bool {
                true
            }
        }
        let store = NoListing(FakeStore::default());
        let coordinator = Coordinator::new();
        let page = Page::new("p");

        assert!(page.save(&coordinator, &store, &alice()).unwrap());
        assert!(page.save(&coordinator, &store, &bob()).unwrap());

        assert_eq!(left(&store.0), ["alice@example.com", "bob@example.com", "last_user"]);
        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: a logout's erase record can first reach the app after
    // its page reloaded and the next page saved B. That page named the
    // reloaded one, so the late record erases nothing and fails. A record
    // that reached the app before the reload still runs before B is saved.
    #[test]
    fn refuses_a_late_erase_record_from_a_page_its_window_reloaded() {
        let coordinator: &'static Coordinator = Box::leak(Box::new(Coordinator::new()));
        let store = FakeStore::default();
        let old = Page::new("old");
        assert!(old.save(coordinator, &store, &alice()).unwrap());
        let late_logout = old.ask();
        let late_save = old.ask();

        let next = Page::new("next");
        assert!(coordinator.save(&store, &bob(), next.id, next.ask(), &["old".to_string()]).unwrap());

        assert!(coordinator.record_and_start(false, &[], "old".into(), late_logout, &[], true, |_| Ok(())).is_err());
        assert!(!coordinator.save(&store, &alice(), old.id, late_save, &[]).unwrap());
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store), ["alice@example.com", "bob@example.com", "last_user"]);
        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");

        // Control: a record the app admitted before the reload, whose erase
        // failed, runs before the next page's save.
        let coordinator = Coordinator::new();
        let mut store = FakeStore { failing_delete: Some("alice@example.com"), ..FakeStore::default() };
        let old = Page::new("old");
        assert!(old.save(&coordinator, &store, &alice()).unwrap());
        old.record(&coordinator, false, &[]);
        assert_eq!(coordinator.erase(&store).unwrap_err(), "denied");

        store.failing_delete = None;
        let next = Page::new("next");
        assert!(coordinator.save(&store, &bob(), next.id, next.ask(), &["old".to_string()]).unwrap());
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
    }

    // FLM-2197: a save asked for before a logout, arriving after the logout's
    // erase ran (a deadline left it behind), writes nothing.
    #[test]
    fn drops_a_save_asked_for_before_an_erase_that_already_ran() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let page = Page::new("p");
        let before = page.ask();
        page.record(&coordinator, false, &[]);
        coordinator.erase(&store).unwrap();

        assert!(!coordinator.save(&store, &alice(), page.id, before, &[]).unwrap());

        assert!(left(&store).is_empty(), "{:?}", left(&store));
        assert!(page.save(&coordinator, &store, &bob()).unwrap());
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
            let page = Page::new("p");
            let save_a = page.ask();
            for event in order {
                match event {
                    "save A" => {
                        coordinator.save(&store, &alice(), page.id, save_a, &[]).unwrap();
                    }
                    "record" => page.record(&coordinator, false, &[]),
                    "save B" => assert!(page.save(&coordinator, &store, &bob()).unwrap(), "{order:?}"),
                    _ => coordinator.erase(&store).unwrap(),
                }
            }
            assert_eq!(left(&store), ["bob@example.com", "last_user"], "{order:?}");
            assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com", "{order:?}");
        }
    }

    // FLM-2197: a logout recorded while a save is writing its entry, after
    // the save found no erase to wait for, still erases that entry, which a
    // store that lists nothing (Windows) finds by the pointer the save wrote.
    #[test]
    fn erases_a_sign_in_whose_save_was_writing_when_the_logout_was_recorded() {
        struct LogoutDuringWrite<'a> {
            store: Unlisted,
            coordinator: &'a Coordinator,
            page: &'a Page,
        }
        impl SecretStore for LogoutDuringWrite<'_> {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                if a == "alex@bücher.example" {
                    self.page.record(self.coordinator, false, &["alex@xn--bcher-kva.example".to_string()]);
                }
                self.store.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.store.delete(a)
            }
        }
        let coordinator = Coordinator::new();
        let page = Page::new("p");
        let store = LogoutDuringWrite { store: Unlisted(FakeStore::default()), coordinator: &coordinator, page: &page };
        let alex = StoredCredentials { jid: "alex@bücher.example".to_string(), ..alice() };
        assert!(page.save(&coordinator, &store, &alex).unwrap());

        coordinator.erase(&store).unwrap();

        assert!(left(&store.store.0).is_empty(), "{:?}", left(&store.store.0));
    }

    // FLM-2197: an erase that fails stays pending until one succeeds, and no
    // password is saved meanwhile.
    #[test]
    fn keeps_an_erase_pending_and_saves_nothing_until_it_succeeds() {
        let mut store = FakeStore { failing_delete: Some("alice@example.com"), ..FakeStore::default() };
        let coordinator = Coordinator::new();
        let page = Page::new("p");
        assert!(page.save(&coordinator, &store, &alice()).unwrap());
        page.record(&coordinator, false, &[]);
        assert_eq!(coordinator.erase(&store).unwrap_err(), "denied");
        // The sign-in form reads this prefix to say why Remember me failed.
        assert_eq!(page.save(&coordinator, &store, &bob()).unwrap_err(), "earlier-erase-pending:denied");
        assert_eq!(left(&store), ["alice@example.com", "last_user"]);

        store.failing_delete = None;
        coordinator.erase(&store).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: an erase that failed for a reason that passes, such as
    // a Secret Service that was not running yet, reaches the store again on
    // the next request, such as the login form's after a reload
    // (docs/PRIVACY.md, "Logout").
    #[test]
    fn a_later_request_retries_an_erase_that_failed() {
        struct Recovering {
            store: FakeStore,
            failures: Cell<usize>,
        }
        impl SecretStore for Recovering {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.store.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                if a == "alice@example.com" && self.failures.get() > 0 {
                    self.failures.set(self.failures.get() - 1);
                    return Err("Secret Service is not running".to_string());
                }
                self.store.delete(a)
            }
            fn names(&self) -> Result<Vec<String>, String> {
                self.store.names()
            }
            fn lists_items(&self) -> bool {
                true
            }
        }
        let coordinator = Coordinator::new();
        let page = Page::new("p");
        let store = Recovering { store: FakeStore::default(), failures: Cell::new(1) };
        assert!(page.save(&coordinator, &store, &alice()).unwrap());
        page.record(&coordinator, false, &[]);
        assert!(coordinator.erase(&store).is_err());
        assert_eq!(left(&store.store), ["alice@example.com", "last_user"]);

        coordinator.erase(&store).unwrap();
        assert!(left(&store.store).is_empty(), "{:?}", left(&store.store));
    }

    // FLM-2197: without a pending erase, an erase asks nothing of the store,
    // so a logout with nothing saved shows no macOS authorization prompt, nor
    // does the sign-in form, which runs any pending erase after a logout.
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

        Page::new("p").record(&coordinator, false, &[]);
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
            duplicated: Cell<bool>,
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
            fn lists_items(&self) -> bool {
                true
            }
        }
        for save_after_logout in [false, true] {
            let store = Duplicated { store: FakeStore::default(), duplicated: false.into() };
            let coordinator = Coordinator::new();
            let page = Page::new("p");
            assert!(page.save(&coordinator, &store, &alice()).unwrap());
            store.duplicated.set(true);
            page.record(&coordinator, false, &[]);
            if save_after_logout {
                assert!(page.save(&coordinator, &store, &bob()).unwrap());
            }

            coordinator.erase(&store).unwrap();

            if save_after_logout {
                assert_eq!(left(&store.store), ["bob@example.com", "last_user"]);
                assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
            } else {
                assert!(left(&store.store).is_empty(), "{:?}", left(&store.store));
            }
        }
    }

    // FLM-2197: a full wipe after a logout whose erase is still pending is
    // an erase of its own: it removes the sign-in saved between the two.
    #[test]
    fn a_later_erase_removes_a_sign_in_saved_after_an_earlier_one() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let page = Page::new("p");
        assert!(page.save(&coordinator, &store, &alice()).unwrap());
        page.record(&coordinator, false, &[]);
        assert!(page.save(&coordinator, &store, &bob()).unwrap());

        page.record(&coordinator, true, &[]);
        coordinator.erase(&store).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    /// A store counting the retries of reads macOS refused.
    struct Retries {
        store: FakeStore,
        retried: Cell<usize>,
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
        fn lists_items(&self) -> bool {
            true
        }
        fn retry_denied_access(&self, _: &str) -> Result<(), String> {
            self.retried.set(self.retried.get() + 1);
            Ok(())
        }
    }

    // FLM-2197 review: a full wipe may retry a read macOS refused once; a
    // refusal the person repeats stays, so the next automatic read of the
    // saved sign-in asks no more. A request arriving again grants no second
    // retry; a new full wipe may retry again.
    #[test]
    fn retries_a_refused_read_once_per_full_wipe() {
        let coordinator = Coordinator::new();
        let page = Page::new("p");
        let store = Retries { store: FakeStore { failing_delete: Some("alice@example.com"), ..FakeStore::default() }, retried: 0.into() };
        assert!(page.save(&coordinator, &store, &alice()).unwrap());
        let wipe_1 = page.ask();
        assert!(coordinator.record(true, &[], page.id.to_string(), wipe_1, &[], true));
        assert_eq!(coordinator.erase(&store).unwrap_err(), "denied");
        assert_eq!(store.retried.get(), 1);

        assert_eq!(coordinator.load(&store).unwrap_err(), "denied");
        assert_eq!(store.retried.get(), 1);

        assert!(coordinator.record(true, &[], page.id.to_string(), wipe_1, &[], true));
        assert_eq!(coordinator.erase(&store).unwrap_err(), "denied");
        assert_eq!(store.retried.get(), 1);

        page.record(&coordinator, true, &[]);
        assert_eq!(coordinator.erase(&store).unwrap_err(), "denied");
        assert_eq!(store.retried.get(), 2);
    }

    // FLM-2197: a clear-data logout's erase may retry a read macOS refused,
    // and an ordinary logout's may not; an ordinary logout recorded before
    // the full wipe's erase ran leaves it explicit.
    #[test]
    fn keeps_a_full_wipe_explicit_when_an_ordinary_logout_joins_it() {
        for (explicit, retried) in [(true, 1), (false, 0)] {
            let coordinator = Coordinator::new();
            let page = Page::new("p");
            let store = Retries { store: FakeStore::default(), retried: 0.into() };
            assert!(page.save(&coordinator, &store, &alice()).unwrap());
            page.record(&coordinator, explicit, &[]);
            page.record(&coordinator, false, &[]);

            coordinator.erase(&store).unwrap();

            assert_eq!(store.retried.get(), retried, "{explicit}");
            assert!(left(&store.store).is_empty(), "{explicit}: {:?}", left(&store.store));
        }
    }

    // FLM-2197: an erase request its page already sent, delivered again after
    // the next sign-in was saved, must not erase that sign-in, while a
    // request asked for later still does. Another page's requests keep their
    // own order.
    #[test]
    fn erases_no_later_sign_in_for_an_erase_request_that_arrives_again() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let page = Page::new("p");
        assert!(page.save(&coordinator, &store, &alice()).unwrap());
        let logout = page.ask();
        assert!(coordinator.record(false, &[], page.id.to_string(), logout, &[], true));
        assert!(page.save(&coordinator, &store, &bob()).unwrap());

        assert!(coordinator.record(false, &[], page.id.to_string(), logout, &[], true));
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);

        Page::new("q").record(&coordinator, false, &[]);
        coordinator.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a page's delete can reach the app before the erase
    // request its page sent first, and so find nothing to erase. The app
    // starts the erase when the request arrives, with no further call.
    #[test]
    fn erases_when_a_request_reaches_the_app_after_its_delete() {
        let coordinator: &'static Coordinator = Box::leak(Box::new(Coordinator::new()));
        let page = Page::new("p");
        let store = std::sync::Arc::new(Mutex::new(FakeStore::default()));
        assert!(page.save(coordinator, &*lock(&store), &alice()).unwrap());
        coordinator.erase(&*lock(&store)).unwrap();

        let shared = store.clone();
        let erasing = coordinator
            .record_and_start(false, &[], page.id.to_string(), page.ask(), &[], true, move |coordinator| coordinator.erase(&*lock(&shared)))
            .unwrap();
        tauri::async_runtime::block_on(erasing).unwrap();

        assert!(left(&lock(&store)).is_empty(), "{:?}", left(&lock(&store)));
    }

    // FLM-2197 review: Windows lists nothing, so the pointer an earlier
    // version left may hold the only exact name of its sign-in. While that
    // pointer cannot be read, a save writes nothing and an erase keeps it and
    // fails, to try again; once it reads, the erase reaches that sign-in.
    #[test]
    fn keeps_an_unreadable_pointer_a_store_does_not_list() {
        struct Unreadable {
            store: FakeStore,
            unreadable: Cell<bool>,
        }
        impl SecretStore for Unreadable {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                if a == LAST_USER && self.unreadable.get() {
                    return Err("read failed".into());
                }
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.store.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.store.delete(a)
            }
        }
        let alex = StoredCredentials { jid: "alex@bücher.example".into(), password: "old".into(), server: None };
        let store = Unreadable { store: FakeStore::default(), unreadable: true.into() };
        save(&store.store, &alex).unwrap();
        let coordinator = Coordinator::new();
        let page = Page::new("p");

        assert_eq!(page.save(&coordinator, &store, &bob()).unwrap_err(), "read failed");
        page.record(&coordinator, false, &["alex@xn--bcher-kva.example".into()]);
        assert!(coordinator.erase(&store).is_err());
        assert_eq!(left(&store.store), ["alex@bücher.example", "last_user"]);

        store.unreadable.set(false);
        coordinator.erase(&store).unwrap();
        assert!(left(&store.store).is_empty(), "{:?}", left(&store.store));
    }

    // FLM-2197: a full wipe applies the same order as a logout.
    #[test]
    fn explicit_erase_applies_the_same_order() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let page = Page::new("p");
        let before = page.ask();
        page.record(&coordinator, true, &[]);
        assert!(page.save(&coordinator, &store, &bob()).unwrap());

        coordinator.erase(&store).unwrap();
        assert!(!coordinator.save(&store, &alice(), page.id, before, &[]).unwrap());

        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
    }

    /// Windows as the coordinator sees it: no listing of this app's items,
    /// and a sweep of what earlier versions left, counted, which erases every
    /// sign-in the store holds and can fail.
    #[derive(Default)]
    struct Sweeping {
        store: FakeStore,
        sweeps: Cell<u32>,
        sweep_fails: Cell<bool>,
        failing_delete: Cell<Option<&'static str>>,
    }

    impl SecretStore for Sweeping {
        fn get(&self, a: &str) -> Result<Option<String>, String> {
            self.store.get(a)
        }
        fn set(&self, a: &str, s: &str) -> Result<(), String> {
            self.store.set(a, s)
        }
        fn delete(&self, a: &str) -> Result<(), String> {
            if self.failing_delete.get() == Some(a) {
                return Err("denied".into());
            }
            self.store.delete(a)
        }
        fn sweep_earlier(&self) -> Result<(), String> {
            self.sweeps.set(self.sweeps.get() + 1);
            if self.sweep_fails.get() {
                return Err("listing failed".into());
            }
            let found: Vec<String> = self.store.items.borrow().keys().filter(|name| holds_credentials(name)).cloned().collect();
            found.iter().try_for_each(|name| self.delete(name))
        }
    }

    fn earlier_version_entry(store: &impl SecretStore, jid: &str) {
        store.set(jid, &format!(r#"{{"jid":"{jid}","password":"earlier","server":null}}"#)).unwrap();
    }

    // FLM-2206 review: a logout's erase sweeps what an earlier version left
    // on its first run only. Running it again, from a delete, a save or a
    // read, does not list Credential Manager but fails with the sweep's
    // failure, so the logout's notice shows it and no save goes through;
    // the next logout sweeps again.
    #[test]
    fn sweeps_once_per_logout_and_reports_its_failure_until_the_next() {
        let store = Sweeping::default();
        earlier_version_entry(&store, "carol@example.net");
        store.set("openpgp_passphrase:carol@example.net", "kept").unwrap();
        let coordinator = Coordinator::new();
        let page = Page::new("p");
        assert!(page.save(&coordinator, &store, &bob()).unwrap());
        store.sweep_fails.set(true);
        store.failing_delete.set(Some("bob@example.com"));

        page.record(&coordinator, false, &[]);
        assert_eq!(coordinator.erase(&store).unwrap_err(), "denied");
        store.sweep_fails.set(false);
        store.failing_delete.set(None);
        assert_eq!(coordinator.erase(&store).unwrap_err(), "listing failed");
        assert_eq!(page.save(&coordinator, &store, &alice()).unwrap_err(), format!("{EARLIER_ERASE_PENDING_PREFIX}listing failed"));
        assert_eq!(coordinator.load(&store).unwrap_err(), "listing failed");
        assert_eq!(left(&store.store), ["carol@example.net", "openpgp_passphrase:carol@example.net"]);
        assert_eq!(store.sweeps.get(), 1);

        page.record(&coordinator, false, &[]);
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store.store), ["openpgp_passphrase:carol@example.net"]);
        assert_eq!(store.sweeps.get(), 2);
        assert!(page.save(&coordinator, &store, &alice()).unwrap());
    }

    // FLM-2206 review: the full wipe --clear-storage asks for at startup
    // erases the sign-ins it names without listing Credential Manager.
    #[test]
    fn erases_a_startup_wipe_without_sweeping() {
        let store = Sweeping::default();
        earlier_version_entry(&store, "carol@example.net");
        save(&store, &bob()).unwrap();
        let coordinator = Coordinator::new();

        assert!(coordinator.record(true, &[], "p".into(), 1, &[], false));
        coordinator.erase(&store).unwrap();

        assert_eq!(left(&store.store), ["carol@example.net"]);
        assert_eq!(store.sweeps.get(), 0);
    }

    // FLM-2206: ordinary startup reads the saved sign-in; it must not list
    // Credential Manager, nor ask any keychain for more than before.
    #[test]
    fn reads_the_saved_sign_in_without_sweeping() {
        let store = Sweeping::default();
        save(&store, &bob()).unwrap();

        assert_eq!(Coordinator::new().load(&store).unwrap().unwrap().jid, "bob@example.com");

        assert_eq!(store.sweeps.get(), 0);
    }
}
