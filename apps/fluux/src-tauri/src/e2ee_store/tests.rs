use super::*;
use crate::keychain_refusal::RefusalState;
use serde_json::{json, Value};
use std::sync::{Arc, Barrier, Mutex};

const ALICE: &str = "alice@example.org";
const NS: &str = "omemo";
const REFUSAL: &str = "omemo\0trust/bob@example.org/83";
const DECISION: &[u8] = br#"{"state":"untrusted","identityKey":{"__u8":"fJLho8u+BKyDQKgtwNzyEQXZUdLllvzkP5hjJXldShs="}}"#;

#[derive(Default)]
struct Memory {
    values: BTreeMap<String, String>,
    calls: usize,
    read: Option<&'static str>,
    write: Option<&'static str>,
    erase: Option<&'static str>,
    stale: bool,
}

#[derive(Clone, Default)]
struct TestSecrets(Arc<Mutex<Memory>>);

impl SecretStore for TestSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        let mut state = self.0.lock().unwrap();
        state.calls += 1;
        match state.read {
            Some(error) => Err(error.into()),
            None => Ok(state.values.get(account).cloned()),
        }
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        let mut state = self.0.lock().unwrap();
        state.calls += 1;
        if let Some(error) = state.write {
            return Err(error.into());
        }
        state.values.insert(account.into(), secret.into());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        let mut state = self.0.lock().unwrap();
        state.calls += 1;
        if let Some(error) = state.erase {
            return Err(error.into());
        }
        state.values.remove(account);
        Ok(())
    }

    fn verify_cached_current(&self) -> Result<(), String> {
        if self.0.lock().unwrap().stale {
            return Err("Secrets changed; quit and reopen this app".into());
        }
        Ok(())
    }

    fn refused_access(&self, _account: &str) -> Result<RefusalState, String> {
        Ok(
            if self.0.lock().unwrap().read == Some("authorization refused") {
                RefusalState::Held
            } else {
                RefusalState::NotHeld
            },
        )
    }
}

struct Fixture {
    root: PathBuf,
    secrets: TestSecrets,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("fluux-e2ee-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self {
            root,
            secrets: TestSecrets::default(),
        }
    }

    fn store(&self, no_provider: Option<fn() -> bool>) -> Store {
        Store {
            root: self.root.join("app-data"),
            secrets: Arc::new(self.secrets.clone()),
            no_provider,
            storage_modes: StorageModes::default(),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

#[test]
fn openpgp_trust_commits_once_per_revision_and_survives_omemo_erasure() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    let entries = BTreeMap::from([
        ("trust-records".into(), B64.encode(b"decision")),
        ("trust-seal".into(), B64.encode(b"seal")),
    ]);
    assert_eq!(store.commit_trust(ALICE, 0, entries.clone()).unwrap(), 1);
    assert!(store.commit_trust(ALICE, 0, BTreeMap::new()).is_err());
    assert!(store.commit_trust(ALICE, 1, BTreeMap::from([("unknown".into(), "x".into())])).is_err());
    assert!(store.read_trust("bob@example.org").unwrap().is_none());
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    store.erase_account(ALICE, true).unwrap();
    let persisted = fixture.store(None).read_trust(ALICE).unwrap().unwrap();
    assert_eq!(persisted.revision, 1);
    assert_eq!(persisted.entries, entries);
}

#[test]
fn missing_store_directory_requires_explicit_recovery_per_account() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    let decisions = BTreeMap::from([("trust-records".into(), B64.encode(DECISION))]);
    store.commit_trust(ALICE, 0, decisions.clone()).unwrap();
    fs::rename(&store.root, fixture.root.join("old-device")).unwrap();
    assert!(store.get(ALICE, NS, REFUSAL).is_err());
    assert!(store.put(ALICE, NS, REFUSAL.into(), b"new").is_err());
    assert!(store.get("bob@example.org", NS, REFUSAL).unwrap().is_none());
    assert!(store.erase_account(ALICE, false).is_err());
    assert!(store.list(ALICE, NS, "").is_err());
    store.erase_account(ALICE, true).unwrap();
    assert!(store.get(ALICE, NS, REFUSAL).unwrap().is_none());
    assert_eq!(store.read_trust(ALICE).unwrap().unwrap().entries, decisions);

    fs::rename(fixture.root.join("openpgp-trust-v1"), fixture.root.join("old-trust")).unwrap();
    assert!(store.read_trust(ALICE).is_err());
    assert!(store.commit_trust(ALICE, 0, BTreeMap::new()).is_err());
    assert!(store.reset_missing_trust(ALICE, false).is_err());
    assert!(store.reset_missing_trust("bob@example.org", true).is_err());
    assert!(store.read_trust(ALICE).is_err());
    store.reset_missing_trust(ALICE, true).unwrap();
    let reset = store.read_trust(ALICE).unwrap().unwrap();
    assert!(reset.entries.is_empty());
    assert_eq!(store.commit_trust(ALICE, reset.revision, decisions).unwrap(), 1);
    assert!(store.reset_missing_trust(ALICE, true).is_err());
}

