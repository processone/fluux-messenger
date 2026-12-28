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
    /// Erases every copy `delete` would but the one `get` reads, which holds
    /// the save at `keep` (none for the pointer): an erase that leaves a later
    /// sign-in still removes its older copies (macOS, Linux). A copy not
    /// proven older stays, and the erase fails, to try again.
    fn delete_copies(&self, _account: &str, _keep: Option<Order>) -> Result<(), String> {
        Ok(())
    }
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

/// Saves outside `COORDINATOR`, for a fixture that sets up a store, as an
/// earlier version did: without a place in the entry.
#[cfg(test)]
pub fn save(store: &impl SecretStore, credentials: &StoredCredentials) -> Result<(), String> {
    write_entry(store, credentials, None)?;
    store.set(LAST_USER, &credentials.jid)
}

/// When a save or erase was asked for: the number of its page (see
/// [`Coordinator::begin_page`]), then its place among that page's requests.
/// Every request carries one, and nothing else orders them.
pub type Order = (u64, u64);

/// A page's number (see [`Coordinator::begin_page`]), and whether it is
/// proven later than every saved entry an erase on it can find.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct CredentialPage {
    pub page: u64,
    pub proven: bool,
}

/// A saved entry: the sign-in and the place of the save that wrote it, kept
/// in one item so that neither outlasts the other.
#[derive(Serialize)]
struct Entry<'a> {
    #[serde(flatten)]
    credentials: &'a StoredCredentials,
    #[serde(skip_serializing_if = "Option::is_none")]
    order: Option<Order>,
}

/// The place an entry's save took, read back from the entry: none for one an
/// earlier version wrote.
#[derive(Deserialize)]
struct Stamp {
    order: Option<Order>,
}

/// The place written into a saved entry: none for one an earlier version
/// wrote, an error for a secret that is no entry.
pub fn written_order(secret: &str) -> Result<Option<Order>, serde_json::Error> {
    serde_json::from_str::<Stamp>(secret).map(|stamp| stamp.order)
}

/// Of the copies of one account's entry, for a store that can hold it more
/// than once (Linux), the copy holding the latest place; one an earlier
/// version wrote holds none, the earliest. None when a copy's place does not
/// parse: nothing then tells which copy is the latest.
#[cfg(any(target_os = "linux", test))]
pub fn latest_copy(copies: Vec<String>) -> Option<String> {
    let mut latest: Option<(Option<Order>, String)> = None;
    for copy in copies {
        let place = written_order(&copy).ok()?;
        if latest.as_ref().is_none_or(|(held, _)| place > *held) {
            latest = Some((place, copy));
        }
    }
    latest.map(|(_, copy)| copy)
}

/// Whether an erase that keeps the save at `keep` removes this copy of its
/// account's entry: one proven older, holding no place or an earlier one,
/// goes, and so does every copy of that save but the first, which `kept`
/// then marks. None for a copy whose place does not parse or is later:
/// nothing proves it older, so it stays.
#[cfg(any(target_os = "linux", test))]
pub fn erases_copy(copy: &str, keep: Order, kept: &std::cell::Cell<bool>) -> Option<bool> {
    match written_order(copy).ok()? {
        Some(place) if place > keep => None,
        Some(place) if place == keep => Some(kept.replace(true)),
        _ => Some(true),
    }
}

fn write_entry(store: &impl SecretStore, credentials: &StoredCredentials, order: Option<Order>) -> Result<(), String> {
    let json = serde_json::to_string(&Entry { credentials, order })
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
    erase(store, &[], ALL, true).map(drop)
}

/// An explicit `Coordinator::erase` outside `COORDINATOR`, for a fixture.
#[cfg(test)]
pub fn delete_explicit(store: &impl SecretStore) -> Result<(), String> {
    store.retry_denied_access(LAST_USER)?;
    erase(store, &[], ALL, true).map(drop)
}

/// An erase asked for after every save, which leaves no sign-in.
#[cfg(test)]
const ALL: Order = (u64::MAX, u64::MAX);

