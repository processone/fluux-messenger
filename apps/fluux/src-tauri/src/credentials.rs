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
    /// Erases every copy `delete` would but the one `get` reads: an erase
    /// that leaves a later sign-in still removes its older copies (macOS).
    fn delete_copies(&self, _account: &str) -> Result<(), String> {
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

/// Saves outside `COORDINATOR`, for a fixture that sets up a store.
#[cfg(test)]
pub fn save(store: &impl SecretStore, credentials: &StoredCredentials) -> Result<(), String> {
    write_entry(store, credentials, None)?;
    store.set(LAST_USER, &credentials.jid)
}

/// The place of a request among every page's: the number of its page (see
/// [`Coordinator::begin_page`]), then its place among that page's requests.
pub type Order = (u64, u64);

/// The place a request carries, from its page's number and its place among
/// that page's requests; none without a number.
pub fn order_of(page: Option<u64>, seq: Option<u64>) -> Option<Order> {
    page.map(|page| (page, seq.unwrap_or_default()))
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
/// earlier version, or a page without a number, wrote, or one unreadable.
#[derive(Deserialize)]
struct Stamp {
    order: Option<Order>,
}

fn write_entry(store: &impl SecretStore, credentials: &StoredCredentials, order: Option<Order>) -> Result<(), String> {
    let json = serde_json::to_string(&Entry { credentials, order })
        .map_err(|e| format!("Failed to serialize credentials: {e}"))?;
    store.set(&credentials.jid, &json)
}

fn stamp(store: &impl SecretStore, account: &str) -> Option<Order> {
    let json = store.get(account).ok()??;
    serde_json::from_str::<Stamp>(&json).ok()?.order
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
    erase(store, &[], ALL).map(drop)
}

/// An explicit `Coordinator::erase` outside `COORDINATOR`, for a fixture.
#[cfg(test)]
pub fn delete_explicit(store: &impl SecretStore) -> Result<(), String> {
    store.retry_denied_access(LAST_USER)?;
    erase(store, &[], ALL).map(drop)
}

/// An erase asked for after every save, which leaves no sign-in.
#[cfg(test)]
const ALL: Order = (u64::MAX, u64::MAX);

/// Erases each item holding credentials, whichever account and app version
/// saved it, and the pointer's account even when the store cannot list its
/// items. `known` adds accounts the app saved or remembers using on this
/// device, for a store that cannot list its items (Windows); it can name only
/// an item holding credentials. Every account is tried after one fails; one
/// that survives is found again by the next erase, and the pointer stays
/// while the entry it names survives. macOS may report an old-copy cleanup
/// failure after it already erased the entry itself; the pointer then goes too.
///
/// An entry a save asked for after `order` wrote stays, read from the entry
/// itself, as spelled: not an older entry or copy beside it. The pointer then
/// names the latest of them. Answers the names of the entries that stay.
fn erase(store: &impl SecretStore, known: &[String], order: Order) -> Result<BTreeSet<String>, String> {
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
        let later = stamp(store, jid).filter(|&saved| saved > order);
        let erased = match later {
            Some(saved) => {
                stays.insert(jid.clone(), saved);
                store.delete_copies(jid)
            }
            None => store.delete(jid).inspect_err(|_| {
                failed.insert(jid.clone());
            }),
        };
        if let Err(error) = erased {
            first_error.get_or_insert(error);
        }
    }
    let pointer_stays = match &pointer {
        Ok(Some(jid)) if stays.contains_key(jid) => {
            if let Err(error) = store.delete_copies(LAST_USER) {
                first_error.get_or_insert(error);
            }
            true
        }
        Ok(Some(jid)) => failed.contains(jid) && !matches!(store.get(jid), Ok(None)),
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
    // failed write, or a pointer an erase removed as unreadable, leaves the
    // entry that stays with no pointer to it.
    let latest = stays.iter().max_by_key(|&(_, saved)| saved).map(|(jid, _)| jid);
    if let (true, Some(jid)) = (pointer_gone, latest) {
        if let Err(error) = store.set(LAST_USER, jid) {
            first_error.get_or_insert(error);
        }
    }
    first_error.map_or(Ok(stays.into_keys().collect()), Err)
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
/// Each change takes its place when its message reaches the app (a
/// [`Ticket`]; see [`admitting_saves`]), before it waits for the store.
/// Messages in flight, from this page or one a reload replaced, can reach the
/// app in any order, so the latest erase request recorded is a boundary:
/// every save and erase request names the latest erase its page knew of when
/// it was asked for, and one naming an earlier one changes nothing (see
/// [`State::boundary`]). Recording an erase touches no store, so logout can
/// record it before the page goes; the app then starts that erase, and every
/// later save, read or erase resumes it until it succeeds. A save that comes
/// after a recorded erase runs it before writing.
///
/// A page keeps an erase request until the app confirms it, so one asked for
/// earlier, by this page or one before it, can first arrive after a later
/// save, which ids alone cannot tell from one asked after that save, as a
/// request between them may be lost. Each page therefore takes a number later
/// than every page before it, also across restarts
/// ([`Coordinator::begin_page`]), and every save and erase request carries it
/// and its place among its page's requests (an [`Order`]). Each save writes
/// its own into the entry it saves, and an erase removes only the entries
/// saves asked for before it wrote. A request without a number is ordered
/// after every save before it, when it arrives; the entry such a save writes
/// carries none, and any erase removes it.
pub struct Coordinator {
    /// Held across each change to the store, so a save and an erase never
    /// interleave; recording an erase does not wait for it.
    store: Mutex<()>,
    state: Mutex<State>,
    file: OnceLock<PathBuf>,
}

/// The place of a change, taken when its message reaches the app, and the
/// place its page asked for it at, none without a number.
#[derive(Clone, Copy)]
pub struct Ticket(u64, Option<Order>);

struct State {
    /// The latest ticket handed out in this launch.
    next: u64,
    /// The ticket of the latest erase recorded in this launch, by the place
    /// its page asked for it at.
    erased_at: BTreeMap<Order, u64>,
    /// The ticket of each account's latest save in this launch, by
    /// [`same_account`].
    saved_at: BTreeMap<String, u64>,
    /// The id of every save and erase request that reached the app in this
    /// launch, so a message delivered twice changes nothing the second time.
    /// A message cannot reach the app after the launch that sent it ends, so
    /// this needs no limit; after a restart, [`Kept::recorded`] covers the
    /// erase request a page sends again.
    seen: BTreeSet<String>,
    kept: Kept,
}

impl State {
    /// Whether an erase request with this id reached the app already.
    fn known(&self, id: &str) -> bool {
        self.seen.contains(id) || self.kept.recorded.iter().any(|recorded| recorded == id)
    }

    /// Refuses a request that does not name the latest erase recorded: its
    /// page asked for it before that erase, or no longer knows of it. Its
    /// error names that erase, so a page that asked for the request itself,
    /// and for no erase since, which then came after that erase, can ask
    /// again naming it: a save as the erase it comes after, an erase request
    /// as the erase it `follows`, keeping the `after` it was asked with.
    fn boundary(&self, after: Option<&str>, follows: Option<&str>) -> Result<(), String> {
        match &self.kept.latest {
            Some(latest) if after != Some(latest.as_str()) && follows != Some(latest.as_str()) => {
                Err(format!("{LATER_ERASE_PREFIX}{latest}"))
            }
            _ => Ok(()),
        }
    }

    /// Whether an erase recorded after the change at `at`, and asked for
    /// after it, removes it.
    fn erased_after(&self, at: u64, order: Option<Order>) -> bool {
        self.erased_at.range(order.unwrap_or_default()..).any(|(_, &erased)| erased > at)
    }

    /// The place of a request: one without a number is asked for now.
    fn order(&self, order: Option<Order>) -> Order {
        order.unwrap_or((u64::MAX, u64::MAX))
    }
}

/// What the file keeps across restarts: no password, only account names.
#[derive(Default, Serialize, Deserialize)]
struct Kept {
    /// Accounts this app saved a sign-in for, as spelled when saved, until an
    /// erase removes it: a store that lists nothing (Windows) is erased by
    /// these exact names. A save keeps its own name and the one its pointer
    /// replaces here before it writes anything.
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
    /// The latest erase requests recorded, by the id their page gave them,
    /// newest last, kept after their erase ran: a page sends its latest
    /// request again until it sees the app confirm it, even after a restart,
    /// and one recorded before must not erase a later save.
    #[serde(default)]
    recorded: Vec<String>,
    /// The id of the latest erase request recorded: the boundary every save
    /// and erase request names.
    #[serde(default)]
    latest: Option<String>,
    /// The number of the latest page that began (see [`Coordinator::begin_page`]).
    #[serde(default)]
    page: u64,
}

/// How many ids [`Kept::recorded`] remembers across a restart. A page sends
/// again only the latest request it kept, and loses at most the writes still
/// pending when it ends (iOS keeps them in batches), so the request it sends
/// after a restart is one of the last it asked for.
const RECORDED_ERASE_IDS: usize = 32;

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64
}

/// Starts the error of a request refused because the app recorded an erase
/// its page did not name; the id of that erase follows.
pub const LATER_ERASE_PREFIX: &str = "later-erase:";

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
            state: Mutex::new(State {
                next: 0,
                erased_at: BTreeMap::new(),
                saved_at: BTreeMap::new(),
                seen: BTreeSet::new(),
                kept: Kept {
                    saved: BTreeSet::new(),
                    erase: None,
                    unknown: false,
                    recorded: Vec::new(),
                    latest: None,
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

    /// The number of a page that begins asking for saves and erases, later
    /// than every page's before it, also across restarts: its requests carry
    /// it. An error when no file keeps it, since a page after a restart could
    /// take the same number: that page's requests then carry none.
    pub fn begin_page(&self) -> Result<u64, String> {
        let mut state = lock(&self.state);
        if self.file.get().is_none() {
            return Err("Credential changes could not be kept: no file for them".to_string());
        }
        state.kept.page += 1;
        self.persist(&state)?;
        Ok(state.kept.page)
    }

    /// The place of a save asked for now, by a page that knows the latest erase.
    #[cfg(test)]
    pub fn ticket(&self) -> Ticket {
        let latest = lock(&self.state).kept.latest.clone();
        self.admit_save(None, latest.as_deref(), None).unwrap().expect("a save without an id arrives once")
    }

    /// The place of a save whose message just reached the app, under the id
    /// its page gave it, naming the latest erase its page knew of and the
    /// place its page asked for it at; none when the message arrives again.
    /// An error when it names an earlier erase (see [`State::boundary`]): it
    /// saves nothing then.
    pub fn admit_save(&self, id: Option<&str>, after: Option<&str>, order: Option<Order>) -> Result<Option<Ticket>, String> {
        let mut state = lock(&self.state);
        if id.is_some_and(|id| state.seen.contains(id)) {
            return Ok(None);
        }
        state.boundary(after, None)?;
        state.seen.extend(id.map(String::from));
        state.next += 1;
        Ok(Some(Ticket(state.next, order)))
    }

    /// For a `save_credentials` message, `save` of the sign-in it asks for at
    /// the place it takes now, as it reaches the app, or none when a later
    /// change overtook it; None for any other message.
    fn admit<F>(
        &self,
        command: &str,
        payload: &tauri::ipc::InvokeBody,
        save: impl FnOnce(StoredCredentials, Ticket) -> F,
    ) -> Option<Result<Option<F>, String>> {
        if command != "save_credentials" {
            return None;
        }
        let tauri::ipc::InvokeBody::Json(arguments) = payload else {
            return Some(Err("Invalid save_credentials arguments: expected JSON".to_string()));
        };
        let request = StoredCredentials::deserialize(arguments)
            .and_then(|credentials| Ok((credentials, SaveOrder::deserialize(arguments)?)))
            .map_err(|error| format!("Invalid save_credentials arguments: {error}"))
            .and_then(|(credentials, order)| {
                let valid = order.id.as_deref().is_none_or(valid_id) && order.after.as_deref().is_none_or(valid_id);
                if valid { Ok((credentials, order)) } else { Err("Invalid save_credentials arguments: id".to_string()) }
            });
        Some(request.and_then(|(credentials, order)| {
            let ticket = self.admit_save(order.id.as_deref(), order.after.as_deref(), order.order())?;
            Ok(ticket.map(|ticket| save(credentials, ticket)))
        }))
    }

    /// Saves, unless an erase that removes it, or a save of the same account,
    /// took a later place and already ran or was recorded: then it writes
    /// nothing and answers false. A save that such an erase recorded while it
    /// wrote answers false too. Behind another account's later save, it leaves
    /// `last_user` there. It first runs an erase recorded before it, and fails
    /// while that erase fails.
    pub fn save(&self, store: &impl SecretStore, credentials: &StoredCredentials, ticket: Ticket) -> Result<bool, String> {
        let Ticket(at, order) = ticket;
        let account = same_account(&credentials.jid);
        let overtaken = |state: &State| state.erased_after(at, order) || state.saved_at.get(&account).is_some_and(|&saved| saved > at);
        let _store = lock(&self.store);
        if overtaken(&lock(&self.state)) {
            return Ok(false);
        }
        self.run_erase(store).map_err(|error| format!("{EARLIER_ERASE_PENDING_PREFIX}{error}"))?;
        let latest = lock(&self.state).saved_at.values().all(|&saved| saved < at);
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
            // Both names are in the file before anything is written, on every
            // attempt: after a restart, or a failed write of the file, a store
            // that lists nothing still finds each entry by its exact name.
            state.kept.saved.insert(credentials.jid.clone());
            let replaced = replaced.filter(|jid| holds_credentials(jid));
            // Kept only in memory, a replaced name is lost to a restart before
            // the next erase, so such a store writes nothing without the file.
            let loses = replaced.as_ref().is_some_and(|jid| *jid != credentials.jid);
            if loses && self.file.get().is_none() && !lists_pointer(&store.names()) {
                return Err("Credential changes could not be kept: no file for them".to_string());
            }
            state.kept.saved.extend(replaced);
            self.persist(&state)?;
        }
        // Its place goes into the entry, written in one step with it: a failed
        // write leaves the older entry with its own place, which an erase
        // asked for before this save still removes, and a quit after it
        // leaves this one with the place that spares it. Counted only once
        // written: a later save of the account must not be dropped behind a
        // save that failed.
        write_entry(store, credentials, order)?;
        let stands = {
            let mut state = lock(&self.state);
            state.saved_at.insert(account, at);
            !state.erased_after(at, order)
        };
        if latest && stands {
            store.set(LAST_USER, &credentials.jid)?;
        }
        let mut state = lock(&self.state);
        state.kept.unknown &= !(latest && stands);
        self.persist(&state)?;
        Ok(stands)
    }

    /// Records an erase of every saved sign-in, later than every change
    /// before it, without touching the store. An erase still pending gains
    /// these accounts and this place, and a full wipe's retry.
    #[cfg(test)]
    pub fn record_erase(&self, explicit: bool, accounts: &[String]) -> Result<(), String> {
        self.record(None, explicit, accounts, None, None, None)
    }

    /// Records the erase a page asked for under `id`, naming the latest erase
    /// its page knew of, `after`, which this one becomes, the one the app
    /// named when it refused it, `follows`, if its page asked again, and the
    /// place its page asked for it at, `order`. The page sends it again until
    /// it sees the app confirm it, also after a reload or a restart, so it may
    /// arrive after a later save: it leaves an entry that save wrote; arriving again, it
    /// changes nothing, erasing no later save and granting no new full-wipe
    /// retry; so does `after`, which came before it, arriving after it.
    /// Refused, changing nothing, when it does not name the latest erase (see
    /// [`State::boundary`]), and an error, though recorded for this launch,
    /// when no file keeps it: its page keeps its own copy then.
    pub fn record_requested_erase(
        &self,
        id: &str,
        explicit: bool,
        accounts: &[String],
        after: Option<&str>,
        follows: Option<&str>,
        order: Option<Order>,
    ) -> Result<(), String> {
        if !valid_id(id) || !after.is_none_or(valid_id) || !follows.is_none_or(valid_id) {
            return Err("Invalid erase request id".to_string());
        }
        self.record(Some(id), explicit, accounts, after, follows, order)?;
        if self.file.get().is_none() {
            return Err("Credential changes could not be kept: no file for them".to_string());
        }
        Ok(())
    }

    /// Records the erase a page asked for, as `record_requested_erase` does,
    /// then starts it on the blocking pool with `erase`, which runs it on a
    /// store: a delete that reached the app before this request found nothing
    /// to erase. Answers the record at once; the erase goes on after.
    #[allow(clippy::too_many_arguments)]
    pub fn record_and_start(
        &'static self,
        id: &str,
        explicit: bool,
        accounts: &[String],
        after: Option<&str>,
        follows: Option<&str>,
        order: Option<Order>,
        erase: impl FnOnce(&'static Coordinator) -> Result<(), String> + Send + 'static,
    ) -> (Result<(), String>, tauri::async_runtime::JoinHandle<()>) {
        let recorded = self.record_requested_erase(id, explicit, accounts, after, follows, order);
        let erasing = tauri::async_runtime::spawn_blocking(move || {
            if let Err(e) = erase(self) {
                tracing::error!("Keychain: erase failed: {e}");
            }
        });
        (recorded, erasing)
    }

    fn record(
        &self,
        id: Option<&str>,
        explicit: bool,
        accounts: &[String],
        after: Option<&str>,
        follows: Option<&str>,
        order: Option<Order>,
    ) -> Result<(), String> {
        let mut state = lock(&self.state);
        let order = state.order(order);
        if let Some(id) = id {
            let known = state.known(id);
            if !known {
                state.boundary(after, follows)?;
                // Kept before a reload or restart, the request its page knew
                // of when asking for this one may still arrive: this one
                // removed what that one would, and a sign-in saved since stays.
                if let Some(after) = after.filter(|after| !state.kept.recorded.iter().any(|recorded| recorded == after)) {
                    state.kept.recorded.push(after.to_string());
                }
            }
            state.seen.insert(id.to_string());
            state.kept.recorded.retain(|recorded| recorded != id);
            state.kept.recorded.push(id.to_string());
            let excess = state.kept.recorded.len().saturating_sub(RECORDED_ERASE_IDS);
            state.kept.recorded.drain(..excess);
            if known {
                return self.persist(&state);
            }
            state.kept.latest = Some(id.to_string());
        }
        state.next += 1;
        let at = state.next;
        state.erased_at.insert(order, at);
        let erase = state.kept.erase.get_or_insert_with(PendingErase::default);
        erase.explicit |= explicit;
        erase.accounts.extend(accounts.iter().filter(|account| holds_credentials(account)).cloned());
        erase.order = erase.order.max(order);
        erase.ticket = at;
        self.persist(&state)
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
        let (ticket, known, order, retry) = {
            let mut state = lock(&self.state);
            let saved: Vec<String> = state.kept.saved.iter().cloned().collect();
            let Some(pending) = state.kept.erase.as_mut() else {
                return Ok(());
            };
            let known: Vec<String> = pending.accounts.iter().cloned().chain(saved).collect();
            (pending.ticket, known, pending.order, std::mem::take(&mut pending.explicit))
        };
        #[cfg(any(target_os = "macos", test))]
        if retry {
            store.retry_denied_access(LAST_USER)?;
        }
        #[cfg(not(any(target_os = "macos", test)))]
        let _ = retry;
        let stays = erase(store, &known, order)?;
        let mut state = lock(&self.state);
        if state.kept.erase.as_ref().is_none_or(|still| still.ticket != ticket) {
            return Ok(());
        }
        // No save writes while this runs: every sign-in it knew of is gone,
        // but for those saves asked for after it wrote.
        state.kept.erase = None;
        state.kept.saved.retain(|name| stays.contains(name));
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

/// The number of a page that begins (see [`Coordinator::begin_page`]).
#[tauri::command]
pub fn begin_credential_page() -> Result<u64, String> {
    COORDINATOR.begin_page()
}

/// What a `save_credentials` message carries beside the sign-in.
#[derive(Deserialize)]
struct SaveOrder {
    /// The id its page gave it.
    #[serde(default)]
    id: Option<String>,
    /// The latest erase request its page knew of when it was asked for.
    #[serde(default)]
    after: Option<String>,
    /// The number of its page (see [`Coordinator::begin_page`]).
    #[serde(default)]
    page: Option<u64>,
    /// Its place among its page's requests.
    #[serde(default)]
    seq: Option<u64>,
}

impl SaveOrder {
    fn order(&self) -> Option<Order> {
        order_of(self.page, self.seq)
    }
}

/// Wraps the app's command handler so a `save_credentials` message takes its
/// place in `COORDINATOR` as it arrives, and `save` runs it. Tauri calls this
/// handler as each message arrives, which need not be the order the webview
/// sent them in (see [`State::boundary`] for that), then starts an async
/// command's body on a task of its own, which can run after a later
/// message's: a save that arrived before a logout's erase request would then
/// be ordered after that erase and survive it. `record_credential_erase` is a
/// synchronous command for the same reason.
pub fn admitting_saves<R, C, S, F>(commands: C, save: S) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
where
    R: tauri::Runtime,
    C: Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
    S: Fn(StoredCredentials, Ticket) -> F + Send + Sync + 'static,
    F: std::future::Future<Output = Result<bool, String>> + Send + 'static,
{
    move |invoke| {
        match COORDINATOR.admit(invoke.message.command(), invoke.message.payload(), &save) {
            None => return commands(invoke),
            Some(Ok(Some(saving))) => {
                invoke.resolver.respond_async(async move { saving.await.map_err(tauri::ipc::InvokeError::from) });
            }
            Some(Ok(None)) => invoke.resolver.resolve(false),
            Some(Err(error)) => invoke.resolver.reject(error),
        }
        true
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
    use super::{secret_account, SecretKind, SecretStore, StoredCredentials, Ticket, COORDINATOR};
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

    /// Saves on the thread pool, with the place `admitting_saves` took.
    pub async fn save(credentials: StoredCredentials, ticket: Ticket) -> Result<bool, String> {
        blocking("save", move || COORDINATOR.save(&IosKeychain, &credentials, ticket)).await
    }

    #[tauri::command]
    pub async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
        blocking("read", || COORDINATOR.load(&IosKeychain)).await
    }

    /// Synchronous, so its place is taken as its message arrives; then starts
    /// the erase, which a delete that reached the app first did not find.
    #[tauri::command]
    pub fn record_credential_erase(
        id: String,
        explicit: bool,
        accounts: Vec<String>,
        after: Option<String>,
        follows: Option<String>,
        page: Option<u64>,
        seq: Option<u64>,
    ) -> Result<(), String> {
        let order = super::order_of(page, seq);
        COORDINATOR
            .record_and_start(&id, explicit, &accounts, after.as_deref(), follows.as_deref(), order, |coordinator| {
                coordinator.erase(&IosKeychain)
            })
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
            let scratch = Scratch::new("save-after-logout");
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
    fn keeps_an_erase_pending_and_saves_nothing_until_it_succeeds() {
        let scratch = Scratch::new("failed-erase");
        let mut store = FakeStore { failing_delete: Some("alice@example.com"), ..FakeStore::default() };
        let first = scratch.launch();
        assert!(saved(&first, &store, &alice()));
        first.record_erase(false, &[]).unwrap();
        assert_eq!(first.erase(&store).unwrap_err(), "denied");
        // The sign-in form reads this prefix to say why Remember me failed.
        let ticket = first.ticket();
        assert_eq!(first.save(&store, &bob(), ticket).unwrap_err(), "earlier-erase-pending:denied");
        drop(first);

        store.failing_delete = None;
        scratch.launch().erase(&store).unwrap();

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
        coordinator.record_requested_erase("logout", false, &[], None, None, None).ok();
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

        let first = scratch.launch();
        assert_eq!(first.load(&store).unwrap(), None);
        assert_eq!(left(&store), ["alice@example.com", "last_user"]);
        store.failing_set = Some(LAST_USER);
        let ticket = first.ticket();
        assert!(first.save(&store, &bob(), ticket).is_err());
        store.failing_set = None;
        drop(first);

        let second = scratch.launch();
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
        let coordinator = scratch.launch();
        coordinator.erase(&Untouchable).unwrap();

        coordinator.record_erase(false, &[]).unwrap();
        coordinator.erase(&FakeStore::default()).unwrap();
        coordinator.erase(&Untouchable).unwrap();
        drop(coordinator);
        scratch.launch().erase(&Untouchable).unwrap();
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
        let coordinator = scratch.launch();
        let page_1 = coordinator.begin_page().unwrap();
        assert!(saved_at(&coordinator, &store, &alice(), (page_1, 1)));
        let page_2 = coordinator.begin_page().unwrap();
        assert!(saved_at(&coordinator, &store, &bob(), (page_2, 1)));
        store.duplicated.set(true);
        coordinator.record_requested_erase("logout-1", false, &[], None, None, Some((page_1, 2))).unwrap();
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

    // FLM-2197 review: Tauri starts an async command's body on a task of its
    // own, which can run after a later message's. A save asked for before a
    // logout takes its place when its message arrives, so a logout recorded
    // while its start waits still removes it.
    #[test]
    fn orders_a_save_by_its_message_even_when_it_starts_after_a_later_logout() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        let message = tauri::ipc::InvokeBody::Json(serde_json::json!({
            "id": "save-a", "after": null, "jid": "alice@example.com", "password": "secret", "server": "xmpp.example.com"
        }));
        let saving = coordinator
            .admit("save_credentials", &message, |credentials, ticket| {
                let (coordinator, store) = (&coordinator, &store);
                async move { coordinator.save(store, &credentials, ticket) }
            })
            .unwrap()
            .unwrap()
            .unwrap();
        coordinator.record_erase(false, &[]).unwrap();
        coordinator.erase(&store).unwrap();

        assert!(!tauri::async_runtime::block_on(saving).unwrap());

        assert!(left(&store).is_empty(), "{:?}", left(&store));
        assert!(coordinator.admit("get_credentials", &message, |_, _| ()).is_none());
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
        let first = scratch.launch();
        let store = QuitAfterWrite { store: FakeStore::default(), logout: None, after: "bob@example.com" };
        assert!(saved(&first, &store, &alice()));
        first.record_erase(false, &[]).unwrap();
        quit(&first, &store, &bob());
        drop(first);
        let second = scratch.launch();
        second.load(&store).unwrap();
        assert_eq!(left(&store.store), ["bob@example.com"]);
        drop(second);

        for logout_during_write in [true, false] {
            let scratch = Scratch::new("quit-after-idn-save");
            let first = scratch.launch();
            let logout = logout_during_write.then_some(&first);
            let store = QuitAfterWrite { store: FakeStore::default(), logout, after: "alex@bücher.example" };
            assert!(saved(&first, &store, &bob()));
            quit(&first, &store, &StoredCredentials { jid: "alex@bücher.example".to_string(), ..alice() });
            let store = Unlisted(store.store);
            drop(first);
            let second = scratch.launch();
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
        let coordinator = scratch.launch();
        let store = Refusing { store: FakeStore::default(), retried: 0.into() };
        assert!(saved(&coordinator, &store, &alice()));
        coordinator.record_requested_erase("wipe-1", true, &[], None, None, None).unwrap();
        assert_eq!(coordinator.erase(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 1);

        assert_eq!(coordinator.load(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 1);

        // The page sends a request again until it sees it confirmed.
        coordinator.record_requested_erase("wipe-1", true, &[], None, None, None).unwrap();
        assert_eq!(coordinator.erase(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 1);

        coordinator.record_requested_erase("wipe-2", true, &[], Some("wipe-1"), None, None).unwrap();
        assert_eq!(coordinator.erase(&store).unwrap_err(), "refused");
        assert_eq!(store.retried.get(), 2);
    }

    // FLM-2197 review: a page sends an erase request again until it sees
    // the app confirm it, also after a reload or a restart, so a request may
    // arrive again after the next sign-in was saved. It must not erase that
    // sign-in, while a new request with the same arguments still does.
    #[test]
    fn records_an_erase_request_sent_again_only_once() {
        let scratch = Scratch::new("erase-request-again");
        let store = FakeStore::default();
        let first = scratch.launch();
        assert!(saved(&first, &store, &alice()));
        first.record_requested_erase("logout-1", false, &[], None, None, None).unwrap();
        first.erase(&store).unwrap();
        assert!(saved(&first, &store, &bob()));

        first.record_requested_erase("logout-1", false, &[], None, None, None).unwrap();
        first.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        drop(first);

        let second = scratch.launch();
        second.record_requested_erase("logout-1", false, &[], None, None, None).unwrap();
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");

        second.record_requested_erase("logout-2", false, &[], Some("logout-1"), None, None).unwrap();
        second.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    /// A `save_credentials` message as the page sends it, admitted and run.
    fn deliver_save(coordinator: &Coordinator, store: &FakeStore, id: &str, after: Option<&str>, credentials: &StoredCredentials) -> Result<Option<bool>, String> {
        let message = tauri::ipc::InvokeBody::Json(serde_json::json!({
            "id": id, "after": after, "jid": credentials.jid, "password": credentials.password, "server": credentials.server
        }));
        coordinator
            .admit("save_credentials", &message, |credentials, ticket| coordinator.save(store, &credentials, ticket).unwrap())
            .unwrap()
    }

    // FLM-2197 review: messages in flight can reach the app in any order, also
    // those of a page a reload replaced. A save its page asked for before the
    // latest erase, reaching the app after that erase, saves nothing; one
    // asked for after it saves once, however often it arrives.
    #[test]
    fn saves_nothing_from_a_save_asked_for_before_the_latest_erase() {
        let scratch = Scratch::new("save-before-erase");
        let coordinator = scratch.launch();
        let store = FakeStore::default();
        coordinator.record_requested_erase("logout", false, &[], None, None, None).unwrap();
        coordinator.erase(&store).unwrap();

        assert_eq!(deliver_save(&coordinator, &store, "save-a", None, &alice()).unwrap_err(), format!("{LATER_ERASE_PREFIX}logout"));
        assert!(left(&store).is_empty(), "{:?}", left(&store));

        assert_eq!(deliver_save(&coordinator, &store, "save-b", Some("logout"), &bob()), Ok(Some(true)));
        assert_eq!(deliver_save(&coordinator, &store, "save-b", Some("logout"), &bob()), Ok(None));
        assert_eq!(coordinator.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: a save wrote its password, but its answer never
    // reached the page, which logs out and quits. That save reached the app
    // before the logout and so stays before it: the restarted app still
    // erases it.
    #[test]
    fn erases_a_save_whose_answer_never_came_after_a_restart() {
        let scratch = Scratch::new("save-answer-lost");
        let store = FakeStore::default();
        let first = scratch.launch();
        assert_eq!(deliver_save(&first, &store, "save-a", None, &alice()), Ok(Some(true)));
        first.record_requested_erase("logout", false, &[], None, None, None).unwrap();
        drop(first);

        let second = scratch.launch();
        assert_eq!(second.load(&store).unwrap(), None);
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: a logout's erase request that missed its deadline is
    // replaced by the next logout's, which names it and reaches the app
    // first. Reaching the app after the next sign-in was saved, the earlier
    // request erases nothing, also after a restart.
    #[test]
    fn takes_no_erase_from_a_request_a_later_one_replaced() {
        let scratch = Scratch::new("erase-request-replaced");
        let store = FakeStore::default();
        let first = scratch.launch();
        assert!(saved(&first, &store, &alice()));
        first.record_requested_erase("logout-2", false, &[], Some("logout-1"), None, None).unwrap();
        first.erase(&store).unwrap();
        assert!(saved(&first, &store, &bob()));

        first.record_requested_erase("logout-1", false, &[], None, None, None).unwrap();
        first.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        drop(first);

        let second = scratch.launch();
        second.record_requested_erase("logout-1", false, &[], None, None, None).unwrap();
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: on iPhone, a page can lose the latest erase it asked
    // for when the app quits before its storage is written. Its next logout,
    // naming an earlier erase, is refused until the page names the one the
    // app recorded, and then erases the sign-in saved since.
    #[test]
    fn records_a_logout_once_its_page_names_the_erase_it_did_not_know_of() {
        let scratch = Scratch::new("erase-not-known");
        let store = FakeStore::default();
        let coordinator = scratch.launch();
        coordinator.record_requested_erase("logout-1", false, &[], None, None, None).unwrap();
        assert!(saved(&coordinator, &store, &bob()));

        let refused = coordinator.record_requested_erase("logout-2", false, &[], None, None, None).unwrap_err();
        assert_eq!(refused, format!("{LATER_ERASE_PREFIX}logout-1"));
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);

        coordinator.record_requested_erase("logout-2", false, &[], None, Some("logout-1"), None).unwrap();
        coordinator.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: on iPhone, native storage writes in batches, and a
    // failed one loses what a page asked for after its last stored batch.
    // After a restart, the page sends again the erase request it kept, which
    // the app may refuse naming an erase that page lost; the page then asks
    // again, following that erase. A request a later one named, which the app
    // recorded, erases nothing; one kept after every erase the app recorded
    // erases the sign-in saved since.
    #[test]
    fn erases_for_a_request_kept_over_a_restart_only_when_none_named_it() {
        let store = FakeStore::default();
        let scratch = Scratch::new("kept-request-named");
        let first = scratch.launch();
        first.record_requested_erase("logout-0", false, &[], None, None, None).unwrap();
        let refused = first.record_requested_erase("logout-2", false, &[], Some("logout-1"), None, None).unwrap_err();
        assert_eq!(refused, format!("{LATER_ERASE_PREFIX}logout-0"));
        first.record_requested_erase("logout-2", false, &[], Some("logout-1"), Some("logout-0"), None).unwrap();
        first.erase(&store).unwrap();
        assert!(saved(&first, &store, &bob()));
        drop(first);

        let second = scratch.launch();
        second.record_requested_erase("logout-1", false, &[], Some("logout-0"), None, None).unwrap();
        second.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);

        let store = FakeStore::default();
        let scratch = Scratch::new("kept-request-later");
        let first = scratch.launch();
        first.record_requested_erase("logout-0", false, &[], None, None, None).unwrap();
        first.record_requested_erase("logout-1", false, &[], Some("logout-0"), None, None).unwrap();
        first.erase(&store).unwrap();
        assert!(saved(&first, &store, &bob()));
        drop(first);

        let second = scratch.launch();
        let refused = second.record_requested_erase("logout-2", false, &[], Some("logout-0"), None, None).unwrap_err();
        assert_eq!(refused, format!("{LATER_ERASE_PREFIX}logout-1"));
        second.record_requested_erase("logout-2", false, &[], Some("logout-0"), Some("logout-1"), None).unwrap();
        second.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    /// Saves at the place `order` its page asked for it at.
    fn saved_at(coordinator: &Coordinator, store: &impl SecretStore, credentials: &StoredCredentials, order: Order) -> bool {
        let latest = lock(&coordinator.state).kept.latest.clone();
        let ticket = coordinator.admit_save(None, latest.as_deref(), Some(order)).unwrap().unwrap();
        coordinator.save(store, credentials, ticket).unwrap()
    }

    // FLM-2197 review, your choice "Protect the next password": an iPhone
    // launch that cannot read native storage misses the erase request an
    // earlier page kept there, and may save bob, after an erase of its own or
    // none. When the kept request arrives, admitted directly or after it
    // follows the erase it did not know of, it erases what was saved before
    // it but leaves bob and the pointer, also while bob's save waits for the
    // store. One a later page asked for, after bob's save, still erases him.
    #[test]
    fn a_request_kept_over_a_restart_leaves_the_sign_in_a_later_page_saved() {
        let scratch = Scratch::new("kept-request-earlier-page");
        let store = FakeStore::default();
        let first = scratch.launch();
        let page_1 = first.begin_page().unwrap();
        assert!(saved_at(&first, &store, &alice(), (page_1, 1)));
        drop(first);
        let second = scratch.launch();
        let page_2 = second.begin_page().unwrap();
        assert!(saved_at(&second, &store, &bob(), (page_2, 1)));
        drop(second);
        let third = scratch.launch();
        third.begin_page().unwrap();
        third.record_requested_erase("logout-1", false, &[], None, None, Some((page_1, 2))).unwrap();
        third.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        assert_eq!(third.load(&store).unwrap().unwrap().jid, "bob@example.com");

        let scratch = Scratch::new("kept-request-follows");
        let store = FakeStore::default();
        let first = scratch.launch();
        let page_1 = first.begin_page().unwrap();
        assert!(saved_at(&first, &store, &alice(), (page_1, 1)));
        drop(first);
        let second = scratch.launch();
        let page_2 = second.begin_page().unwrap();
        second.record_requested_erase("logout-2", false, &[], None, None, Some((page_2, 1))).unwrap();
        assert!(saved_at(&second, &store, &bob(), (page_2, 2)));
        drop(second);
        let third = scratch.launch();
        third.begin_page().unwrap();
        let refused = third.record_requested_erase("logout-1", false, &[], None, None, Some((page_1, 2))).unwrap_err();
        assert_eq!(refused, format!("{LATER_ERASE_PREFIX}logout-2"));
        third.record_requested_erase("logout-1", false, &[], None, Some("logout-2"), Some((page_1, 2))).unwrap();
        third.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);

        let scratch = Scratch::new("kept-request-during-save");
        let store = FakeStore::default();
        let first = scratch.launch();
        let page_1 = first.begin_page().unwrap();
        drop(first);
        let second = scratch.launch();
        let page_2 = second.begin_page().unwrap();
        let ticket = second.admit_save(None, None, Some((page_2, 1))).unwrap().unwrap();
        second.record_requested_erase("logout-1", false, &[], None, None, Some((page_1, 1))).unwrap();
        assert!(second.save(&store, &bob(), ticket).unwrap());
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");

        let scratch = Scratch::new("kept-request-later-page");
        let store = FakeStore::default();
        let first = scratch.launch();
        let page_1 = first.begin_page().unwrap();
        first.record_requested_erase("logout-1", false, &[], None, None, Some((page_1, 1))).unwrap();
        assert!(saved_at(&first, &store, &bob(), (page_1, 2)));
        drop(first);
        let second = scratch.launch();
        let page_2 = second.begin_page().unwrap();
        drop(second);
        let third = scratch.launch();
        third.begin_page().unwrap();
        let refused = third.record_requested_erase("logout-2", false, &[], None, None, Some((page_2, 1))).unwrap_err();
        assert_eq!(refused, format!("{LATER_ERASE_PREFIX}logout-1"));
        third.record_requested_erase("logout-2", false, &[], None, Some("logout-1"), Some((page_2, 1))).unwrap();
        third.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: on one iPhone page, native storage keeps logout-1
    // while logout-2 is lost before it reaches the app, which records
    // logout-3 naming logout-2 and saves bob. After a restart logout-1 arrives
    // and follows logout-3: it asked for its erase before bob's save, so bob
    // and his pointer stay. logout-4, asked for after bob's save on that page,
    // still erases him when it arrives last.
    #[test]
    fn a_request_kept_over_a_restart_leaves_the_sign_in_its_own_page_saved_after_it() {
        let scratch = Scratch::new("kept-request-same-page");
        let store = FakeStore::default();
        let first = scratch.launch();
        let page = first.begin_page().unwrap();
        assert!(saved_at(&first, &store, &alice(), (page, 1)));
        first.record_requested_erase("logout-3", false, &[], Some("logout-2"), None, Some((page, 4))).unwrap();
        assert!(saved_at(&first, &store, &bob(), (page, 5)));
        drop(first);
        let second = scratch.launch();
        second.begin_page().unwrap();
        let refused = second.record_requested_erase("logout-1", false, &[], None, None, Some((page, 2))).unwrap_err();
        assert_eq!(refused, format!("{LATER_ERASE_PREFIX}logout-3"));
        second.record_requested_erase("logout-1", false, &[], None, Some("logout-3"), Some((page, 2))).unwrap();
        second.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");

        second.record_requested_erase("logout-4", false, &[], Some("logout-3"), Some("logout-1"), Some((page, 6))).unwrap();
        second.erase(&store).unwrap();
        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197 review: bob's save writes his entry, then the app quits, or
    // fails to write the pointer, before anything else is kept. An erase
    // asked for before that save, arriving after the restart, erases alice
    // but leaves bob, and names him again so that he loads.
    #[test]
    fn an_earlier_request_leaves_a_save_cut_short_after_its_entry() {
        let scratch = Scratch::new("save-cut-short");
        let mut store = FakeStore::default();
        let first = scratch.launch();
        let page_1 = first.begin_page().unwrap();
        assert!(saved_at(&first, &store, &alice(), (page_1, 1)));
        drop(first);
        let second = scratch.launch();
        let page_2 = second.begin_page().unwrap();
        store.failing_set = Some(LAST_USER);
        let ticket = second.admit_save(None, None, Some((page_2, 1))).unwrap().unwrap();
        assert!(second.save(&store, &bob(), ticket).is_err());
        drop(second);
        store.failing_set = None;
        let third = scratch.launch();
        third.begin_page().unwrap();
        third.record_requested_erase("logout-1", false, &[], None, None, Some((page_1, 2))).unwrap();
        third.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
        assert_eq!(third.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: an iPhone keychain keeps Alice@example.com apart from
    // alice@example.com. An erase asked for between their saves erases the
    // older entry and leaves the later one, by its own place, not its name.
    #[test]
    fn an_earlier_request_erases_an_older_entry_beside_a_later_one_of_the_same_account() {
        let scratch = Scratch::new("older-entry-same-account");
        let store = FakeStore::default();
        let older = StoredCredentials { jid: "Alice@example.com".to_string(), ..alice() };
        let coordinator = scratch.launch();
        let page_1 = coordinator.begin_page().unwrap();
        assert!(saved_at(&coordinator, &store, &older, (page_1, 1)));
        let page_2 = coordinator.begin_page().unwrap();
        assert!(saved_at(&coordinator, &store, &alice(), (page_2, 1)));
        coordinator.record_requested_erase("logout-1", false, &[], None, None, Some((page_1, 2))).unwrap();
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store), ["alice@example.com", "last_user"]);
    }

    // FLM-2197 review: a page that got no number from the app records its
    // erase without one, and a later page sends the copy it kept as one
    // asked for before every numbered page. It erases what a page without a
    // number, or an earlier version, saved, but not bob, whom a numbered page
    // saved. The app gives no number it cannot keep across a restart.
    #[test]
    fn a_request_kept_without_a_number_leaves_a_sign_in_a_numbered_page_saved() {
        assert!(Coordinator::new().begin_page().is_err());
        let scratch = Scratch::new("kept-request-without-number");
        let store = FakeStore::default();
        let coordinator = scratch.launch();
        assert!(saved(&coordinator, &store, &alice()));
        let page = coordinator.begin_page().unwrap();
        assert!(saved_at(&coordinator, &store, &bob(), (page, 1)));
        coordinator.record_requested_erase("logout-0", false, &[], None, None, Some((0, 0))).unwrap();
        coordinator.erase(&store).unwrap();
        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
    }

    // FLM-2197 review: the app remembers a limited number of erase requests
    // across a restart. The latest, which a page whose confirmation was lost
    // sends again, is always among them, and an older one it forgot names an
    // earlier erase: neither erases the sign-in saved after them.
    #[test]
    fn erases_no_later_sign_in_for_a_request_sent_again_after_many_others() {
        let scratch = Scratch::new("many-erase-requests");
        let store = FakeStore::default();
        let first = scratch.launch();
        let ids: Vec<String> = (0..=RECORDED_ERASE_IDS).map(|n| format!("logout-{n}")).collect();
        let mut after = None;
        for id in &ids {
            first.record_requested_erase(id, false, &[], after, None, None).unwrap();
            after = Some(id.as_str());
        }
        first.erase(&store).unwrap();
        assert!(saved(&first, &store, &bob()));
        drop(first);

        let second = scratch.launch();
        let latest = ids.len() - 1;
        second.record_requested_erase(&ids[latest], false, &[], Some(&ids[latest - 1]), None, None).unwrap();
        assert!(second.record_requested_erase(&ids[0], false, &[], None, None, None).is_err());
        second.erase(&store).unwrap();
        assert_eq!(second.load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197 review: without its file, the app cannot keep an erase across
    // a restart. Recording it says so, every time it arrives, so its page
    // keeps its own copy, while this launch still runs it.
    #[test]
    fn answers_that_an_erase_no_file_keeps_lasts_only_this_launch() {
        let coordinator = Coordinator::new();
        let store = FakeStore::default();
        assert!(saved(&coordinator, &store, &alice()));

        for _ in 0..2 {
            assert!(coordinator.record_requested_erase("logout", false, &[], None, None, None).unwrap_err().contains("no file"));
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
        let coordinator: &'static Coordinator = Box::leak(Box::new(scratch.launch()));
        let store = std::sync::Arc::new(Mutex::new(FakeStore::default()));
        assert!(saved(coordinator, &*lock(&store), &alice()));
        coordinator.erase(&*lock(&store)).unwrap();

        let shared = store.clone();
        let (recorded, erasing) = coordinator.record_and_start("logout", false, &[], None, None, None, move |coordinator| coordinator.erase(&*lock(&shared)));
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
        let first = scratch.launch();
        // A file where its folder belongs: the coordinator's file cannot be written.
        std::fs::write(&scratch.0, b"").unwrap();
        for _ in 0..2 {
            assert!(first.save(&store, &bob(), first.ticket()).is_err());
            assert_eq!(store.get(LAST_USER).unwrap().as_deref(), Some("alex@bücher.example"));
        }
        std::fs::remove_file(&scratch.0).unwrap();
        drop(first);

        assert!(saved(&scratch.launch(), &store, &bob()));
        let after_restart = scratch.launch();
        after_restart.record_requested_erase("logout", false, &["alex@xn--bcher-kva.example".into()], None, None, None).unwrap();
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