#[test]
fn existing_trust_is_adopted_on_read_and_restoration_cancels_reset() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    let entries = BTreeMap::from([("trust-records".into(), B64.encode(DECISION))]);
    store.commit_trust(ALICE, 0, entries.clone()).unwrap();
    let marker = {
        let root = fixture.root.join("openpgp-trust-v1");
        let account = Store { root, ..fixture.store(None) }.account(ALICE).unwrap();
        account.marker
    };
    fs::remove_file(&marker).unwrap();
    assert_eq!(store.read_trust(ALICE).unwrap().unwrap().entries, entries);
    assert!(marker.exists());
    let root = fixture.root.join("openpgp-trust-v1");
    let original = fixture.root.join("saved-trust");
    fs::rename(&root, &original).unwrap();
    assert!(store.read_trust(ALICE).is_err());
    fs::rename(&root, fixture.root.join("empty")).unwrap();
    fs::rename(original, root).unwrap();
    assert!(store.reset_missing_trust(ALICE, true).is_err());
    assert_eq!(store.read_trust(ALICE).unwrap().unwrap().entries, entries);
}

fn assert_tampered<T>(result: Result<T>) {
    let error = result
        .err()
        .expect("tampering must not be reported as absence");
    assert!(error.to_string().starts_with(TAMPERED), "{error}");
    println!("altered or missing snapshot read: {error}");
}

// OMEMO roadmap session 04: Settings sees only backing confirmed by ordinary
// storage operations, without creating files or asking the credential provider.
#[test]
fn linux_storage_status_reports_only_confirmed_account_backing() {
    let get = json!({"account": ALICE, "namespace": NS, "key": REFUSAL});
    let put = json!({"account": ALICE, "namespace": NS, "key": REFUSAL, "valueB64": B64.encode(DECISION)});
    let observed = |fixture: &Fixture, invoke: &Invoke, account: &str, expected: &str| {
        let calls = fixture.secrets.0.lock().unwrap().calls;
        let response = invoke("e2ee_store_linux_status", json!({"account": account})).unwrap();
        assert_eq!(response, expected);
        let additional_provider_calls = fixture.secrets.0.lock().unwrap().calls - calls;
        assert_eq!(additional_provider_calls, 0);
        println!("{account}: {response}, {additional_provider_calls} provider calls from status");
    };

    let fixture = Fixture::new();
    let store = fixture.store(None);
    with_desktop_ipc(store.clone(), |invoke, changes| {
        use std::sync::atomic::Ordering::Relaxed;
        let status = |account, expected| observed(&fixture, invoke, account, expected);
        status(ALICE, "unknown");
        assert!(!store.root.exists());
        assert_eq!(changes.load(Relaxed), 0);
        invoke("e2ee_store_put", put.clone()).unwrap();
        status("Ａlice@EXAMPLE.ORG。", "os-keyring");
        assert_eq!(changes.load(Relaxed), 1);
        assert_eq!(invoke("e2ee_store_get", get.clone()).unwrap(), B64.encode(DECISION));
        assert_eq!(changes.load(Relaxed), 1);
        status("robin@example.org", "unknown");
        fixture.secrets.0.lock().unwrap().read = Some("provider unavailable");
        assert!(invoke("e2ee_store_get", get.clone()).is_err());
        status(ALICE, "unknown");
        assert_eq!(changes.load(Relaxed), 2);
        fixture.secrets.0.lock().unwrap().read = None;
        assert_eq!(invoke("e2ee_store_get", get.clone()).unwrap(), B64.encode(DECISION));
        status(ALICE, "os-keyring");
        assert_eq!(changes.load(Relaxed), 3);
        invoke("e2ee_store_erase_account", json!({"account": ALICE, "confirmed": true})).unwrap();
        status(ALICE, "unknown");
        assert_eq!(changes.load(Relaxed), 4);
        println!("ordinary IPC emitted a status change on initialization, failed load, recovery and erase; unchanged reads emitted none");
    });

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new();
        let store = fixture.store(Some(|| true));
        fixture.secrets.0.lock().unwrap().read = Some("no provider");
        with_desktop_ipc(store.clone(), |invoke, _changes| {
            let status = |account, expected| observed(&fixture, invoke, account, expected);
            status(ALICE, "unknown");
            assert!(!store.root.exists());
            invoke("e2ee_store_put", put).unwrap();
            status(ALICE, "local-file");
            status("robin@example.org", "unknown");
            let fallback = store.account(ALICE).unwrap().fallback();
            fs::set_permissions(fallback, fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(invoke("e2ee_store_get", get).unwrap(), B64.encode(DECISION));
            status(ALICE, "unknown");
        });
    }
}

