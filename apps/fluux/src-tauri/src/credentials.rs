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

/// Saves outside `CHANGES`, for a fixture that sets up a store.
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

/// `Changes::delete` outside `CHANGES`, for a fixture.
#[cfg(test)]
pub fn delete(store: &impl SecretStore) -> Result<(), String> {
    erase(store, &[], |_| false)
}

/// `Changes::delete_explicit` outside `CHANGES`, for a fixture.
#[cfg(test)]
pub fn delete_explicit(store: &impl SecretStore) -> Result<(), String> {
    store.retry_denied_access(LAST_USER)?;
    erase(store, &[], |_| false)
}

/// Erases each item holding credentials, whichever account and app version
/// saved it, and the pointer's account even when the store cannot list its
/// items. `known` adds the accounts the app remembers using on this device,
/// for a store that cannot list its items (Windows); it can name only an
/// item holding credentials. Every account is tried after one fails; one that
/// survives is found again by the next erase, and the pointer stays while the
/// entry it names survives. macOS may report an old-copy cleanup failure after
/// it already erased the entry itself; the pointer then goes too.
fn erase(store: &impl SecretStore, known: &[String], keep: impl Fn(&str) -> bool) -> Result<(), String> {
    let pointer = store.get(LAST_USER)?;
    let listing = store.names();
    let mut accounts: BTreeSet<String> = match &listing {
        Ok(names) => names.iter().cloned().collect(),
        Err(_) => BTreeSet::new(),
    };
    accounts.extend(known.iter().cloned());
    accounts.retain(|name| holds_credentials(name));
    accounts.extend(pointer.clone());
    accounts.retain(|jid| !keep(jid));
    let mut first_error = listing.err();
    let mut failed = BTreeSet::new();
    for jid in &accounts {
        if let Err(error) = store.delete(jid) {
            failed.insert(jid.clone());
            first_error.get_or_insert(error);
        }
    }
    if let Some(jid) = &pointer {
        let entry_survives = keep(jid) || (failed.contains(jid) && !matches!(store.get(jid), Ok(None)));
        if !entry_survives {
            if let Err(error) = store.delete(LAST_USER) {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}

/// The order in which the webview asked for saves and erases, by its clock
/// in milliseconds. Each change reaches the store in its own task, and a
/// change a reload or a deadline left behind can arrive after a later one.
/// Applying them as asked keeps a logout from leaving a save that started
/// before it, or erasing a sign-in saved after it.
pub struct Changes(Mutex<Order>);

struct Order {
    /// When the latest erase was asked for.
    erased_at: u64,
    /// When each account's latest save was asked for, in this process.
    saved_at: BTreeMap<String, u64>,
}

pub static CHANGES: Changes = Changes::new();

impl Default for Changes {
    fn default() -> Self {
        Self::new()
    }
}

impl Changes {
    pub const fn new() -> Self {
        Self(Mutex::new(Order { erased_at: 0, saved_at: BTreeMap::new() }))
    }

    fn order(&self) -> MutexGuard<'_, Order> {
        // The order stays valid after a panic in another change.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Saves, unless an erase, or a save of the same account, asked for at
    /// the same time or later already ran: then it writes nothing and answers
    /// false. Behind another account's later save, it leaves `last_user` there.
    pub fn save(
        &self,
        store: &impl SecretStore,
        credentials: &StoredCredentials,
        requested_at: u64,
    ) -> Result<bool, String> {
        let mut order = self.order();
        let superseded = order.saved_at.get(&credentials.jid).is_some_and(|&at| at >= requested_at);
        if requested_at <= order.erased_at || superseded {
            return Ok(false);
        }
        let latest = order.saved_at.values().all(|&at| at < requested_at);
        // Recorded only once written: a save that failed left the older
        // password there, which an erase asked for before it must not spare.
        write_entry(store, credentials)?;
        order.saved_at.insert(credentials.jid.clone(), requested_at);
        if latest {
            store.set(LAST_USER, &credentials.jid)?;
        }
        Ok(true)
    }

    /// Erases every saved sign-in, then `last_user`, except a sign-in saved
    /// later than this erase was asked for.
    pub fn delete(&self, store: &impl SecretStore, requested_at: u64, known: &[String]) -> Result<(), String> {
        let mut order = self.order();
        order.erased_at = order.erased_at.max(requested_at);
        erase(store, known, |jid| order.saved_at.get(jid).is_some_and(|&at| at > requested_at))
    }

    /// Full wipe is an explicit erase, unlike keep-data logout: macOS retries
    /// a refusal of its combined item once.
    #[cfg(any(target_os = "macos", test))]
    pub fn delete_explicit(
        &self,
        store: &impl SecretStore,
        requested_at: u64,
        known: &[String],
    ) -> Result<(), String> {
        let mut order = self.order();
        order.erased_at = order.erased_at.max(requested_at);
        store.retry_denied_access(LAST_USER)?;
        erase(store, known, |jid| order.saved_at.get(jid).is_some_and(|&at| at > requested_at))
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
    use super::{secret_account, SecretKind, SecretStore, StoredCredentials, CHANGES};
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
    pub async fn save_credentials(
        jid: String,
        password: String,
        server: Option<String>,
        requested_at: u64,
    ) -> Result<bool, String> {
        blocking("save", move || {
            CHANGES.save(&IosKeychain, &StoredCredentials { jid, password, server }, requested_at)
        })
        .await
    }

    #[tauri::command]
    pub async fn get_credentials() -> Result<Option<StoredCredentials>, String> {
        blocking("read", || super::load(&IosKeychain)).await
    }

    #[tauri::command]
    pub async fn delete_credentials(requested_at: u64, accounts: Vec<String>) -> Result<(), String> {
        blocking("delete", move || CHANGES.delete(&IosKeychain, requested_at, &accounts)).await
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

    // FLM-2197: Windows lists no items of this app alone. The accounts the
    // app remembers using on the device reach the sign-in a switch left
    // behind, and they can name no other secret.
    #[test]
    fn erases_the_accounts_the_app_remembers_when_the_store_offers_no_listing() {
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
        let store = Unlisted(FakeStore::default());
        store.set("fast-token:alice@example.com", "kept").unwrap();
        save(&store, &alice()).unwrap();
        save(&store, &bob()).unwrap();
        let known = ["alice@example.com", "fast-token:alice@example.com", "last_user"].map(String::from);

        Changes::new().delete(&store, 20, &known).unwrap();

        assert_eq!(left(&store.0), ["fast-token:alice@example.com"]);
    }

    // FLM-2197: a save asked for before a logout, arriving after the logout's
    // erase ran (a reload or a deadline left it behind), writes nothing.
    #[test]
    fn drops_a_save_asked_for_before_an_erase_that_already_ran() {
        let changes = Changes::new();
        let store = FakeStore::default();

        changes.delete(&store, 20, &[]).unwrap();
        assert!(!changes.save(&store, &alice(), 10).unwrap());

        assert!(left(&store).is_empty(), "{:?}", left(&store));
        assert!(changes.save(&store, &bob(), 30).unwrap());
        assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com");
    }

    // FLM-2197: A saved, logout, B saved — whatever order they reach the
    // store in, A is erased and B stays the remembered sign-in.
    #[test]
    fn applies_saves_and_erases_in_the_order_they_were_asked_for() {
        let arrivals: [[&str; 3]; 6] = [
            ["save A", "erase", "save B"],
            ["save A", "save B", "erase"],
            ["erase", "save A", "save B"],
            ["erase", "save B", "save A"],
            ["save B", "save A", "erase"],
            ["save B", "erase", "save A"],
        ];
        for arrival in arrivals {
            let changes = Changes::new();
            let store = FakeStore::default();
            for change in arrival {
                match change {
                    "save A" => {
                        changes.save(&store, &alice(), 10).unwrap();
                    }
                    "erase" => changes.delete(&store, 20, &[]).unwrap(),
                    _ => {
                        changes.save(&store, &bob(), 30).unwrap();
                    }
                }
            }
            assert_eq!(left(&store), ["bob@example.com", "last_user"], "{arrival:?}");
            assert_eq!(load(&store).unwrap().unwrap().jid, "bob@example.com", "{arrival:?}");
        }
    }

    // FLM-2197: a password changed while the sign-in's own save still runs
    // must land last (ChangePasswordModal), whichever save arrives first.
    #[test]
    fn keeps_the_newer_password_of_an_account_saved_twice() {
        let changes = Changes::new();
        let store = FakeStore::default();
        let changed = StoredCredentials { password: "changed".to_string(), ..alice() };

        assert!(changes.save(&store, &changed, 30).unwrap());
        assert!(!changes.save(&store, &alice(), 10).unwrap());

        assert_eq!(load(&store).unwrap().unwrap().password, "changed");
    }

    // FLM-2197: a newer save that fails keeps the older password in place,
    // so a logout asked for before that save still erases it.
    #[test]
    fn erases_an_older_password_a_failed_save_left_in_place() {
        let changes = Changes::new();
        let mut store = FakeStore::default();
        assert!(changes.save(&store, &alice(), 10).unwrap());
        store.failing_set = Some("alice@example.com");
        let changed = StoredCredentials { password: "changed".to_string(), ..alice() };
        assert!(changes.save(&store, &changed, 30).is_err());

        changes.delete(&store, 20, &[]).unwrap();

        assert!(left(&store).is_empty(), "{:?}", left(&store));
    }

    // FLM-2197: a full wipe applies the same order as a logout.
    #[test]
    fn explicit_erase_applies_the_same_order() {
        let changes = Changes::new();
        let store = FakeStore::default();
        changes.save(&store, &bob(), 30).unwrap();

        changes.delete_explicit(&store, 20, &[]).unwrap();
        assert!(!changes.save(&store, &alice(), 10).unwrap());

        assert_eq!(left(&store), ["bob@example.com", "last_user"]);
    }
}