/// Erases each item holding credentials, whichever account and app version
/// saved it, and the pointer's account even when the store cannot list its
/// items. `known` adds accounts the app saved or remembers using on this
/// device, for a store that cannot list its items (Windows); it can name only
/// an item holding credentials. Every account is tried after one fails; one
/// that survives is found again by the next erase. macOS may report an
/// old-copy cleanup failure after it already erased the entry itself.
///
/// An entry a save asked for after `order` wrote stays, as spelled, read from
/// the entry itself; its older copies go. That place proves the save came
/// after the erase only when `proven`, the erase's page numbered after every
/// entry it can find (see [`Coordinator::begin_page`]). An entry the erase
/// cannot prove older or later stays, and the erase fails, to try again: one
/// the store cannot read, whose place does not parse, or with a later place
/// when not `proven`. The pointer then names the latest entry that stays, or
/// goes with the rest, unless the entry it names failed to go. Answers the
/// entries that stay, with their places.
fn erase(
    store: &impl SecretStore,
    known: &[String],
    order: Order,
    proven: bool,
) -> Result<BTreeMap<String, Order>, String> {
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
    let mut stays: BTreeMap<String, Order> = BTreeMap::new();
    for jid in &accounts {
        let written = match store.get(jid) {
            Ok(Some(json)) => written_order(&json).ok(),
            Ok(None) => Some(None),
            Err(_) => None,
        };
        let erased = match written {
            Some(Some(written)) if written > order && proven => {
                stays.insert(jid.clone(), written);
                store.delete_copies(jid, Some(written))
            }
            Some(Some(written)) if written > order => Err(unordered(jid)),
            Some(_) => store.delete(jid),
            None => Err(unordered(jid)),
        };
        if let Err(error) = erased {
            if !stays.contains_key(jid) {
                failed.insert(jid.clone());
            }
            first_error.get_or_insert(error);
        }
    }
    let latest = stays.iter().max_by_key(|&(_, written)| written).map(|(jid, _)| jid);
    let pointer_stays = match &pointer {
        Ok(Some(jid)) if Some(jid) == latest => {
            if let Err(error) = store.delete_copies(LAST_USER, None) {
                first_error.get_or_insert(error);
            }
            true
        }
        Ok(Some(jid)) => latest.is_none() && failed.contains(jid) && !matches!(store.get(jid), Ok(None)),
        // macOS reads only its current layout but lists a pointer an earlier
        // release left, or an old copy of it, which then goes too.
        Ok(None) => !pointer_listed,
        // An unreadable pointer (on Linux, duplicate items that keyring
        // refuses to read as ambiguous) must not stop the erase: it goes too,
        // where the listing finds every entry it could name.
        Err(_) => !pointer_listed,
    };
    let mut pointer_gone = matches!(pointer, Ok(None));
    if !pointer_stays {
        match store.delete(LAST_USER) {
            Ok(()) => pointer_gone = true,
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    // A save that wrote its entry but not its pointer, before a quit or a
    // failed write, or a pointer an erase removed as unreadable or for an
    // older entry, leaves the latest entry that stays with no pointer to it.
    if let (true, Some(jid)) = (pointer_gone, latest) {
        if let Err(error) = store.set(LAST_USER, jid) {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(stays), Err)
}

/// Why an erase leaves an entry it cannot order against itself.
fn unordered(jid: &str) -> String {
    format!("The saved sign-in of {jid} could not be read in full, so it was neither erased nor kept")
}

/// The latest place written into an entry holding credentials that the
/// store's listing, the pointer or `known` names, and, when every one of
/// them was read, their names.
fn latest_written(store: &impl SecretStore, known: &BTreeSet<String>) -> (Option<Order>, Option<BTreeSet<String>>) {
    let pointer = store.get(LAST_USER);
    let listing = store.names();
    let mut complete = pointer.is_ok() && listing.is_ok();
    let mut accounts: BTreeSet<String> = listing.unwrap_or_default().into_iter().chain(known.iter().cloned()).collect();
    accounts.extend(pointer.ok().flatten());
    accounts.retain(|name| holds_credentials(name));
    let mut latest = None;
    for jid in &accounts {
        match store.get(jid).map(|secret| secret.as_deref().map(written_order)) {
            Ok(Some(Ok(written))) => latest = latest.max(written),
            Ok(None | Some(Err(_))) => {}
            Err(_) => complete = false,
        }
    }
    (latest, complete.then_some(accounts))
}

/// Whether the store's own listing names the pointer, and so every entry the
/// pointer could name: then an unreadable pointer may go. A store that lists
/// nothing (Windows) finds an entry only by the spelling its pointer holds,
/// so a save or an erase that cannot read the pointer keeps it and fails, to
/// try again.
fn lists_pointer(listing: &Result<Vec<String>, String>) -> bool {
    listing.as_ref().is_ok_and(|names| names.iter().any(|name| name == LAST_USER))
}

/// The spelling by which two sign-ins are the same account: XMPP addresses
/// ignore case, and Windows compares credential names without case.
fn same_account(jid: &str) -> String {
    jid.to_lowercase()
}

/// Orders every save and erase of saved sign-ins in one place, and keeps
/// what resuming an erase needs in a file, so neither a page reload nor an
/// app restart lets a logout leave a password saved before it, or erase one
/// saved after it.
///
/// Every request carries the place it was asked for at (an [`Order`]): its
/// page's number, later than every page's before it, also across restarts
/// ([`Coordinator::begin_page`]), and its place among its page's requests.
/// Messages can reach the app in any order, from this page or one a reload
/// replaced, and a page keeps an erase request until the app confirms it, so
/// one can arrive after a restart; the place alone decides. A save writes its
/// place into the entry it saves, in one step with it, and writes nothing
/// once an erase asked for after it was recorded. An erase removes every
/// entry not written by a save asked for after it, whenever it arrives,
/// leaves one it cannot order for a later run (see [`erase`]), and
/// recording it touches no store, so logout can record it before the page
/// goes; the app then starts that erase, and every later save, read or erase
/// resumes it until it succeeds. A save first runs an erase recorded before
/// it, and fails while that erase fails.
pub struct Coordinator {
    /// Held across each change to the store, so a save and an erase never
    /// interleave; recording an erase does not wait for it.
    store: Mutex<()>,
    state: Mutex<State>,
    file: OnceLock<PathBuf>,
}

struct State {
    /// Counts the erases recorded in this launch.
    recorded: u64,
    /// The place of each account's latest save written in this launch, by
    /// [`same_account`]: an earlier save of the account arriving later writes
    /// nothing, and only the latest save moves the pointer.
    saved_at: BTreeMap<String, Order>,
    /// The accounts whose saved entries this launch read the places of,
    /// once it read every one it looked for (see [`Coordinator::begin_page`]).
    read: Option<BTreeSet<String>>,
    kept: Kept,
}

/// What the file keeps across restarts: account names and places, no password.
#[derive(Default, Serialize, Deserialize)]
struct Kept {
    /// Accounts this app saved a sign-in for, as spelled when saved, until an
    /// erase removes it: a store that lists nothing (Windows) is erased by
    /// these exact names. A save keeps its own name, and the name its pointer
    /// replaces, here before it writes anything.
    #[serde(default)]
    saved: BTreeSet<String>,
    /// The erase asked for and not yet confirmed.
    #[serde(default)]
    erase: Option<PendingErase>,
    /// The file could not be read, so it may have held an erase: nothing is
    /// loaded, and nothing is erased unasked, until an erase or a save that
    /// moves the pointer settles it. Kept, so a save's rewrite of the file
    /// does not settle it.
    #[serde(default)]
    unknown: bool,
    /// The latest place an erase was asked for at: a save asked for before
    /// it writes nothing.
    #[serde(default)]
    erased_through: Order,
    /// The latest page number given out or carried by a request.
    #[serde(default)]
    page: u64,
}

/// Starts the error of a save refused because an erase recorded before it
/// failed: the app saves no password until every older one is erased, and the
/// sign-in form says why Remember me did not work and what to retry.
pub const EARLIER_ERASE_PENDING_PREFIX: &str = "earlier-erase-pending:";

#[derive(Clone, Default, Serialize, Deserialize)]
struct PendingErase {
    /// A full wipe's one retry of a read macOS refused in this launch, used
    /// by the erase's next run: a later run, such as the next read of the
    /// saved sign-in, keeps a refusal the person repeated.
    explicit: bool,
    /// The accounts the device remembered when the erase was asked for.
    accounts: BTreeSet<String>,
    /// The latest place it was asked for at: it leaves the entries saves
    /// asked for after it wrote.
    order: Order,
    /// Whether that place's page was numbered after every entry this erase
    /// can find (see [`erase`]).
    #[serde(default)]
    proven: bool,
    /// Which recording it holds, so a run leaves one recorded while it ran
    /// pending; 0 for one recorded in an earlier launch.
    #[serde(skip)]
    recording: u64,
}

pub static COORDINATOR: Coordinator = Coordinator::new();

pub const COORDINATOR_FILE_NAME: &str = "credential-changes.json";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // The order stays valid after a panic in another change.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Milliseconds since the Unix epoch, 0 before it.
fn clock() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| u64::try_from(since.as_millis()).unwrap_or(u64::MAX))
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
            state: Mutex::new(State {
                recorded: 0,
                saved_at: BTreeMap::new(),
                read: None,
                kept: Kept {
                    saved: BTreeSet::new(),
                    erase: None,
                    unknown: false,
                    erased_through: (0, 0),
                    page: 0,
                },
            }),
            file: OnceLock::new(),
        }
    }

    /// Keeps the state in `path` from now on, resuming what it holds. Called
    /// once, at setup, before any credential command.
    pub fn keep_in(&self, path: PathBuf) {
        let kept = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Kept::default()),
            Err(error) => Err(error.to_string()),
        };
        let mut state = lock(&self.state);
        match kept {
            Ok(kept) => state.kept = kept,
            Err(error) => {
                tracing::error!("Credential changes file unreadable ({error}); loading no saved sign-in until an erase or a save");
                state.kept.unknown = true;
            }
        }
        drop(state);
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

    /// The number of a page that asks for its first save or erase, `known`
    /// naming the accounts the page remembers.
    pub fn begin_page(&self, store: &impl SecretStore, known: &[String]) -> CredentialPage {
        self.begin_page_at(store, known, clock())
    }

    /// The number of a page that begins at `clock` milliseconds: later than
    /// every number the file kept or a request carried, than the place in
    /// every saved entry the app finds, and not before the clock. The file
    /// can be lost, unreadable or older than the store, and the clock set
    /// back, so the first page of a launch reads the entries' places, as an
    /// erase finds the entries, by the store's own listing, the pointer, the
    /// names the file kept and `known`: a store that lists nothing (Windows)
    /// is asked for no other name. A later page reads them again while one
    /// could not be read, or for an account `known` adds. Only a number given
    /// once every entry was read is proven: an erase on its page then spares
    /// an entry with a later place as a later save's (see [`erase`]).
    pub fn begin_page_at(&self, store: &impl SecretStore, known: &[String], clock: u64) -> CredentialPage {
        let names = {
            let state = lock(&self.state);
            let known: BTreeSet<String> = known.iter().filter(|name| holds_credentials(name)).cloned().collect();
            let unread = state.read.as_ref().is_none_or(|read| !known.is_subset(read));
            unread.then(|| known.into_iter().chain(state.kept.saved.iter().cloned()).collect::<BTreeSet<_>>())
        };
        let written = names.map(|names| latest_written(store, &names));
        let mut state = lock(&self.state);
        let proven = match written {
            Some((latest, read)) => {
                state.kept.page = state.kept.page.max(latest.map_or(0, |(page, _)| page));
                let proven = read.is_some();
                if let Some(read) = read {
                    state.read.get_or_insert_default().extend(read);
                }
                proven
            }
            None => true,
        };
        state.kept.page = state.kept.page.saturating_add(1).max(clock);
        // The answer stands either way: the entries' places and the clock
        // still order it without the file.
        let _ = self.persist(&state);
        CredentialPage { page: state.kept.page, proven }
    }

    /// A place later than every one asked for so far, as a page asking now
    /// would give it.
    #[cfg(test)]
    pub fn ticket(&self) -> Order {
        let mut state = lock(&self.state);
        state.recorded += 1;
        (state.kept.page.max(1), state.recorded)
    }

    /// Saves, at the place `order` its page asked for it at, unless an erase
    /// asked for after it, or a save of the same account asked for after it,
    /// was recorded or already ran: then it writes nothing and answers false.
    /// A save that such an erase recorded while it wrote answers false too.
    /// Behind another account's later save, it leaves `last_user` there. It
    /// first runs an erase recorded before it, and fails while that erase
    /// fails.
    pub fn save(&self, store: &impl SecretStore, credentials: &StoredCredentials, order: Order) -> Result<bool, String> {
        let account = same_account(&credentials.jid);
        let overtaken = |state: &State| {
            order < state.kept.erased_through || state.saved_at.get(&account).is_some_and(|&saved| saved > order)
        };
        let _store = lock(&self.store);
        if overtaken(&lock(&self.state)) {
            return Ok(false);
        }
        self.run_erase(store).map_err(|error| format!("{EARLIER_ERASE_PENDING_PREFIX}{error}"))?;
        let latest = lock(&self.state).saved_at.values().all(|&saved| saved < order);
        // The pointer this save replaces names the sign-in before it as
        // spelled when saved, maybe by an earlier version: a store that lists
        // nothing (Windows) finds it only by that spelling.
        let replaced = match latest.then(|| store.get(LAST_USER)) {
            Some(Err(error)) if !lists_pointer(&store.names()) => return Err(error),
            Some(read) => read.ok().flatten(),
            None => None,
        };
        {
            let mut state = lock(&self.state);
            if overtaken(&state) {
                return Ok(false);
            }
            state.kept.page = state.kept.page.max(order.0);
            let replaced = replaced.filter(|jid| holds_credentials(jid));
            // Kept only in memory, a replaced name is lost to a restart before
            // the next erase, so such a store writes nothing without the file.
            let loses = replaced.as_ref().is_some_and(|jid| *jid != credentials.jid);
            if loses && self.file.get().is_none() && !lists_pointer(&store.names()) {
                return Err("Credential changes could not be kept: no file for them".to_string());
            }
            // Both names are in the file before anything is written, on every
            // attempt: after a restart, or a failed write of the file, a store
            // that lists nothing still finds each entry by its exact name.
            state.kept.saved.insert(credentials.jid.clone());
            state.kept.saved.extend(replaced);
            self.persist(&state)?;
        }
        // Its place goes into the entry, written in one step with it: an
        // erase orders the entry by it alone, and leaves one it cannot read.
        // Counted only once written: a later save of the account must not be
        // dropped behind a save that failed.
        write_entry(store, credentials, Some(order))?;
        let stands = {
            let mut state = lock(&self.state);
            state.saved_at.insert(account, order);
            order > state.kept.erased_through
        };
        let pointed = if latest && stands { store.set(LAST_USER, &credentials.jid) } else { Ok(()) };
        let mut state = lock(&self.state);
        state.kept.unknown &= !(latest && stands && pointed.is_ok());
        let kept = self.persist(&state);
        pointed.and(kept).map(|()| stands)
    }

    /// Records an erase of every saved sign-in, asked for now on a proven
    /// page, without touching the store, also with no file to keep it.
    #[cfg(test)]
    pub fn record_erase(&self, explicit: bool, accounts: &[String]) -> Result<(), String> {
        let order = self.ticket();
        self.enter(explicit, accounts, order, true)
    }

    /// Records an erase of every saved sign-in asked for at `order`, without
    /// touching the store: it removes every entry not written by a save asked
    /// for after it, whenever it arrives, so one arriving again, or late, or
    /// after a restart, erases no later save. `proven` says its page's number
    /// was (see [`CredentialPage`]); naming an account whose entry this
    /// launch's numbers did not read leaves it unproven. An erase still
    /// pending gains its accounts and, when it was asked for later, its place,
    /// whether that is proven, and a full wipe's retry; one arriving again
    /// grants no second retry. An error, though recorded for this launch, when no file keeps
    /// it: its page keeps its own copy then.
    pub fn record(&self, explicit: bool, accounts: &[String], order: Order, proven: bool) -> Result<(), String> {
        self.enter(explicit, accounts, order, proven)?;
        if self.file.get().is_none() {
            return Err("Credential changes could not be kept: no file for them".to_string());
        }
        Ok(())
    }

    /// `record`, answering only whether the file, if any, was written.
    fn enter(&self, explicit: bool, accounts: &[String], order: Order, proven: bool) -> Result<(), String> {
        let mut state = lock(&self.state);
        let accounts: BTreeSet<String> = accounts.iter().filter(|account| holds_credentials(account)).cloned().collect();
        // Only this launch's numbers read entries here; one from a page of an
        // earlier launch comes with the proof that launch gave it.
        let proven = proven && state.read.as_ref().is_none_or(|read| accounts.is_subset(read));
        state.kept.page = state.kept.page.max(order.0);
        let later = order > state.kept.erased_through;
        state.kept.erased_through = state.kept.erased_through.max(order);
        state.recorded += 1;
        let recording = state.recorded;
        let erase = state.kept.erase.get_or_insert_with(|| PendingErase { order, proven, ..PendingErase::default() });
        erase.explicit |= explicit && later;
        erase.accounts.extend(accounts);
        if order > erase.order {
            erase.order = order;
            erase.proven = proven;
        } else if order == erase.order {
            erase.proven |= proven;
        }
        erase.recording = recording;
        self.persist(&state)
    }

    /// Records the erase a page asked for, as `record` does, then starts it on
    /// the blocking pool with `erase`, which runs it on a store: a delete that
    /// reached the app before this request found nothing to erase. Answers
    /// the record at once; the erase goes on after.
    pub fn record_and_start(
        &'static self,
        explicit: bool,
        accounts: &[String],
        order: Order,
        proven: bool,
        erase: impl FnOnce(&'static Coordinator) -> Result<(), String> + Send + 'static,
    ) -> (Result<(), String>, tauri::async_runtime::JoinHandle<()>) {
        let recorded = self.record(explicit, accounts, order, proven);
        let erasing = tauri::async_runtime::spawn_blocking(move || {
            if let Err(e) = erase(self) {
                tracing::error!("Keychain: erase failed: {e}");
            }
        });
        (recorded, erasing)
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
        let (recording, known, order, proven, retry) = {
            let mut state = lock(&self.state);
            let saved = state.kept.saved.clone();
            let Some(pending) = state.kept.erase.as_mut() else {
                return Ok(());
            };
            let known: Vec<String> = pending.accounts.iter().cloned().chain(saved).collect();
            (pending.recording, known, pending.order, pending.proven, std::mem::take(&mut pending.explicit))
        };
        #[cfg(any(target_os = "macos", test))]
        if retry {
            store.retry_denied_access(LAST_USER)?;
        }
        #[cfg(not(any(target_os = "macos", test)))]
        let _ = retry;
        let stays = erase(store, &known, order, proven)?;
        let mut state = lock(&self.state);
        if state.kept.erase.as_ref().is_none_or(|still| still.recording != recording) {
            return Ok(());
        }
        // No save writes while this runs: every sign-in it knew of is gone,
        // but for those saves asked for after it wrote.
        state.kept.erase = None;
        state.kept.saved.retain(|name| stays.contains_key(name));
        state.kept.unknown = false;
        self.persist(&state)
    }

    /// Loads the latest sign-in once any pending erase has run: after a
    /// restart that came before a logout's erase, the password it removes
    /// is never loaded.
    pub fn load(&self, store: &impl SecretStore) -> Result<Option<StoredCredentials>, String> {
        self.erase(store)?;
        if lock(&self.state).kept.unknown {
            return Ok(None);
        }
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
    use super::{secret_account, CredentialPage, SecretKind, SecretStore, StoredCredentials, COORDINATOR};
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

    /// The number of a page that asks for its first save or erase (see
    /// [`super::Coordinator::begin_page`]).
    #[tauri::command]
    pub async fn begin_credential_page(accounts: Vec<String>) -> Result<CredentialPage, String> {
        blocking("number a page", move || Ok(COORDINATOR.begin_page(&IosKeychain, &accounts))).await
    }

    /// Saves at the place `seq` on page `page` (see [`super::Order`]).
    #[tauri::command]
    pub async fn save_credentials(
        jid: String,
        password: String,
        server: Option<String>,
        page: u64,
        seq: u64,
    ) -> Result<bool, String> {
        let credentials = StoredCredentials { jid, password, server };
        blocking("save", move || COORDINATOR.save(&IosKeychain, &credentials, (page, seq))).await
    }

    #[tauri::command]
    pub async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
        blocking("read", || COORDINATOR.load(&IosKeychain)).await
    }

    /// Records a logout's erase without waiting for the keychain, then
    /// starts it: a delete that reached the app first found nothing to erase.
    #[tauri::command]
    pub fn record_credential_erase(explicit: bool, accounts: Vec<String>, page: u64, seq: u64, proven: bool) -> Result<(), String> {
        COORDINATOR
            .record_and_start(explicit, &accounts, (page, seq), proven, |coordinator| coordinator.erase(&IosKeychain))
            .0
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
        /// Accounts a read fails for, as a locked or refused item's does.
        unreadable: RefCell<BTreeSet<String>>,
    }

    impl SecretStore for FakeStore {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            if self.unreadable.borrow().contains(account) {
                return Err("unreadable".to_string());
            }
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
        /// A launch of the app with a page open, numbered as the app numbers it.
        fn launch(&self, store: &impl SecretStore) -> Coordinator {
            let coordinator = Coordinator::new();
            coordinator.keep_in(self.file());
            coordinator.begin_page(store, &[]);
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
        let first = scratch.launch(&FakeStore::default());
        let store = LogoutDuringWrite { store: FakeStore::default(), logout: &first, during: "alex@bücher.example" };
        assert!(saved(&first, &store, &bob()));
        let idn = StoredCredentials { jid: "alex@bücher.example".to_string(), ..alice() };
        assert!(!saved(&first, &store, &idn));
        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
        let store = Unlisted(store.store);
        drop(first);

        scratch.launch(&store).erase(&store).unwrap();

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
        let first = scratch.launch(&store);
        assert!(saved(&first, &store, &bob()));
        first.record_erase(false, &["alex@xn--bcher-kva.example".to_string()]).unwrap();
        drop(first);

        scratch.launch(&store).erase(&store).unwrap();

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
        let first = scratch.launch(&store);
        assert!(saved(&first, &store, &alice()));
        first.record_erase(false, &[]).unwrap();
        drop(first);

        assert_eq!(scratch.launch(&store).load(&store).unwrap(), None);
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a sign-in saved after the logout, before or after the
    // restart that left its erase pending, stays and stays remembered.
    #[test]
    fn keeps_a_sign_in_saved_after_the_logout_across_a_restart() {
        for saved_before_restart in [true, false] {
            let scratch = Scratch::new("save-after-logout");
            let store = FakeStore::default();
            let first = scratch.launch(&store);
            assert!(saved(&first, &store, &alice()));
            first.record_erase(false, &[]).unwrap();
            if saved_before_restart {
                assert!(saved(&first, &store, &bob()));
            }
            drop(first);

            let second = scratch.launch(&store);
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
    fn keeps_an_erase_pending_and_saves_nothing_until_it_succeeds() {
        let scratch = Scratch::new("failed-erase");
        let mut store = FakeStore { failing_delete: Some("alice@example.com"), ..FakeStore::default() };
        let first = scratch.launch(&store);
        assert!(saved(&first, &store, &alice()));
        first.record_erase(false, &[]).unwrap();
        assert_eq!(first.erase(&store).unwrap_err(), "denied");
        // The sign-in form reads this prefix to say why Remember me failed.
        let ticket = first.ticket();
        assert_eq!(first.save(&store, &bob(), ticket).unwrap_err(), "earlier-erase-pending:denied");
        drop(first);

        store.failing_delete = None;
        scratch.launch(&store).erase(&store).unwrap();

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
            failures: std::cell::Cell<usize>,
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
        }
        let coordinator = Coordinator::new();
        let store = Recovering { store: FakeStore::default(), failures: std::cell::Cell::new(1) };
        assert!(saved(&coordinator, &store, &alice()));
        coordinator.record_erase(false, &[]).unwrap();
        assert!(coordinator.erase(&store).is_err());
        assert_eq!(left(&store.store), ["alice@example.com", "last_user"]);

        coordinator.erase(&store).unwrap();
        assert!(left(&store.store).is_empty(), "{:?}", left(&store.store));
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
            let first = scratch.launch(&store);
            assert!(saved(&first, &store, &alice()));
            first.record_erase(explicit, &[]).unwrap();
            first.record_erase(false, &[]).unwrap();
            drop(first);

            scratch.launch(&store).erase(&store).unwrap();

            assert_eq!(*store.retried.borrow(), retried, "{explicit}");
            assert!(left(&store.store).is_empty(), "{explicit}: {:?}", left(&store.store));
        }
    }

    // FLM-2197 review: a file that cannot be read may have held an erase. The
    // app loads no saved sign-in, through restarts and a save that left the
    // pointer where it was, and erases nothing unasked; a logout still erases,
    // and the next sign-in saved is loaded again.
    #[test]
    fn withholds_the_saved_sign_in_without_erasing_when_its_file_is_unreadable() {
        let scratch = Scratch::new("unreadable");
        let mut store = FakeStore::default();
        save(&store, &alice()).unwrap();
        std::fs::create_dir_all(&scratch.0).unwrap();
        std::fs::write(scratch.file(), b"{\"erase\":").unwrap();

        let first = scratch.launch(&store);
        assert_eq!(first.load(&store).unwrap(), None);
        assert_eq!(left(&store), ["alice@example.com", "last_user"]);
        store.failing_set = Some(LAST_USER);
        let ticket = first.ticket();
        assert!(first.save(&store, &bob(), ticket).is_err());
        store.failing_set = None;
        drop(first);

        let second = scratch.launch(&store);
        assert_eq!(second.load(&store).unwrap(), None);
        assert_eq!(left(&store), ["alice@example.com", "bob@example.com", "last_user"]);
        second.record_erase(false, &[]).unwrap();
        second.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
        assert!(saved(&second, &store, &bob()));
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197: without a pending erase, an erase asks nothing of the store,
    // so a logout with nothing saved shows no macOS authorization prompt, nor
    // does the sign-in form, which runs any pending erase on every start.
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
        let scratch = Scratch::new("nothing-pending");
        let coordinator = scratch.launch(&FakeStore::default());
        coordinator.erase(&Untouchable).unwrap();

        coordinator.record_erase(false, &[]).unwrap();
        coordinator.erase(&FakeStore::default()).unwrap();
        coordinator.erase(&Untouchable).unwrap();
        drop(coordinator);
        scratch.launch(&FakeStore::default()).erase(&Untouchable).unwrap();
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
            store.duplicated.set(true);
            coordinator.record_erase(false, &[]).unwrap();
            if save_after_logout {
                assert!(saved(&coordinator, &store, &bob()));
            }

            coordinator.erase(&store).unwrap();

            if save_after_logout {
                assert_eq!(left(&store.store), ["bob@example.com", "last_user"]);
                assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
            } else {
                assert!(left(&store.store).is_empty(), "{:?}", left(&store.store));
            }
        }

        // The duplicate appears after bob's save, and an erase asked for
        // before it arrives: bob stays, and the pointer names him again.
        let scratch = Scratch::new("duplicated-pointer-earlier-request");
        let store = Duplicated { store: FakeStore::default(), duplicated: false.into() };
        let coordinator = scratch.launch(&store);
        let page_1 = coordinator.begin_page(&store, &[]).page;
        assert!(coordinator.save(&store, &alice(), (page_1, 1)).unwrap());
        let page_2 = coordinator.begin_page(&store, &[]).page;
        assert!(coordinator.save(&store, &bob(), (page_2, 1)).unwrap());
        store.duplicated.set(true);
        coordinator.record(false, &[], (page_1, 2), true).unwrap();
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store.store), ["bob@example.com", "last_user"]);
        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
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
    fn a_later_erase_removes_a_sign_in_saved_after_an_earlier_one() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        assert!(saved(&coordinator, &store, &alice()));
        coordinator.record_erase(false, &[]).unwrap();
        assert!(saved(&coordinator, &store, &bob()));

        coordinator.record_erase(true, &[]).unwrap();
        coordinator.erase(&store).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: an app that quits after a save wrote its entry, before
    // the app kept anything more about it, loses neither the sign-in saved
    // after a logout nor the exact spelling a store that lists nothing
    // (Windows) erases it by, whether the logout overtook the save or came
    // after the restart.
    #[test]
    fn keeps_a_save_interrupted_after_its_write_in_order_across_a_restart() {
        struct QuitAfterWrite<'a> {
            store: FakeStore,
            logout: Option<&'a Coordinator>,
            after: &'static str,
        }
        impl SecretStore for QuitAfterWrite<'_> {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                if a == self.after {
                    if let Some(logout) = self.logout {
                        logout.record_erase(false, &["alex@xn--bcher-kva.example".to_string()]).unwrap();
                    }
                }
                self.store.set(a, v)?;
                assert_ne!(a, self.after, "the app quits");
                Ok(())
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.store.delete(a)
            }
            fn names(&self) -> Result<Vec<String>, String> {
                self.store.names()
            }
        }
        let quit = |coordinator: &Coordinator, store: &QuitAfterWrite, credentials: &StoredCredentials| {
            let ticket = coordinator.ticket();
            let run = std::panic::AssertUnwindSafe(|| coordinator.save(store, credentials, ticket));
            assert!(std::panic::catch_unwind(run).is_err());
        };

        let scratch = Scratch::new("quit-after-save");
        let first = scratch.launch(&FakeStore::default());
        let store = QuitAfterWrite { store: FakeStore::default(), logout: None, after: "bob@example.com" };
        assert!(saved(&first, &store, &alice()));
        first.record_erase(false, &[]).unwrap();
        quit(&first, &store, &bob());
        drop(first);
        let second = scratch.launch(&store);
        second.load(&store).unwrap();
        assert_eq!(left(&store.store), ["bob@example.com"]);
        drop(second);

        for logout_during_write in [true, false] {
            let scratch = Scratch::new("quit-after-idn-save");
            let first = scratch.launch(&store);
            let logout = logout_during_write.then_some(&first);
            let store = QuitAfterWrite { store: FakeStore::default(), logout, after: "alex@bücher.example" };
            assert!(saved(&first, &store, &bob()));
            quit(&first, &store, &StoredCredentials { jid: "alex@bücher.example".to_string(), ..alice() });
            let store = Unlisted(store.store);
            drop(first);
            let second = scratch.launch(&store);
            if !logout_during_write {
                second.record_erase(false, &["alex@xn--bcher-kva.example".to_string()]).unwrap();
            }
            second.erase(&store).unwrap();
            assert!(left(&store.0).is_empty(), "{logout_during_write}: {:?}", left(&store.0));
        }
    }

    // FLM-2197 review: Windows compares credential names without case, so two
    // spellings that differ only in case are one item. A save after the logout
    // in another case stays, and a save of the account in another case asked
    // for before it, arriving later, does not replace its password.
    #[test]
    fn orders_saves_of_one_account_spelled_in_other_cases() {
        struct Caseless(FakeStore);
        impl SecretStore for Caseless {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.0.get(&a.to_lowercase())
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.0.set(&a.to_lowercase(), v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                self.0.delete(&a.to_lowercase())
            }
        }
        let coordinator = Coordinator::new();
        let store = Caseless(FakeStore::default());
        assert!(saved(&coordinator, &store, &StoredCredentials { jid: "Alice@Example.com".to_string(), ..alice() }));
        coordinator.record_erase(false, &[]).unwrap();
        let earlier = coordinator.ticket();
        let changed = StoredCredentials { password: "changed".to_string(), ..alice() };
        assert!(saved(&coordinator, &store, &changed));
        coordinator.erase(&store).unwrap();

        let older = StoredCredentials { jid: "ALICE@EXAMPLE.COM".to_string(), ..alice() };
        assert!(!coordinator.save(&store, &older, earlier).unwrap());

        assert_eq!(left(&store.0), ["alice@example.com", "last_user"]);
        assert_eq!(load(&store).unwrap().unwrap().password, "changed");
    }

    // FLM-2197 review: a full wipe may retry a read macOS refused once; a
    // refusal the person repeats stays, so the next automatic read of the
    // saved sign-in asks no more. A new full wipe may retry again.
    #[test]
    fn retries_a_refused_read_once_per_full_wipe() {
        struct Refusing {
            store: FakeStore,
            retried: std::cell::Cell<usize>,
        }
        impl SecretStore for Refusing {
            fn get(&self, a: &str) -> Result<Option<String>, String> {
                self.store.get(a)
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> {
                self.store.set(a, v)
            }
            fn delete(&self, a: &str) -> Result<(), String> {
                if a == "alice@example.com" {
                    return Err("refused".into());
                }
                self.store.delete(a)
            }
            fn names(&self) -> Result<Vec<String>, String> {
                self.store.names()
            }
            fn retry_denied_access(&self, _: &str) -> Result<(), String> {
                self.retried.set(self.retried.get() + 1);
                Ok(())
            }
        }
        let scratch = Scratch::new("full-wipe-retry");
        let coordinator = scratch.launch(&FakeStore::default());
        let store = Refusing { store: FakeStore::default(), retried: 0.into() };
        assert!(saved(&coordinator, &store, &alice()));
        let wipe_1 = coordinator.ticket();
        coordinator.record(true, &[], wipe_1, true).unwrap();
        assert_eq!(coordinator.erase(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 1);

        assert_eq!(coordinator.load(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 1);

        // The page sends a request again until it sees it confirmed.
        coordinator.record(true, &[], wipe_1, true).unwrap();
        assert_eq!(coordinator.erase(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 1);

        coordinator.record(true, &[], coordinator.ticket(), true).unwrap();
        assert_eq!(coordinator.erase(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 2);
    }

    // FLM-2197 review: a page sends an erase request again until it sees
    // the app confirm it, also after a reload or a restart, so a request may
    // arrive again after the next sign-in was saved. It must not erase that
    // sign-in, while a request asked for later still does.
    #[test]
    fn erases_no_later_sign_in_for_an_erase_request_sent_again() {
        let scratch = Scratch::new("erase-request-again");
        let store = FakeStore::default();
        let first = scratch.launch(&store);
        assert!(saved(&first, &store, &alice()));
        let logout_1 = first.ticket();
        first.record(false, &[], logout_1, true).unwrap();
        first.erase(&store).unwrap();
        assert!(saved(&first, &store, &bob()));

        first.record(false, &[], logout_1, true).unwrap();
        first.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        drop(first);

        let second = scratch.launch(&store);
        second.record(false, &[], logout_1, true).unwrap();
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");

        second.record(false, &[], second.ticket(), true).unwrap();
        second.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: messages in flight can reach the app in any order, also
    // those of a page a reload replaced. A save its page asked for before the
    // latest erase, reaching the app after that erase, saves nothing; one
    // asked for after it saves the same sign-in however often it arrives.
    #[test]
    fn saves_nothing_from_a_save_asked_for_before_the_latest_erase() {
        let scratch = Scratch::new("save-before-erase");
        let coordinator = scratch.launch(&FakeStore::default());
        let store = FakeStore::default();
        let save_a = coordinator.ticket();
        coordinator.record(false, &[], coordinator.ticket(), true).unwrap();
        coordinator.erase(&store).unwrap();

        assert_eq!(coordinator.save(&store, &alice(), save_a), Ok(false));
        assert!(left(&store).is_empty(), "{:?}", left(&store));

        let save_b = coordinator.ticket();
        assert_eq!(coordinator.save(&store, &bob(), save_b), Ok(true));
        assert_eq!(coordinator.save(&store, &bob(), save_b), Ok(true));
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        assert_eq!(coordinator.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: a save wrote its password, but its answer never
    // reached the page, which logs out and quits. That save was asked for
    // before the logout and so stays before it: the restarted app still
    // erases it.
    #[test]
    fn erases_a_save_whose_answer_never_came_after_a_restart() {
        let scratch = Scratch::new("save-answer-lost");
        let store = FakeStore::default();
        let first = scratch.launch(&store);
        assert!(saved(&first, &store, &alice()));
        first.record(false, &[], first.ticket(), true).unwrap();
        drop(first);

        let second = scratch.launch(&store);
        assert_eq!(second.load(&store).unwrap(), None);
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a logout's erase request that missed its deadline
    // reaches the app after the next logout's and after the next sign-in was
    // saved. It erases nothing saved after it, also after a restart.
    #[test]
    fn takes_no_erase_from_a_request_a_later_one_overtook() {
        let scratch = Scratch::new("erase-request-overtaken");
        let store = FakeStore::default();
        let first = scratch.launch(&store);
        assert!(saved(&first, &store, &alice()));
        let logout_1 = first.ticket();
        first.record(false, &[], first.ticket(), true).unwrap();
        first.erase(&store).unwrap();
        assert!(saved(&first, &store, &bob()));

        first.record(false, &[], logout_1, true).unwrap();
        first.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        drop(first);

        let second = scratch.launch(&store);
        second.record(false, &[], logout_1, true).unwrap();
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: a page keeps its erase request until the app confirms
    // it, so one can arrive after restarts and after a later page saved bob.
    // It erases what was saved before it but leaves bob and his pointer, also
    // while bob's save waits for the store; one asked for after bob's save
    // erases him.
    #[test]
    fn a_request_kept_over_a_restart_leaves_the_sign_in_a_later_page_saved() {
        let scratch = Scratch::new("kept-request-earlier-page");
        let store = FakeStore::default();
        let first = scratch.launch(&store);
        assert!(saved(&first, &store, &alice()));
        let logout_1 = first.ticket();
        drop(first);
        let second = scratch.launch(&store);
        assert!(saved(&second, &store, &bob()));
        drop(second);
        let third = scratch.launch(&store);
        third.record(false, &[], logout_1, true).unwrap();
        third.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        assert_eq!(third.load(&store).unwrap().unwrap().jid, "bob@example.com");

        third.record(false, &[], third.ticket(), true).unwrap();
        third.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));

        let scratch = Scratch::new("kept-request-during-save");
        let store = FakeStore::default();
        let first = scratch.launch(&store);
        let logout_1 = first.ticket();
        drop(first);
        let second = scratch.launch(&store);
        let save_bob = second.ticket();
        second.record(false, &[], logout_1, true).unwrap();
        assert!(second.save(&store, &bob(), save_bob).unwrap());
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: on one page, an erase asked for at its second place
    // arrives after a restart, behind bob's save at its fifth: bob and his
    // pointer stay. An erase asked for at its sixth erases him.
    #[test]
    fn a_request_kept_over_a_restart_leaves_the_sign_in_its_own_page_saved_after_it() {
        let scratch = Scratch::new("kept-request-same-page");
        let store = FakeStore::default();
        let first = scratch.launch(&store);
        let page = first.begin_page(&store, &[]).page;
        assert!(first.save(&store, &alice(), (page, 1)).unwrap());
        first.record(false, &[], (page, 4), true).unwrap();
        assert!(first.save(&store, &bob(), (page, 5)).unwrap());
        drop(first);
        let second = scratch.launch(&store);
        second.record(false, &[], (page, 2), true).unwrap();
        second.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");

        second.record(false, &[], (page, 6), true).unwrap();
        second.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a later save writes its entry, then the app quits, or
    // fails to write the pointer, before anything else is kept. An erase
    // asked for before that save, arriving after the restart, leaves it and
    // names it again so that it loads, whether the erase removes the sign-in
    // the pointer still names or was asked for before it too.
    #[test]
    fn an_earlier_request_leaves_a_save_cut_short_after_its_entry() {
        for erase_before_alice in [false, true] {
            let scratch = Scratch::new("save-cut-short");
            let mut store = FakeStore::default();
            let first = scratch.launch(&store);
            let logout = first.ticket();
            assert!(saved(&first, &store, &alice()));
            let logout = if erase_before_alice { logout } else { first.ticket() };
            drop(first);
            let second = scratch.launch(&store);
            store.failing_set = Some(LAST_USER);
            assert!(second.save(&store, &bob(), second.ticket()).is_err());
            assert_eq!(load(&store).unwrap().unwrap().jid, "alice@example.com");
            drop(second);
            store.failing_set = None;
            let third = scratch.launch(&store);
            third.record(false, &[], logout, true).unwrap();
            third.erase(&store).unwrap();
            let kept: &[&str] =
                if erase_before_alice { &["alice@example.com", "bob@example.com", "last_user"] } else { &["bob@example.com", "last_user"] };
            assert_eq!(left(&store), kept, "{erase_before_alice}");
            assert_eq!(third.load(&store).unwrap().unwrap().jid, "bob@example.com", "{erase_before_alice}");
        }
    }

    // FLM-2197 review: an iPhone keychain keeps Alice@example.com apart from
    // alice@example.com. An erase asked for between their saves erases the
    // older entry and leaves the later one, by its own place, not its name.
    #[test]
    fn an_earlier_request_erases_an_older_entry_beside_a_later_one_of_the_same_account() {
        let scratch = Scratch::new("older-entry-same-account");
        let store = FakeStore::default();
        let older = StoredCredentials { jid: "Alice@example.com".to_string(), ..alice() };
        let coordinator = scratch.launch(&store);
        assert!(saved(&coordinator, &store, &older));
        let logout = coordinator.ticket();
        assert!(saved(&coordinator, &store, &alice()));
        coordinator.record(false, &[], logout, true).unwrap();
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store), ["alice@example.com", "last_user"]);
    }

    // FLM-2197 review: the app's file can be lost, or older than the store,
    // and the clock set back, so a page numbered from the file and the clock
    // alone would put a logout before the password an earlier page saved,
    // and an erase that page asked for after the password saved since. The
    // first page of a launch numbers itself after the place in every entry
    // the app finds, by the store's listing or, where the store lists
    // nothing (Windows), the pointer: its logout erases alice, and a late
    // erase from alice's page leaves bob, saved on the new page.
    fn numbers_a_page_after_every_saved_entry(store: &impl SecretStore, left: impl Fn() -> Vec<String>, case: &str) {
        let scratch = Scratch::new("file-lost");
        let first = Coordinator::new();
        first.keep_in(scratch.file());
        assert_eq!(first.begin_page_at(store, &[], 1_000).page, 1_000);
        assert_eq!(first.begin_page_at(store, &[], 900).page, 1_001, "a clock set back");
        let older_file = std::fs::read(scratch.file()).unwrap();
        let page_1 = first.begin_page_at(store, &[], 5_000).page;
        assert!(first.save(store, &alice(), (page_1, 1)).unwrap());
        drop(first);
        if case.contains("lost") {
            std::fs::remove_dir_all(&scratch.0).unwrap();
        } else {
            std::fs::write(scratch.file(), &older_file).unwrap();
        }

        let second = Coordinator::new();
        second.keep_in(scratch.file());
        let page_2 = second.begin_page_at(store, &[], 4_000).page;
        assert_eq!(page_2, page_1 + 1, "{case}");
        if case.contains("logout") {
            second.record(false, &[], (page_2, 1), true).unwrap();
            second.erase(store).unwrap();
            assert!(left().is_empty(), "{case}: {:?}", left());
        } else {
            assert!(second.save(store, &bob(), (page_2, 1)).unwrap());
            second.record(false, &[], (page_1, 2), true).unwrap();
            second.erase(store).unwrap();
            assert_eq!(left(), ["bob@example.com", "last_user"], "{case}");
            assert_eq!(second.load(store).unwrap().unwrap().jid, "bob@example.com", "{case}");
        }
    }

    #[test]
    fn numbers_a_page_after_every_saved_entry_when_the_file_is_lost_and_the_clock_set_back() {
        for case in ["lost, logout", "older, logout", "lost, late erase", "older, late erase"] {
            let store = FakeStore::default();
            numbers_a_page_after_every_saved_entry(&store, || left(&store), case);
            let store = Unlisted(FakeStore::default());
            numbers_a_page_after_every_saved_entry(&store, || left(&store.0), &format!("{case}, unlisted"));
        }
    }

    // FLM-2197 review: a page numbered without reading every entry, or
    // before the app knew an account the erase names, can come before an
    // entry saved ahead of the logout, so its erase must not spare that
    // entry as a later save's. With alice's entry unreadable while the page
    // is numbered, the clock numbers it and the logout leaves alice pending
    // until a page that read her erases her. On Windows, bob's save cut short
    // before its pointer leaves bob reachable only by name: a page numbered
    // with bob's name erases him, and one numbered without it leaves him
    // pending, as does an erase whose order the webview could not read.
    #[test]
    fn spares_no_entry_for_an_erase_on_a_page_that_did_not_read_it() {
        let scratch = Scratch::new("unproven-page");
        let store = FakeStore::default();
        let first = scratch.launch(&store);
        let page_1 = first.begin_page_at(&store, &[], 5_000).page;
        assert!(first.save(&store, &alice(), (page_1, 1)).unwrap());
        drop(first);
        std::fs::remove_dir_all(&scratch.0).unwrap();
        let second = Coordinator::new();
        second.keep_in(scratch.file());
        store.unreadable.borrow_mut().insert("alice@example.com".to_string());
        let unproven = second.begin_page_at(&store, &[], 4_000);
        assert_eq!(unproven, CredentialPage { page: 4_000, proven: false });
        store.unreadable.borrow_mut().clear();
        second.record(false, &[], (unproven.page, 1), unproven.proven).unwrap();
        assert!(second.erase(&store).is_err());
        assert_eq!(left(&store), ["alice@example.com", "last_user"]);
        assert!(second.load(&store).is_err());
        let proven = second.begin_page_at(&store, &[], 4_100);
        assert_eq!(proven, CredentialPage { page: page_1 + 1, proven: true });
        second.record(false, &[], (proven.page, 1), proven.proven).unwrap();
        second.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));

        for named in [true, false] {
            let scratch = Scratch::new("unproven-page-unlisted");
            let mut store = Unlisted(FakeStore::default());
            let first = Coordinator::new();
            first.keep_in(scratch.file());
            let page_a = first.begin_page_at(&store, &[], 5_000).page;
            assert!(first.save(&store, &alice(), (page_a, 1)).unwrap());
            let page_b = first.begin_page_at(&store, &[], 6_000).page;
            store.0.failing_set = Some("last_user");
            assert!(first.save(&store, &bob(), (page_b, 1)).is_err());
            store.0.failing_set = None;
            drop(first);
            std::fs::remove_dir_all(&scratch.0).unwrap();
            assert_eq!(left(&store.0), ["alice@example.com", "bob@example.com", "last_user"]);

            let second = Coordinator::new();
            second.keep_in(scratch.file());
            let bob_name = ["bob@example.com".to_string()];
            let known: &[String] = if named { &bob_name } else { &[] };
            let page = second.begin_page_at(&store, known, 4_000);
            second.record(false, &bob_name, (page.page, 1), page.proven).unwrap();
            if named {
                assert_eq!(page, CredentialPage { page: page_b + 1, proven: true });
                second.erase(&store).unwrap();
                assert!(left(&store.0).is_empty(), "{:?}", left(&store.0));
            } else {
                assert_eq!(page, CredentialPage { page: page_a + 1, proven: true });
                assert!(second.erase(&store).is_err());
                assert!(left(&store.0).contains(&"bob@example.com".to_string()), "{:?}", left(&store.0));
                let later = second.begin_page_at(&store, &bob_name, 4_100);
                assert_eq!(later, CredentialPage { page: page_b + 1, proven: true });
                second.record(false, &bob_name, (later.page, 1), later.proven).unwrap();
                second.erase(&store).unwrap();
                assert!(left(&store.0).is_empty(), "{:?}", left(&store.0));
            }
        }
    }

    // FLM-2197 review: Linux can hold an account's entry more than once.
    // Reading picks the copy with the latest place, one an earlier version
    // wrote counting as the earliest, and an erase that keeps a later save
    // removes only the copies proven older and the duplicates of that save.
    // A copy whose place does not parse decides nothing: reading reports the
    // copies ambiguous, and the erase keeps it.
    #[test]
    fn orders_the_copies_of_one_entry_only_by_places_that_parse() {
        let entry = |order: Order| serde_json::to_string(&Entry { credentials: &bob(), order: Some(order) }).unwrap();
        let earlier_version = serde_json::to_string(&bob()).unwrap();
        let (older, kept, later) = (entry((5_000, 1)), entry((6_000, 1)), entry((7_000, 1)));
        let unparsed = kept.replacen(r#""order":["#, r#""order":"["#, 1);
        assert_eq!(latest_copy(vec![earlier_version.clone(), kept.clone(), older.clone()]), Some(kept.clone()));
        assert_eq!(latest_copy(vec![earlier_version.clone()]), Some(earlier_version.clone()));
        assert_eq!(latest_copy(vec![older.clone(), unparsed.clone()]), None);

        let marked = std::cell::Cell::new(false);
        let erases = |copy: &str| erases_copy(copy, (6_000, 1), &marked);
        assert_eq!(erases(&older), Some(true));
        assert_eq!(erases(&earlier_version), Some(true));
        assert_eq!(erases(&kept), Some(false));
        assert_eq!(erases(&kept), Some(true), "a duplicate of the kept save");
        assert_eq!(erases(&later), None);
        assert_eq!(erases(&unparsed), None);
    }

    // FLM-2197 review: an erase cannot tell an entry it cannot read, or
    // whose place does not parse, from a later save's. Neither the file nor a
    // missing place decides: the entry stays, its pointer too, and the erase
    // stays pending, so nothing loads and no save goes ahead, until the entry
    // reads; older entries of other accounts still go. Then the same erase
    // removes alice's older entry, left by a
    // replacement cut short before its write, and keeps bob's, written by a
    // later save just before a quit, with the file kept or lost.
    #[test]
    fn leaves_an_entry_it_cannot_read_until_it_reads() {
        for case in ["older entry, replacement cut short", "later entry, unreadable", "later entry, place that does not parse"] {
            for file in ["kept", "lost"] {
                let scratch = Scratch::new("unreadable-entry");
                let mut store = FakeStore::default();
                let first = scratch.launch(&store);
                assert!(saved(&first, &store, &alice()));
                let logout = first.ticket();
                let (unreadable, expected): (StoredCredentials, &[&str]) = if case.starts_with("older") {
                    store.failing_set = Some("alice@example.com");
                    assert!(first.save(&store, &alice(), first.ticket()).is_err());
                    store.failing_set = None;
                    (alice(), &[])
                } else {
                    assert!(saved(&first, &store, &bob()));
                    (bob(), &["bob@example.com", "last_user"])
                };
                drop(first);
                if file == "lost" {
                    std::fs::remove_dir_all(&scratch.0).unwrap();
                }
                let second = scratch.launch(&store);
                let written = store.get(&unreadable.jid).unwrap().unwrap();
                if case.ends_with("does not parse") {
                    store.set(&unreadable.jid, &written.replacen(r#""order":["#, r#""order":"["#, 1)).unwrap();
                } else {
                    store.unreadable.borrow_mut().insert(unreadable.jid.clone());
                }
                second.record(false, &[], logout, true).unwrap();
                assert!(second.erase(&store).is_err(), "{case}, file {file}");
                assert_eq!(left(&store), [unreadable.jid.as_str(), "last_user"], "{case}, file {file}");
                assert!(second.load(&store).is_err(), "{case}, file {file}");
                let refused = second.save(&store, &bob(), second.ticket()).unwrap_err();
                assert!(refused.starts_with(EARLIER_ERASE_PENDING_PREFIX), "{case}, file {file}: {refused}");

                store.unreadable.borrow_mut().clear();
                store.set(&unreadable.jid, &written).unwrap();
                second.erase(&store).unwrap();
                assert_eq!(left(&store), expected, "{case}, file {file}");
            }
        }
    }

    // FLM-2197 review: a page whose number the app held back or refused
    // numbers itself by its clock, after the last number it used. Its
    // logout, reaching the app before or after a later page saved bob,
    // erases alice, saved before it, and leaves bob; the app numbers a later
    // page after the number such a request carried.
    #[test]
    fn orders_the_logout_of_a_page_that_numbered_itself_both_ways() {
        for logout_arrives_first in [true, false] {
            let scratch = Scratch::new("self-numbered-page");
            let store = FakeStore::default();
            let coordinator = Coordinator::new();
            coordinator.keep_in(scratch.file());
            let page_1 = coordinator.begin_page_at(&store, &[], 1_000).page;
            assert!(coordinator.save(&store, &alice(), (page_1, 1)).unwrap());
            // The next page got no number; its clock read 2_000.
            let logout = (2_000, 1);
            if logout_arrives_first {
                coordinator.record(false, &[], logout, true).unwrap();
                assert_eq!(coordinator.begin_page_at(&store, &[], 1_500).page, 2_001);
            }
            let page_3 = coordinator.begin_page_at(&store, &[], 2_500).page;
            assert!(coordinator.save(&store, &bob(), (page_3, 1)).unwrap(), "{logout_arrives_first}");
            if !logout_arrives_first {
                coordinator.record(false, &[], logout, true).unwrap();
            }
            coordinator.erase(&store).unwrap();
            assert_eq!(left(&store), ["bob@example.com", "last_user"], "{logout_arrives_first}");
            assert_eq!(coordinator.load(&store).unwrap().unwrap().jid, "bob@example.com");
        }
    }

    // FLM-2197 review: without its file, the app cannot keep an erase across
    // a restart. Recording it says so, every time it arrives, so its page
    // keeps its own copy, while this launch still runs it.
    #[test]
    fn answers_that_an_erase_no_file_keeps_lasts_only_this_launch() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        assert!(saved(&coordinator, &store, &alice()));

        let logout = coordinator.ticket();
        for _ in 0..2 {
            assert!(coordinator.record(false, &[], logout, true).unwrap_err().contains("no file"));
        }
        coordinator.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a page's delete can reach the app before the erase
    // request its page sent first, and so find nothing to erase. The app
    // starts the erase when the request arrives, with no further call.
    #[test]
    fn erases_when_a_request_reaches_the_app_after_its_delete() {
        let scratch = Scratch::new("request-after-delete");
        let coordinator: &'static Coordinator = Box::leak(Box::new(scratch.launch(&FakeStore::default())));
        let store = std::sync::Arc::new(Mutex::new(FakeStore::default()));
        assert!(saved(coordinator, &*lock(&store), &alice()));
        coordinator.erase(&*lock(&store)).unwrap();

        let shared = store.clone();
        let (recorded, erasing) =
            coordinator.record_and_start(false, &[], coordinator.ticket(), true, move |coordinator| coordinator.erase(&*lock(&shared)));
        recorded.unwrap();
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
            unreadable: std::cell::Cell<bool>,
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

        assert!(coordinator.save(&store, &bob(), coordinator.ticket()).is_err());
        coordinator.record_erase(false, &["alex@xn--bcher-kva.example".into()]).unwrap();
        assert!(coordinator.erase(&store).is_err());
        assert_eq!(left(&store.store), ["alex@bücher.example", "last_user"]);

        store.unreadable.set(false);
        coordinator.erase(&store).unwrap();
        assert!(left(&store.store).is_empty(), "{:?}", left(&store.store));
    }

    // FLM-2197 review: on Windows, the pointer an earlier version left is
    // the only exact name of its sign-in. A save that cannot keep that name
    // in its file writes nothing and moves no pointer, on every attempt, so
    // after a restart the logout still finds that sign-in.
    #[test]
    fn keeps_the_name_a_save_replaces_in_its_file_before_writing() {
        let scratch = Scratch::new("name-before-write");
        let store = Unlisted(FakeStore::default());
        let earlier = StoredCredentials { jid: "alex@bücher.example".into(), password: "old".into(), server: None };
        save(&store, &earlier).unwrap();
        // No path for the file at all.
        let fileless = Coordinator::new();
        assert!(fileless.save(&store, &bob(), fileless.ticket()).is_err());
        assert_eq!(left(&store.0), ["alex@bücher.example", "last_user"]);
        let first = scratch.launch(&store);
        // A file where its folder belongs: the coordinator's file cannot be written.
        std::fs::remove_dir_all(&scratch.0).unwrap();
        std::fs::write(&scratch.0, b"").unwrap();
        for _ in 0..2 {
            assert!(first.save(&store, &bob(), first.ticket()).is_err());
            assert_eq!(store.get(LAST_USER).unwrap().as_deref(), Some("alex@bücher.example"));
        }
        std::fs::remove_file(&scratch.0).unwrap();
        drop(first);

        assert!(saved(&scratch.launch(&store), &store, &bob()));
        let after_restart = scratch.launch(&store);
        after_restart.record_erase(false, &["alex@xn--bcher-kva.example".into()]).unwrap();
        after_restart.erase(&store).unwrap();

        assert!(left(&store.0).is_empty(), "{:?}", left(&store.0));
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