#[test]
fn linux_storage_status_forgets_mode_when_account_cannot_open() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    with_desktop_ipc(store.clone(), |invoke, changes| {
        use std::sync::atomic::Ordering::Relaxed;
        let status = |account| invoke("e2ee_store_linux_status", json!({"account": account})).unwrap();
        let other = "robin@example.org";
        for account in [ALICE, other] {
            invoke("e2ee_store_put", json!({"account": account, "namespace": NS, "key": REFUSAL, "valueB64": B64.encode(DECISION)})).unwrap();
            assert_eq!(status(account), "os-keyring");
        }
        let lock = store.account(ALICE).unwrap().stem.with_extension("lock");
        fs::remove_file(&lock).unwrap();
        fs::create_dir(&lock).unwrap();
        let error = invoke("e2ee_store_get", json!({"account": ALICE, "namespace": NS, "key": REFUSAL})).unwrap_err();
        assert_eq!(error, "Open sealed store lock");
        assert_eq!(status("Ａlice@EXAMPLE.ORG。"), "unknown");
        assert_eq!(status(other), "os-keyring");
        assert_eq!(changes.load(Relaxed), 3);
        println!("an ordinary read that could not open the account lock cleared only its account and emitted a status change");
    });
}

// FLM-1201 part 1: tampering must not turn a stored refusal into an absent decision.
#[test]
fn authenticates_snapshot_membership_and_values() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    let verified = "omemo\0trust/bob@example.org/901";
    let account = store.account(ALICE).unwrap();
    let path = account.snapshot();
    drop(account);
    store.put(ALICE, NS, REFUSAL.into(), br#"{"state":"undecided","identityKey":{"__u8":"fJLho8u+BKgzQKgtwNwhEF2VHS5Zb84/OYYyV5XUobs="}}"#).unwrap();
    let previous: Snapshot = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    store
        .put(ALICE, NS, verified.into(), br#"{"state":"trusted","identityKey":{"__u8":"mceMOXsFcpuZ/9yrKkS7mz81dAEW77JzB/lmHsG5Dg=="}}"#)
        .unwrap();
    let saved = fs::read(&path).unwrap();
    assert!(!saved
        .windows(DECISION.len())
        .any(|window| window == DECISION));
    let mut snapshot: Snapshot = serde_json::from_slice(&saved).unwrap();
    snapshot
        .records
        .get_mut(NS)
        .unwrap()
        .insert(REFUSAL.into(), previous.records[NS][REFUSAL].clone());
    fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
    assert_tampered(store.get(ALICE, NS, REFUSAL));
    assert_tampered(store.list(ALICE, NS, "omemo\0trust/"));
    let mut snapshot: Snapshot = serde_json::from_slice(&saved).unwrap();
    let records = snapshot.records.get_mut(NS).unwrap();
    let refusal = records.remove(REFUSAL).unwrap();
    fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
    assert_tampered(store.get(ALICE, NS, REFUSAL));
    assert_tampered(store.list(ALICE, NS, "omemo\0trust/"));
    let records = snapshot.records.get_mut(NS).unwrap();
    records.insert(REFUSAL.into(), records.get(verified).unwrap().clone());
    records.insert(verified.into(), refusal);
    fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
    assert_tampered(store.get(ALICE, NS, REFUSAL));
    fs::remove_file(&path).unwrap();
    assert_tampered(store.get(ALICE, NS, REFUSAL));
}

// FLM-1201 part 1: the record's own AEAD must bind its name, independent of the manifest.
#[test]
fn binds_each_record_to_its_name_and_namespace() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    let account = store.account(ALICE).unwrap();
    let (cipher, mut records) = store.load(&account, false).unwrap().unwrap();
    let value = records.remove(NS).unwrap().remove(REFUSAL).unwrap();
    records.insert(
        NS.into(),
        BTreeMap::from([("different-name".into(), value.clone())]),
    );
    records.insert("openpgp".into(), BTreeMap::from([(REFUSAL.into(), value)]));
    save(&account, &cipher, &records).unwrap();
    drop(account);
    assert_tampered(store.get(ALICE, NS, "different-name"));
    assert_tampered(store.get(ALICE, "openpgp", REFUSAL));
}

