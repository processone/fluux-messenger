//! Native record of the one server pin each account trusts, and the single-use
//! challenge that turns a refused attempt into that record.
//!
//! The challenge exists only in native memory: a refused handshake creates it, the
//! `trust_certificate` command (which carries the fingerprint shown or typed) turns it into an
//! approval, and the next handshake for that account consumes the approval. The record
//! is written only after that fresh handshake succeeded.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tls_trust_policy::certificate_pin::Pin;

pub(crate) const FILE_NAME: &str = "trusted-certificates.json";
/// An approval nobody used within this time is gone; the person starts again.
const APPROVAL_TTL: Duration = Duration::from_secs(120);

/// How the endpoint that presented the certificate was reached.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Route {
    DirectTls,
    Starttls,
}

impl From<super::ConnectionMode> for Route {
    fn from(mode: super::ConnectionMode) -> Self {
        match mode {
            super::ConnectionMode::Tcp => Route::Starttls,
            super::ConnectionMode::DirectTls => Route::DirectTls,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TrustedCertificate<P = Pin> {
    pub domain: String,
    pub fingerprint: P,
    pub host: String,
    pub port: u16,
    pub route: Route,
    pub saved_at: u64,
}

impl<P> TrustedCertificate<P> {
    fn with_pin<Q>(self, fingerprint: Q) -> TrustedCertificate<Q> {
        TrustedCertificate {
            domain: self.domain,
            fingerprint,
            host: self.host,
            port: self.port,
            route: self.route,
            saved_at: self.saved_at,
        }
    }
}

/// Desktop records keep their existing bare, lowercase key; phones normalize the localpart
/// and domain just as the saved connection policy does before encoding the host.
pub(crate) fn account_key(account: &str) -> String {
    let bare = account.split('/').next().unwrap_or(account).trim();
    #[cfg(any(target_os = "ios", target_os = "android"))]
    return mobile_account_key(bare);
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    bare.to_lowercase()
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
pub(crate) fn mobile_account_key(bare: &str) -> String {
    let normalizer = icu_normalizer::ComposingNormalizerBorrowed::new_nfc();
    let bare = normalizer.normalize(bare).to_lowercase();
    if let Some((local, domain)) = bare.rsplit_once('@') {
        if let Ok(domain) = mobile_domain(domain) {
            return format!("{local}@{domain}");
        }
    }
    bare
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
pub(crate) fn mobile_domain(domain: &str) -> Result<String, String> {
    let encoded = super::to_ascii_host(domain)?;
    tls_trust_policy::certificate_pin::certificate_name(&encoded)
        .map(str::to_owned)
        .ok_or_else(|| "Invalid XMPP certificate domain".into())
}

pub(crate) fn same_domain(a: &str, b: &str) -> bool {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    return matches!((mobile_domain(a), mobile_domain(b)), (Ok(a), Ok(b)) if a == b);
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    match (super::to_ascii_host(a), super::to_ascii_host(b)) {
        (Ok(a), Ok(b)) => a.eq_ignore_ascii_case(&b),
        _ => a.eq_ignore_ascii_case(b),
    }
}

/// The record file: one entry per account, written whole and atomically so a crash
/// never leaves half a record.
struct Records {
    path: std::path::PathBuf,
    entries: Mutex<BTreeMap<String, TrustedCertificate>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecordFile {
    version: u32,
    #[serde(deserialize_with = "unique_records")]
    entries: BTreeMap<String, TrustedCertificate<String>>,
}

fn unique_records<'de, D: serde::Deserializer<'de>>(
    reader: D,
) -> Result<BTreeMap<String, TrustedCertificate<String>>, D::Error> {
    struct Entries;
    impl<'de> serde::de::Visitor<'de> for Entries {
        type Value = BTreeMap<String, TrustedCertificate<String>>;

        fn expecting(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            out.write_str("one trust record per account")
        }

        fn visit_map<A: serde::de::MapAccess<'de>>(
            self,
            mut source: A,
        ) -> Result<Self::Value, A::Error> {
            let mut entries = BTreeMap::new();
            while let Some((account, record)) = source.next_entry()? {
                if entries.insert(account, record).is_some() {
                    return Err(serde::de::Error::custom("duplicate account trust record"));
                }
            }
            Ok(entries)
        }
    }
    reader.deserialize_map(Entries)
}

impl Records {
    fn open(path: std::path::PathBuf) -> Result<Self, String> {
        let entries = match std::fs::read(&path) {
            Ok(bytes) => {
                let file: RecordFile = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("Trusted certificate records are unreadable: {e}"))?;
                let parse = match file.version {
                    1 => Pin::parse_legacy,
                    2 => Pin::parse_tagged,
                    _ => {
                        return Err("Trusted certificate records have an unsupported version".into())
                    }
                };
                file.entries
                    .into_iter()
                    .map(|(key, entry)| {
                        let pin = parse(&entry.fingerprint)
                            .ok_or("Trusted certificate records contain an invalid pin")?;
                        Ok((key, entry.with_pin(pin)))
                    })
                    .collect::<Result<_, String>>()?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(format!("Trusted certificate records cannot be read: {e}")),
        };
        Ok(Self {
            path,
            entries: Mutex::new(entries),
        })
    }

    /// The in-memory records move only when the write succeeded.
    fn change(
        &self,
        edit: impl FnOnce(&mut BTreeMap<String, TrustedCertificate>) -> Result<(), String>,
    ) -> Result<(), String> {
        use std::io::Write;
        let mut entries = self.entries.lock().unwrap();
        let mut next = entries.clone();
        edit(&mut next)?;
        let bytes = serde_json::to_vec(&RecordFile {
            version: 2,
            entries: next
                .iter()
                .map(|(account, entry)| {
                    (
                        account.clone(),
                        entry.clone().with_pin(entry.fingerprint.tagged()),
                    )
                })
                .collect(),
        })
        .map_err(|e| e.to_string())?;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("create dir: {e}"))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let mut file = std::fs::File::create(&tmp).map_err(|e| format!("create: {e}"))?;
        file.write_all(&bytes).map_err(|e| format!("write: {e}"))?;
        file.sync_all().map_err(|e| format!("sync: {e}"))?;
        std::fs::rename(&tmp, &self.path).map_err(|e| format!("rename: {e}"))?;
        *entries = next;
        Ok(())
    }
}

type Store = Mutex<Option<Result<Arc<Records>, String>>>;

/// Holds the open file, or the reason it could not be opened: an unreadable file must
/// refuse sign-in rather than read as "no certificate".
static STORE: LazyLock<Store> = LazyLock::new(|| Mutex::new(None));

/// Opens (or replaces) the record file.
#[cfg(test)]
pub(crate) fn open(path: std::path::PathBuf) {
    *STORE.lock().unwrap() = Some(Records::open(path).map(Arc::new));
}

/// Opens the record file in the app data folder the first time it is needed.
pub(crate) fn ensure_open(app: &tauri::AppHandle) {
    use tauri::Manager;
    let mut store = STORE.lock().unwrap();
    if store.is_some() {
        return;
    }
    *store = Some(match app.path().app_data_dir() {
        Ok(dir) => Records::open(dir.join(FILE_NAME)).map(Arc::new),
        Err(error) => Err(format!(
            "No app data folder for trusted certificates ({error})"
        )),
    });
}

fn store() -> Result<Arc<Records>, String> {
    match STORE.lock().unwrap().as_ref() {
        Some(opened) => opened.clone(),
        None => Err("Trusted certificate storage is not available".to_owned()),
    }
}

pub(crate) fn get(account: &str) -> Result<Option<TrustedCertificate>, String> {
    Ok(store()?
        .entries
        .lock()
        .unwrap()
        .get(&account_key(account))
        .cloned())
}

/// Compare under the write lock so Forget or a newer approval cannot be overwritten.
pub(crate) fn replace(
    account: &str,
    expected: Option<&TrustedCertificate>,
    certificate: TrustedCertificate,
) -> Result<(), String> {
    let key = account_key(account);
    store()?.change(|entries| {
        if entries.get(&key) != expected {
            return Err("The server trust record changed during sign-in".into());
        }
        entries.insert(key, certificate);
        Ok(())
    })
}

#[cfg(test)]
pub(crate) fn save(account: &str, certificate: &TrustedCertificate) -> Result<(), String> {
    replace(account, get(account)?.as_ref(), certificate.clone())
}

pub(crate) fn forget(account: &str) -> Result<(), String> {
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    state.refusals.remove(&key);
    state.approvals.remove(&key);
    store()?.change(|entries| {
        entries.remove(&key);
        Ok(())
    })
}

pub(crate) fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ReviewKind {
    UnknownIssuer,
    Changed,
    KeyChanged,
}

/// Everything a refused attempt binds an approval to.
#[derive(Clone, Debug)]
pub(crate) struct Refusal {
    pub challenge: String,
    pub kind: ReviewKind,
    pub window: String,
    pub domain: String,
    pub host: String,
    pub port: u16,
    pub route: Route,
    pub fingerprint: String,
    pub leaf_fingerprint: String,
    pub saved: Option<TrustedCertificate>,
    pub not_before: i64,
    pub not_after: i64,
    /// A changed certificate with a wrong name or expired dates is shown but never approved.
    pub reviewable: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct Approval {
    pub(super) challenge: String,
    claimed: bool,
    window: String,
    domain: String,
    host: String,
    port: u16,
    route: Route,
    pub fingerprint: String,
    pub leaf_fingerprint: String,
    pub saved: Option<TrustedCertificate>,
    created: Instant,
}

#[derive(Default)]
struct State {
    refusals: HashMap<String, Refusal>,
    approvals: HashMap<String, Approval>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));

/// A new refusal supersedes the earlier challenge and any approval.
pub(crate) fn record_refusal(account: &str, mut refusal: Refusal) -> Refusal {
    refusal.challenge = uuid::Uuid::new_v4().to_string();
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    state.approvals.remove(&key);
    state.refusals.insert(key, refusal.clone());
    refusal
}

pub(crate) fn refusal_for(account: &str, window: &str) -> Option<Refusal> {
    STATE
        .lock()
        .unwrap()
        .refusals
        .get(&account_key(account))
        .filter(|refusal| refusal.window == window)
        .cloned()
}

pub(crate) fn withdraw(account: &str, challenge: &str) {
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    if state
        .refusals
        .get(&key)
        .is_some_and(|refusal| refusal.challenge == challenge)
    {
        state.refusals.remove(&key);
        state.approvals.remove(&key);
    }
    if state
        .approvals
        .get(&key)
        .is_some_and(|approval| approval.challenge == challenge)
    {
        state.approvals.remove(&key);
    }
}

pub(crate) fn withdraw_all(account: &str) {
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    state.refusals.remove(&key);
    state.approvals.remove(&key);
}

/// Turns the account's refusal into an approval, once. The challenge, the window and the
/// fingerprint (shown or typed) must all match what the refused attempt presented.
pub(crate) fn approve(
    account: &str,
    window: &str,
    challenge: &str,
    typed_fingerprint: &str,
) -> Result<(), String> {
    let typed = super::pinned::normalize_fingerprint(typed_fingerprint)
        .ok_or("Enter all 64 digits of the fingerprint")?;
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    let refusal = state
        .refusals
        .get(&key)
        .filter(|refusal| refusal.challenge == challenge && refusal.window == window)
        .cloned()
        .ok_or("This certificate review is no longer current; sign in again")?;
    if !refusal.reviewable {
        return Err("This certificate cannot be trusted".to_owned());
    }
    if typed != refusal.fingerprint {
        return Err("The fingerprint does not match the server key".to_owned());
    }
    // Single use: the challenge cannot approve twice.
    state.refusals.remove(&key);
    state.approvals.insert(
        key,
        Approval {
            challenge: refusal.challenge,
            claimed: false,
            window: refusal.window,
            domain: refusal.domain,
            host: refusal.host,
            port: refusal.port,
            route: refusal.route,
            fingerprint: refusal.fingerprint,
            leaf_fingerprint: refusal.leaf_fingerprint,
            saved: refusal.saved,
            created: Instant::now(),
        },
    );
    Ok(())
}

pub(crate) fn claim_approval(
    account: &str,
    window: &str,
    challenge: &str,
) -> Result<Approval, String> {
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    let approval = state
        .approvals
        .get(&key)
        .filter(|approval| {
            !approval.claimed && approval.challenge == challenge && approval.window == window
        })
        .ok_or("Certificate approval is no longer current; review it again")?;
    if !approval.current() {
        state.approvals.remove(&key);
        return Err("Certificate approval expired; review it again".into());
    }
    let approval = state.approvals.get_mut(&key).unwrap();
    approval.claimed = true;
    Ok(approval.clone())
}

pub(crate) fn finish_approval(
    account: &str,
    approval: &Approval,
    save: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    if !state.approvals.get(&key).is_some_and(|active| {
        active.claimed && active.challenge == approval.challenge && active.current()
    }) {
        return Err("Certificate approval is no longer current; review it again".into());
    }
    // Withdrawal and saving race under this lock; removing the approval makes this the final use.
    state.approvals.remove(&key);
    save()
}

impl Approval {
    pub(crate) fn current(&self) -> bool {
        self.created.elapsed() <= APPROVAL_TTL
    }

    pub(crate) fn names_endpoint(&self, domain: &str, host: &str, port: u16, route: Route) -> bool {
        same_domain(&self.domain, domain)
            && self.host.eq_ignore_ascii_case(host)
            && self.port == port
            && self.route == route
    }
}

#[cfg(test)]
pub(crate) fn reset_for_tests(path: std::path::PathBuf) {
    *STATE.lock().unwrap() = State::default();
    open(path);
}

#[cfg(test)]
pub(crate) static TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
pub(crate) struct TestStoreDir(std::path::PathBuf);

#[cfg(test)]
impl TestStoreDir {
    pub(crate) fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("fluux-pins-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    pub(crate) fn store(&self) -> std::path::PathBuf {
        self.0.join(FILE_NAME)
    }
}

#[cfg(test)]
impl Drop for TestStoreDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refusal(window: &str, fingerprint: &str) -> Refusal {
        Refusal {
            challenge: String::new(),
            kind: ReviewKind::UnknownIssuer,
            window: window.to_owned(),
            domain: "chat.example.test".to_owned(),
            host: "xmpp.example.test".to_owned(),
            port: 5223,
            route: Route::DirectTls,
            fingerprint: fingerprint.to_owned(),
            leaf_fingerprint: fingerprint.to_owned(),
            saved: None,
            not_before: 0,
            not_after: i64::MAX,
            reviewable: true,
        }
    }

    // FLM-1853: only the retry bearing this approval may claim it,
    // and cancellation, expiration or a prior claim never returns another approval.
    #[test]
    fn approval_cannot_outlive_its_explicit_retry() {
        let _lock = TEST_LOCK.lock().unwrap();
        let account = "retry@chat.example.test";
        let fingerprint = "98".repeat(32);
        let create = || {
            let refusal = record_refusal(account, refusal("login", &fingerprint));
            approve(account, "login", &refusal.challenge, &fingerprint).unwrap();
            refusal.challenge
        };
        let first = create();
        assert!(claim_approval(account, "wrong-window", &first).is_err());
        assert!(claim_approval(account, "login", "wrong-attempt").is_err());
        let approval = claim_approval(account, "login", &first).unwrap();
        assert!(approval.names_endpoint(
            "chat.example.test",
            "xmpp.example.test",
            5223,
            Route::DirectTls
        ));
        assert!(!approval.names_endpoint(
            "chat.example.test",
            "xmpp.example.test",
            5222,
            Route::Starttls
        ));
        assert!(claim_approval(account, "login", &first).is_err());
        withdraw(account, &first);
        assert!(finish_approval(account, &approval, || panic!(
            "cancelled approval reached save"
        ))
        .is_err());
        let superseded = create();
        let old = claim_approval(account, "login", &superseded).unwrap();
        let replacement = create();
        assert!(
            finish_approval(account, &old, || panic!("superseded approval reached save")).is_err()
        );
        let active = claim_approval(account, "login", &replacement).unwrap();
        assert!(finish_approval(account, &active, || Ok(())).is_ok());
        assert!(finish_approval(account, &active, || panic!(
            "consumed approval reached save"
        ))
        .is_err());
        let cancelled = create();
        withdraw(account, &cancelled);
        assert!(claim_approval(account, "login", &cancelled).is_err());
        let expired = create();
        STATE
            .lock()
            .unwrap()
            .approvals
            .get_mut(&account_key(account))
            .unwrap()
            .created -= APPROVAL_TTL + std::time::Duration::from_secs(1);
        assert!(claim_approval(account, "login", &expired).is_err());
        assert!(!STATE
            .lock()
            .unwrap()
            .approvals
            .contains_key(&account_key(account)));
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("fluux-trusted-{name}-{}.json", std::process::id()))
    }

    // The approved challenge: single use, bound to the window, the fingerprint and the endpoint.
    #[test]
    fn approval_is_single_use_and_bound_to_window_endpoint_and_fingerprint() {
        let _lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_tests(scratch("approval"));
        let fingerprint = "ab".repeat(32);
        let issued = record_refusal("Me@Chat.Example.Test/phone", refusal("main", &fingerprint));

        let wrong = "cd".repeat(32);
        assert!(approve("me@chat.example.test", "main", &issued.challenge, &wrong).is_err());
        assert!(approve(
            "me@chat.example.test",
            "other",
            &issued.challenge,
            &fingerprint
        )
        .is_err());
        assert!(approve("me@chat.example.test", "main", "forged", &fingerprint).is_err());
        assert!(approve("me@chat.example.test", "main", &issued.challenge, "abc").is_err());

        // Case, colons and spaces in the pasted fingerprint do not matter.
        let pasted = fingerprint
            .to_uppercase()
            .as_bytes()
            .chunks(2)
            .map(|pair| std::str::from_utf8(pair).unwrap())
            .collect::<Vec<_>>()
            .join(":");
        approve("me@chat.example.test", "main", &issued.challenge, &pasted).unwrap();
        // The same challenge cannot approve a second time.
        assert!(approve(
            "me@chat.example.test",
            "main",
            &issued.challenge,
            &fingerprint
        )
        .is_err());

        let used = claim_approval("me@chat.example.test", "main", &issued.challenge).unwrap();
        assert_eq!(used.fingerprint, fingerprint);
        assert!(!used.names_endpoint(
            "another.example.test",
            "xmpp.example.test",
            5223,
            Route::DirectTls
        ));
        assert!(!used.names_endpoint(
            "chat.example.test",
            "another.example.test",
            5223,
            Route::DirectTls
        ));
        assert!(!used.names_endpoint(
            "chat.example.test",
            "xmpp.example.test",
            5222,
            Route::DirectTls
        ));
        assert!(used.names_endpoint(
            "chat.example.test",
            "xmpp.example.test",
            5223,
            Route::DirectTls
        ));
    }

    // A refusal from the approved endpoint itself is a new attempt and withdraws the approval.
    #[test]
    fn a_refusal_from_the_approved_endpoint_withdraws_the_approval() {
        let _lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_tests(scratch("same-endpoint"));
        let fingerprint = "56".repeat(32);
        let account = "me@chat.example.test";
        let review = record_refusal(account, refusal("main", &fingerprint));
        approve(account, "main", &review.challenge, &fingerprint).unwrap();
        record_refusal(account, refusal("main", &fingerprint));
        assert!(claim_approval(account, "main", &review.challenge).is_err());
    }

    // A new refusal, a withdrawal and Cancel all take the approval away.
    #[test]
    fn a_new_attempt_or_cancel_withdraws_the_approval() {
        let _lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_tests(scratch("withdraw"));
        let fingerprint = "12".repeat(32);
        let first = record_refusal("me@chat.example.test", refusal("main", &fingerprint));
        approve(
            "me@chat.example.test",
            "main",
            &first.challenge,
            &fingerprint,
        )
        .unwrap();
        let second = record_refusal("me@chat.example.test", refusal("main", &fingerprint));
        assert_ne!(first.challenge, second.challenge);
        assert!(claim_approval("me@chat.example.test", "main", &first.challenge).is_err());

        withdraw("me@chat.example.test", &second.challenge);
        assert!(approve(
            "me@chat.example.test",
            "main",
            &second.challenge,
            &fingerprint
        )
        .is_err());
    }

    // FLM-1853: unknown versions, malformed digests and a version downgrade are storage errors.
    #[test]
    fn invalid_pin_storage_never_reads_as_an_unpinned_account() {
        use super::super::pinned_fixtures::{SELF_LEAF, SELF_SPKI};
        let dir = TestStoreDir::new();
        let path = dir.store();
        let tagged = format!("spki-sha256:{SELF_SPKI}");
        for (version, digest) in [
            (3, SELF_LEAF),
            (1, &tagged),
            (2, SELF_LEAF),
            (2, "spki-sha256:invalid"),
        ] {
            let records = serde_json::json!({"version":version, "entries":{"me@chat.fixture.test":{
                "domain":"chat.fixture.test", "fingerprint":digest, "host":"127.0.0.1", "port":5223,
                "route":"direct-tls", "savedAt":1
            }}});
            std::fs::write(&path, serde_json::to_vec(&records).unwrap()).unwrap();
            assert!(
                Records::open(path.clone()).is_err(),
                "accepted version {version} with {digest}"
            );
        }
    }

    #[test]
    fn duplicate_account_records_refuse_the_store() {
        use super::super::pinned_fixtures::{SECOND_LEAF, SELF_LEAF};
        let dir = TestStoreDir::new();
        let path = dir.store();
        let account = "me@chat.fixture.test";
        let entry = |digest| {
            serde_json::json!({"domain":"chat.fixture.test", "fingerprint":digest,
            "host":"127.0.0.1", "port":5223, "route":"direct-tls", "savedAt":1})
        };
        let file = format!(
            r#"{{"version":1,"entries":{{"{account}":{},"{account}":{}}}}}"#,
            entry(SELF_LEAF),
            entry(SECOND_LEAF)
        );
        std::fs::write(&path, file).unwrap();
        assert!(Records::open(path)
            .err()
            .unwrap()
            .contains("duplicate account trust record"));
    }

    // FLM-1853: the record checked by the handshake must still be the record on disk when saved.
    #[test]
    fn a_stale_migration_cannot_overwrite_forget_or_a_new_approval() {
        use super::super::pinned_fixtures::{SECOND_SPKI, SELF_LEAF, SELF_SPKI};
        let _lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = TestStoreDir::new();
        reset_for_tests(dir.store());
        let account = "me@chat.fixture.test";
        let legacy = TrustedCertificate {
            domain: "chat.fixture.test".into(),
            fingerprint: Pin::Leaf(SELF_LEAF.into()),
            host: "127.0.0.1".into(),
            port: 5223,
            route: Route::DirectTls,
            saved_at: 1,
        };
        save(account, &legacy).unwrap();
        let pending = legacy.clone().with_pin(Pin::Spki(SELF_SPKI.into()));
        forget(account).unwrap();
        assert!(replace(account, Some(&legacy), pending.clone()).is_err());
        assert!(get(account).unwrap().is_none());
        let newer = legacy.clone().with_pin(Pin::Spki(SECOND_SPKI.into()));
        replace(account, None, newer.clone()).unwrap();
        assert!(replace(account, Some(&legacy), pending).is_err());
        open(dir.store());
        assert_eq!(get(account).unwrap(), Some(newer));
    }

    // Each account keeps at most one record, keyed by its bare address.
    #[test]
    fn an_account_keeps_one_record_and_forgetting_removes_it() {
        let _lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let path = scratch("record");
        let _ = std::fs::remove_file(&path);
        reset_for_tests(path.clone());
        let record = |fingerprint: &str| TrustedCertificate {
            domain: "chat.example.test".into(),
            fingerprint: Pin::Spki(fingerprint.repeat(32)),
            host: "xmpp.example.test".into(),
            port: 5223,
            route: Route::DirectTls,
            saved_at: 1,
        };
        assert_eq!(get("me@chat.example.test").unwrap(), None);
        save("Me@Chat.Example.Test/laptop", &record("aa")).unwrap();
        save("me@chat.example.test", &record("bb")).unwrap();
        assert_eq!(
            get("me@chat.example.test").unwrap().unwrap().fingerprint,
            Pin::Spki("bb".repeat(32))
        );
        assert_eq!(get("other@chat.example.test").unwrap(), None);
        // The record survives a restart.
        open(path.clone());
        assert_eq!(
            get("me@chat.example.test").unwrap().unwrap().fingerprint,
            Pin::Spki("bb".repeat(32))
        );
        forget("me@chat.example.test").unwrap();
        assert_eq!(get("me@chat.example.test").unwrap(), None);
        let _ = std::fs::remove_file(path);
    }
}