// FLM-1201 part 1: a refusal or transient read failure must never provision a replacement.
#[test]
fn preserves_keys_across_denial_and_transient_errors() {
    let fixture = Fixture::new();
    let store = fixture.store(Some(|| false));
    fixture.secrets.0.lock().unwrap().read = Some("service stalled");
    let error = store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap_err();
    assert!(error.to_string().starts_with("e2ee-keychain-unavailable"));
    println!("first-write response: {error}");
    assert!(fixture.secrets.0.lock().unwrap().values.is_empty());
    let account = store.account(ALICE).unwrap();
    assert!(!account.snapshot().exists() && !account.fallback().exists());
    drop(account);
    fixture.secrets.0.lock().unwrap().read = None;
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    let keys = fixture.secrets.0.lock().unwrap().values.clone();
    let account = store.account(ALICE).unwrap();
    let fallback = account.fallback();
    fs::write(&fallback, &keys[&account.secret]).unwrap();
    drop(account);
    fixture.secrets.0.lock().unwrap().read = Some("authorization refused");
    let rejected = store.get(ALICE, NS, REFUSAL).unwrap_err();
    assert!(rejected.to_string().starts_with("e2ee-keychain-refused"));
    let error = store
        .put(ALICE, NS, "session:bob".into(), b"new")
        .unwrap_err();
    assert!(error.to_string().starts_with("e2ee-keychain-refused"));
    println!("existing-account write response with an unexpected fallback: {error}");
    fs::remove_file(fallback).unwrap();
    fixture.secrets.0.lock().unwrap().read = None;
    assert_eq!(fixture.secrets.0.lock().unwrap().values, keys);
    assert_eq!(
        store.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
    assert_eq!(store.get(ALICE, NS, "session:bob").unwrap(), None);
}

// FLM-1201 part 1: retry a confirmed initial absence, not an ambiguous keychain read.
#[test]
fn retries_failed_initial_key_write_without_resetting_records() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    fixture.secrets.0.lock().unwrap().write = Some("temporarily read-only");
    assert!(store.put(ALICE, NS, REFUSAL.into(), DECISION).is_err());
    assert_eq!(store.get(ALICE, NS, REFUSAL).unwrap(), None);
    fixture.secrets.0.lock().unwrap().write = None;
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    assert_eq!(
        store.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
}

// FLM-1201 part 1: the no-provider fallback is explicit and keeps the snapshot sealed.
#[test]
fn no_provider_fallback_reopens_and_erases() {
    let fixture = Fixture::new();
    let store = fixture.store(Some(|| true));
    {
        let mut state = fixture.secrets.0.lock().unwrap();
        state.read = Some("no service");
        state.erase = Some("no service");
    }
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    let account = store.account(ALICE).unwrap();
    let key_path = account.fallback();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&key_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    drop(account);
    let reopened = fixture.store(Some(|| false));
    fixture.secrets.0.lock().unwrap().read = Some("service locked");
    let rejected = reopened.get(ALICE, NS, REFUSAL).unwrap_err();
    assert!(rejected
        .to_string()
        .starts_with("e2ee-keychain-unavailable"));
    assert_eq!(
        store.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
    fixture.secrets.0.lock().unwrap().read = None;
    let no_entry = reopened.get(ALICE, NS, REFUSAL).unwrap_err();
    assert!(no_entry
        .to_string()
        .contains("filesystem fallback requires no Secret Service provider"));
    fixture.secrets.0.lock().unwrap().read = Some("no service");
    assert_eq!(
        store.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
    println!("fallback remained readable with no provider; a locked provider returned {rejected}; a provider with no entry returned {no_entry}");
    store.erase_account(ALICE, true).unwrap();
    assert!(!key_path.exists());
    assert!(fixture.secrets.0.lock().unwrap().values.is_empty());
}

// FLM-1201 part 1: two desktop profiles sharing a provider must not share a key or erasure boundary.
#[test]
fn erasing_one_profile_leaves_the_other_profile_readable() {
    let fixture = Fixture::new();
    let first = fixture.store(None);
    let mut second = fixture.store(None);
    second.root = fixture.root.join("dedicated-profile");
    first.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    assert!(second.get(ALICE, NS, REFUSAL).unwrap().is_none());
    second.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    first.erase_account(ALICE, true).unwrap();
    assert!(first.get(ALICE, NS, REFUSAL).unwrap().is_none());
    assert_eq!(
        second.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
    assert_eq!(fixture.secrets.0.lock().unwrap().values.len(), 1);
    println!("two desktop profiles shared a provider; erasing the first left the other readable with its own key");
}

fn assert_unrecognized_profile<T>(result: Result<T>) {
    let error = result
        .err()
        .expect("copied sealed data must not be used or erased");
    assert!(
        error.to_string().starts_with(UNRECOGNIZED_PROFILE),
        "{error}"
    );
}

// The approved profile choices preserve keys on rename and reject unrecognized sealed data.
#[test]
fn a_renamed_profile_keeps_keys_and_a_copy_is_isolated() {
    fn copy_tree(from: &Path, to: &Path) {
        fs::create_dir(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), target).unwrap();
            }
        }
    }
    let fixture = Fixture::new();
    let mut moved = fixture.store(None);
    moved.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    let original = moved.root.clone();
    let mut copy = fixture.store(None);
    copy.root = fixture.root.join("copied-profile");
    copy_tree(&original, &copy.root);
    assert_unrecognized_profile(copy.get(ALICE, NS, REFUSAL));
    assert_unrecognized_profile(copy.list(ALICE, NS, ""));
    assert_unrecognized_profile(copy.put(ALICE, NS, REFUSAL.into(), DECISION));
    assert_unrecognized_profile(copy.delete(ALICE, NS, REFUSAL));
    assert_unrecognized_profile(copy.erase_account(ALICE, true));
    assert_eq!(fixture.secrets.0.lock().unwrap().values.len(), 1);
    let renamed = fixture.root.join("renamed-profile");
    fs::rename(original, &renamed).unwrap();
    moved.root = renamed;
    assert_eq!(
        moved.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
    moved.erase_account(ALICE, true).unwrap();
    assert_eq!(moved.get(ALICE, NS, REFUSAL).unwrap(), None);
    assert!(fixture.secrets.0.lock().unwrap().values.is_empty());
    assert_unrecognized_profile(copy.get(ALICE, NS, REFUSAL));
    println!("the copied profile rejected reads, writes and erasure; the renamed profile retained the refusal and erased its original key");
}

// FLM-1201 part 1: serialized writers must not overwrite each other's changes.
#[test]
fn serializes_independent_writers_across_namespaces() {
    let fixture = Fixture::new();
    let start = Barrier::new(8);
    std::thread::scope(|scope| {
        for device in 0..8u8 {
            let store = fixture.store(None);
            let start = &start;
            scope.spawn(move || {
                start.wait();
                let namespace = if device % 2 == 0 { NS } else { "openpgp" };
                store
                    .put(ALICE, namespace, format!("pk/{device}"), &[device])
                    .unwrap();
            });
        }
    });
    let store = fixture.store(None);
    assert_eq!(
        store.list(ALICE, NS, "pk/").unwrap(),
        ["pk/0", "pk/2", "pk/4", "pk/6"]
    );
    assert_eq!(
        store.list(ALICE, "openpgp", "pk/").unwrap(),
        ["pk/1", "pk/3", "pk/5", "pk/7"]
    );
    assert_eq!(fixture.secrets.0.lock().unwrap().values.len(), 1);
}

// FLM-1201 part 1: a failed replacement cannot truncate previously committed state.
#[test]
fn failed_commit_leaves_the_previous_snapshot_intact() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    let account = store.account(ALICE).unwrap();
    let path = account.snapshot();
    drop(account);
    let saved = fs::read(&path).unwrap();
    let temp_path = temporary_path(&path);
    fs::create_dir(&temp_path).unwrap();
    assert!(store.put(ALICE, NS, REFUSAL.into(), b"verified").is_err());
    let after = fs::read(&path).unwrap();
    assert_eq!(after, saved);
    println!(
        "failed replacement left all {} snapshot bytes unchanged",
        after.len()
    );
    assert_eq!(
        fixture
            .store(None)
            .get(ALICE, NS, REFUSAL)
            .unwrap()
            .as_deref(),
        Some(DECISION)
    );
}

type Invoke = dyn Fn(&str, Value) -> Result<Value, Value>;
type InvokeActions<'a> = dyn Fn(&Invoke) + 'a;

fn with_desktop_ipc(store: Store, actions: impl FnOnce(&Invoke, &std::sync::atomic::AtomicUsize)) {
    with_desktop_app(store, |_, invoke, changes| actions(invoke, changes));
}

fn with_desktop_app(
    store: Store,
    actions: impl FnOnce(&tauri::AppHandle<tauri::test::MockRuntime>, &Invoke, &std::sync::atomic::AtomicUsize),
) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::Listener as _;
    let openpgp = crate::openpgp::OpenpgpState::for_testing(store.root.with_file_name("openpgp-state"));
    let app = mock_builder()
        .manage(store)
        .manage(StorageModes::default())
        .manage(ProfileLock::default())
        .manage(Arc::new(openpgp))
        .invoke_handler(tauri::generate_handler![
            crate::openpgp::openpgp_ensure_key,
            crate::openpgp::openpgp_prewarm,
            crate::openpgp::openpgp_retry_keychain_access,
            crate::openpgp::openpgp_backup_import,
            crate::openpgp::openpgp_backup_import_selected,
            crate::openpgp::openpgp_forget_account,
            crate::openpgp::openpgp_rotate_encryption_subkey,
            #[cfg(target_os = "macos")]
            commands::e2ee_store_retry_keychain_access,
            commands::e2ee_store_account_key,
            commands::e2ee_store_get,
            commands::e2ee_store_put,
            commands::e2ee_store_list,
            commands::e2ee_store_delete,
            commands::e2ee_store_erase_account,
            commands::e2ee_store_linux_status,
        ])
        .build(mock_context(noop_assets()))
        .unwrap();
    let view = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let changes = Arc::new(AtomicUsize::new(0));
    let observed = changes.clone();
    // Match the name the Settings listener uses, not the emitter’s constant.
    app.listen("e2ee-store-linux-status-changed", move |event| {
        assert_eq!(event.payload(), "null");
        observed.fetch_add(1, Ordering::Relaxed);
    });
    let handle = app.handle().clone();
    actions(&handle, &move |cmd, body| {
        get_ipc_response(
            &view,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }
                    .parse()
                    .unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize().unwrap())
    }, &changes);
    // The mock app outlives this call; its process would have ended here.
    tauri::Manager::state::<ProfileLock>(&app).release();
}

// FLM-1201 part 1: isolated command routing, byte round-trip and explicit account erasure.
#[test]
fn desktop_ipc_reopens_and_erases_only_the_confirmed_account() {
    let fixture = Fixture::new();
    let with_webview = |actions: &InvokeActions| with_desktop_ipc(fixture.store(None), |invoke, _| actions(invoke));
    let alice = "alice+desktop@example.org";
    let other = "alice_desktop@example.org";
    let equivalent_alice = "Ａlice+Ｄesktop@EXAMPLE.ORG。";
    let get = |account, key| json!({"account": account, "namespace": NS, "key": key});
    with_webview(&|invoke| {
        invoke("e2ee_store_put", json!({"account": alice, "namespace": NS, "key": "omemo\0identity", "valueB64": "AAH+/w=="})).unwrap();
        invoke("e2ee_store_put", json!({"account": alice, "namespace": NS, "key": REFUSAL, "valueB64": B64.encode(DECISION)})).unwrap();
        invoke(
            "e2ee_store_put",
            json!({"account": other, "namespace": NS, "key": "omemo\0session/alice@example.org/83", "valueB64": "AAH+/w=="}),
        )
        .unwrap();
        invoke(
            "e2ee_store_put",
            json!({"account": other, "namespace": NS, "key": "omemo\0pk/7", "valueB64": ""}),
        )
        .unwrap();
    });
    with_webview(&|invoke| {
        assert_eq!(
            invoke("e2ee_store_get", get(equivalent_alice, "omemo\0identity")).unwrap(),
            json!("AAH+/w==")
        );
        assert_eq!(
            invoke("e2ee_store_get", get(other, "omemo\0pk/7")).unwrap(),
            json!("")
        );
        assert_eq!(
            invoke("e2ee_store_get", get(other, "omemo\0identity")).unwrap(),
            Value::Null
        );
        assert_eq!(
            invoke("e2ee_store_get", get(alice, REFUSAL)).unwrap(),
            json!(B64.encode(DECISION))
        );
        assert_eq!(
            invoke(
                "e2ee_store_get",
                get(other, "omemo\0session/alice@example.org/83")
            )
            .unwrap(),
            json!("AAH+/w==")
        );
        assert_eq!(
            invoke(
                "e2ee_store_list",
                json!({"account": other, "namespace": NS, "prefix": "omemo\0pk/"})
            )
            .unwrap(),
            json!(["omemo\0pk/7"])
        );
        invoke(
            "e2ee_store_delete",
            json!({"account": other, "namespace": NS, "key": "omemo\0pk/7"}),
        )
        .unwrap();
        assert_eq!(
            invoke(
                "e2ee_store_list",
                json!({"account": other, "namespace": NS, "prefix": "omemo\0pk/"})
            )
            .unwrap(),
            json!([])
        );
        assert_eq!(
            invoke(
                "e2ee_store_erase_account",
                json!({"account": alice, "confirmed": false})
            ),
            Err(json!("e2ee-store-erase-not-confirmed"))
        );
        assert_eq!(
            invoke("e2ee_store_get", get(alice, REFUSAL)).unwrap(),
            json!(B64.encode(DECISION))
        );
        println!("reopened IPC: identity, prekey, session and trust bytes round-tripped; a missing scoped identity returned null");
        fixture.secrets.0.lock().unwrap().erase = Some("keychain locked");
        assert!(invoke(
            "e2ee_store_erase_account",
            json!({"account": alice, "confirmed": true})
        )
        .is_err());
        assert_eq!(
            invoke("e2ee_store_get", get(alice, REFUSAL)).unwrap(),
            json!(B64.encode(DECISION))
        );
        fixture.secrets.0.lock().unwrap().erase = None;
        invoke(
            "e2ee_store_erase_account",
            json!({"account": equivalent_alice, "confirmed": true}),
        )
        .unwrap();
        assert_eq!(
            invoke("e2ee_store_get", get(alice, REFUSAL)).unwrap(),
            Value::Null
        );
        assert_eq!(
            invoke(
                "e2ee_store_get",
                get(other, "omemo\0session/alice@example.org/83")
            )
            .unwrap(),
            json!("AAH+/w==")
        );
        let keys = fixture.secrets.0.lock().unwrap().values.len();
        assert_eq!(keys, 1);
        println!("confirmed erase: selected account returned null; other account retained its session and {keys} master key");
    });
}

#[cfg(target_os = "linux")]
#[path = "linux_provider_tests.rs"]
mod linux_provider_tests;

#[cfg(target_os = "linux")]
#[path = "btrfs_tests.rs"]
mod btrfs_tests;

// The approved cloned-drive choice guards the locator even when both mounts have the same on-disk identity.
#[cfg(unix)]
#[test]
fn btrfs_authorization_rejects_both_duplicate_mount_records() {
    let fixture = Fixture::new();
    let inode = unix_profile_inode(&File::open(&fixture.root).unwrap()).unwrap();
    let metadata = uuid::Uuid::new_v4();
    let temporary_mount = uuid::Uuid::new_v4();
    let mount_record = |mount: uuid::Uuid, temporary| {
        let path = fixture.root.join(mount.to_string());
        fs::create_dir(&path).unwrap();
        fs::write(path.join("metadata_uuid"), format!("{metadata}\n")).unwrap();
        fs::write(
            path.join("temp_fsid"),
            if temporary { b"1\n" } else { b"0\n" },
        )
        .unwrap();
        let ids = BtrfsProfileIds {
            mount: *mount.as_bytes(),
            metadata: *metadata.as_bytes(),
            subvolume: 256,
        };
        (ids, path)
    };
    let (original, _) = mount_record(metadata, false);
    let before = original.authorized_locator(&inode, &fixture.root).unwrap();
    let (duplicate, duplicate_record) = mount_record(temporary_mount, true);
    for ids in [&original, &duplicate] {
        let error = ids
            .authorized_locator(&inode, &fixture.root)
            .expect_err("duplicate mount must not authorize the locator");
        assert!(
            error.to_string().starts_with(DUPLICATE_BTRFS_PROFILE),
            "{error}"
        );
    }
    fs::remove_dir_all(duplicate_record).unwrap();
    assert_eq!(
        original.authorized_locator(&inode, &fixture.root).unwrap(),
        before
    );
}

// The approved restart guarantee excludes an ioctl mount UUID from the durable locator.
#[cfg(unix)]
#[test]
fn btrfs_locator_does_not_change_with_the_mount_uuid() {
    let fixture = Fixture::new();
    let inode = unix_profile_inode(&File::open(&fixture.root).unwrap()).unwrap();
    let metadata = *uuid::Uuid::new_v4().as_bytes();
    let original = BtrfsProfileIds {
        mount: metadata,
        metadata,
        subvolume: 256,
    };
    let remount = BtrfsProfileIds {
        mount: *uuid::Uuid::new_v4().as_bytes(),
        ..original
    };
    assert_eq!(
        original.locator(&inode),
        remount.locator(&inode),
        "mount UUID must not change the durable locator"
    );
}

#[cfg(target_os = "macos")]
mod rotation;
#[cfg(target_os = "macos")]
pub(crate) use rotation::{interrupt_rotation_write, rotation_probe};


// FLM-1950: opting in survives relaunch and a missing decision cannot silently disable protection.
#[test]
fn mobile_omemo_opt_in_reopens_and_fails_closed_when_missing() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    assert!(!store.mobile_opt_in(ALICE).unwrap());
    store.set_mobile_opt_in(ALICE, true).unwrap();
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();

    let reopened = fixture.store(None);
    assert!(reopened.mobile_opt_in("Ａlice@EXAMPLE.ORG.").unwrap());
    assert!(!reopened.mobile_opt_in("robin@example.org").unwrap());
    let account = reopened.account(ALICE).unwrap();
    let marker = account.stem.with_extension("omemo-opt-in");
    fs::remove_file(marker).unwrap();
    drop(account);
    assert!(reopened.mobile_opt_in(ALICE).is_err());
    reopened.erase_account(ALICE, true).unwrap();
    assert!(!reopened.mobile_opt_in(ALICE).unwrap());
}

#[test]
fn omemo_refusal_survives_profile_loss_but_not_explicit_erasure() {
    let fixture = Fixture::new();
    let mut store = fixture.store(None);
    let profile = fixture.root.join("profile");
    store.root = profile.join("e2ee-store-v1");
    let key = "e2ee/omemo:2\0device-trust/2/bob@example.org";
    let refused = "ab".repeat(32);
    let verified = "cd".repeat(32);
    let state = json!({
        "ids": [42], "devices": {"42": {"fingerprint": refused}},
        "keys": {
            (refused.clone()): {"decision":"untrusted", "by":"user"},
            (verified.clone()): {"decision":"verified", "by":"user"}
        }
    });
    store
        .put(ALICE, NS, key.into(), &serde_json::to_vec(&state).unwrap())
        .unwrap();
    // Lose the entire profile, including the initialization marker.
    fs::rename(profile, fixture.root.join("old")).unwrap();
    assert!(store.get("eve@example.org", NS, key).unwrap().is_none());
    let recovered = store
        .get(ALICE, NS, key)
        .unwrap()
        .expect("recover refused keys");
    let row: Value = serde_json::from_slice(&recovered).unwrap();
    assert_eq!(
        row,
        json!({"ids":[], "devices":{}, "keys": {
            (refused): {"decision":"untrusted","by":"user"}
        }})
    );
    store.erase_account(ALICE, true).unwrap();
    assert!(store.get(ALICE, NS, key).unwrap().is_none());
}

#[test]
fn omemo_refusal_requires_explicit_approval_to_lift() {
    let fixture = Fixture::new();
    let store = fixture.store(None);
    let key = "e2ee/omemo:2\0device-trust/2/bob@example.org";
    let fp = "af".repeat(32);
    let put = |decision: &str, by: &str| {
        let state = json!({"ids":[], "devices":{}, "keys": {
            (fp.clone()): {"decision":decision, "by":by}
        }});
        store.put(ALICE, NS, key.into(), &serde_json::to_vec(&state).unwrap())
    };
    put("untrusted", "user").unwrap();
    put("tofu", "blind-trust").unwrap();
    let recovered = store.get(ALICE, NS, key).unwrap().unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&recovered).unwrap()["keys"][&fp]["decision"],
        "untrusted"
    );
    put("tofu", "user").unwrap();
    store.delete(ALICE, NS, key).unwrap();
    assert!(store.get(ALICE, NS, key).unwrap().is_none());
}

#[test]
fn omemo_refusals_from_older_profiles_are_preserved_on_owner_discovery() {
    let fixture = Fixture::new();
    let mut store = fixture.store(None);
    let profile = fixture.root.join("profile");
    store.root = profile.join("e2ee-store-v1");
    let prefix = "e2ee/omemo:2\0device-trust/2/";
    let key = format!("{prefix}bob@example.org");
    let fp = "af".repeat(32);
    let row = json!({"ids":[], "devices":{}, "keys": {
        (fp.clone()): {"decision":"untrusted", "by":"user"}
    }});
    store
        .put(ALICE, NS, key.clone(), &serde_json::to_vec(&row).unwrap())
        .unwrap();
    // Simulate an existing authenticated snapshot without a recovery slot.
    store.erase_refusals(&store.account(ALICE).unwrap()).unwrap();
    assert_eq!(store.list(ALICE, NS, prefix).unwrap(), [key.clone()]);
    fs::rename(profile, fixture.root.join("old")).unwrap();
    let recovered = store.get(ALICE, NS, &key).unwrap().expect("inactive contact");
    assert_eq!(serde_json::from_slice::<Value>(&recovered).unwrap(), row);
}

#[test]
fn desktop_ipc_admits_only_the_profile_lock_holder_with_current_keys() {
    use super::profile_lock::acquire;
    use crate::openpgp::{OpenpgpState, PublicKeyInfo};
    let fixture = Fixture::new();
    let store = fixture.store(None);
    let root = store.root.clone();
    let openpgp_dir = root.with_file_name("openpgp-state");
    let mut other = super::profile_lock::tests::hold_in_child(&root);
    let busy = |error: &str| error.starts_with("e2ee-profile-busy:");
    let unconfirmed = |error: Value| error.as_str().unwrap().starts_with("e2ee-keys-unconfirmed:");
    with_desktop_app(store, |app, invoke, _| {
        let put = || invoke("e2ee_store_put", json!({"account": ALICE, "namespace": NS, "key": REFUSAL, "valueB64": B64.encode(DECISION)}));
        let get = || invoke("e2ee_store_get", json!({"account": ALICE, "namespace": NS, "key": REFUSAL}));
        assert!(busy(put().unwrap_err().as_str().unwrap()));
        assert!(busy(get().unwrap_err().as_str().unwrap()));
        // The holder saves an OpenPGP key and rotates its subkey.
        let holder = std::sync::Arc::new(OpenpgpState::for_testing(openpgp_dir));
        holder.ensure_key_sync(ALICE, &format!("xmpp:{ALICE}")).unwrap();
        let rotated = tauri::async_runtime::block_on(holder.rotate_encryption_subkey(ALICE.into())).unwrap();
        // Nor may this process unlock, replace or delete that key before the holder quits.
        let user = format!("xmpp:{ALICE}");
        let backup = json!({"accountJid": ALICE, "backupMessage": "", "passphrase": "", "selectedFingerprint": ""});
        for (command, args) in [
            ("openpgp_prewarm", json!({"accountJid": ALICE, "userId": user})),
            ("openpgp_ensure_key", json!({"accountJid": ALICE, "userId": user})),
            ("openpgp_retry_keychain_access", json!({"accountJid": ALICE})),
            ("openpgp_backup_import", backup.clone()),
            ("openpgp_backup_import_selected", backup),
            ("openpgp_forget_account", json!({"accountJid": ALICE})),
            ("openpgp_rotate_encryption_subkey", json!({"accountJid": ALICE})),
        ] {
            assert!(busy(invoke(command, args).unwrap_err().as_str().unwrap()), "{command}");
        }
        let state = tauri::Manager::state::<std::sync::Arc<OpenpgpState>>(app).inner().clone();
        assert!(!state.prewarm_for_profile(app, ALICE.into()));
        other.kill().unwrap();
        other.wait().unwrap();
        // Keys cached before taking over are checked before startup unlocks
        // anything; a refused admission keeps no lock.
        fixture.secrets.0.lock().unwrap().stale = true;
        assert!(!state.prewarm_for_profile(app, ALICE.into()));
        assert!(state.unlocked_key(ALICE).is_none());
        drop(acquire(&root).unwrap());
        assert!(unconfirmed(get().unwrap_err()));
        drop(acquire(&root).unwrap());
        // With current keys, startup is this process's first admission: it
        // keeps the lock and unlocks the key the holder last saved.
        fixture.secrets.0.lock().unwrap().stale = false;
        assert!(state.prewarm_for_profile(app, ALICE.into()));
        assert!(busy(&acquire(&root).unwrap_err().to_string()));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let unlocked = loop {
            if let Some(key) = state.unlocked_key(ALICE) {
                break key;
            }
            assert!(std::time::Instant::now() < deadline, "startup never unlocked the key");
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        assert_eq!(
            serde_json::to_value(PublicKeyInfo::from(&unlocked)).unwrap(),
            serde_json::to_value(PublicKeyInfo::from(&rotated)).unwrap()
        );
        // Holding the lock, the check does not run again.
        fixture.secrets.0.lock().unwrap().stale = true;
        put().unwrap();
        assert_eq!(get().unwrap(), json!(B64.encode(DECISION)));
    });
    println!("the sealed store and OpenPGP commands refused a profile another process held, or keys cached before taking over, and startup, as the first admitted operation, kept the lock and unlocked the last saved key");
}
