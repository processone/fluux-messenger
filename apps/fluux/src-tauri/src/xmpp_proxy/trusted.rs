//! Native record of the one certificate each account trusts, and the single-use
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
#[serde(rename_all = "camelCase")]
pub(crate) struct TrustedCertificate {
    pub domain: String,
    pub fingerprint: String,
    pub host: String,
    pub port: u16,
    pub route: Route,
    pub saved_at: u64,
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
    if encoded.parse::<std::net::IpAddr>().is_ok() {
        return Ok(encoded);
    }
    let host = encoded.strip_suffix('.').unwrap_or(&encoded);
    if host.is_empty() || host.split('.').any(|label| label.is_empty())
        || host.bytes().any(|byte| !byte.is_ascii_alphanumeric() && !matches!(byte, b'-' | b'.' | b'_'))
    {
        return Err("Invalid XMPP certificate domain".into());
    }
    Ok(host.to_owned())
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
struct RecordFile {
    version: u32,
    entries: BTreeMap<String, TrustedCertificate>,
}

impl Records {
    fn open(path: std::path::PathBuf) -> Result<Self, String> {
        let entries = match std::fs::read(&path) {
            Ok(bytes) => {
                let file: RecordFile = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("Trusted certificate records are unreadable: {e}"))?;
                if file.version != 1 {
                    return Err("Trusted certificate records have an unsupported version".into());
                }
                file.entries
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
        edit: impl FnOnce(&mut BTreeMap<String, TrustedCertificate>),
    ) -> Result<(), String> {
        use std::io::Write;
        let mut entries = self.entries.lock().unwrap();
        let mut next = entries.clone();
        edit(&mut next);
        let bytes = serde_json::to_vec(&RecordFile {
            version: 1,
            entries: next.clone(),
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

/// Replaces the account's record; an account never keeps more than one.
pub(crate) fn save(account: &str, certificate: &TrustedCertificate) -> Result<(), String> {
    let key = account_key(account);
    let certificate = certificate.clone();
    store()?.change(move |entries| {
        entries.insert(key, certificate);
    })
}

pub(crate) fn forget(account: &str) -> Result<(), String> {
    withdraw_all(account);
    let key = account_key(account);
    store()?.change(move |entries| {
        entries.remove(&key);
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
    pub saved_fingerprint: Option<String>,
    pub not_before: i64,
    pub not_after: i64,
    /// A changed certificate with a wrong name or expired dates is shown but never approved.
    pub reviewable: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct Approval {
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    challenge: String,
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    claimed: bool,
    window: String,
    domain: String,
    host: String,
    port: u16,
    route: Route,
    pub fingerprint: String,
    created: Instant,
}

#[derive(Default)]
struct State {
    refusals: HashMap<String, Refusal>,
    approvals: HashMap<String, Approval>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));

/// The newest refusal for an account replaces any earlier one. It withdraws the approval
/// unless it comes from another endpoint of the same sign-in: a domain whose SRV lists
/// direct TLS and STARTTLS refuses at the first endpoint before the approved one is tried.
pub(crate) fn record_refusal(account: &str, mut refusal: Refusal) -> Refusal {
    refusal.challenge = uuid::Uuid::new_v4().to_string();
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let other_endpoint = false;
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let other_endpoint = state.approvals.get(&key).is_some_and(|approval| {
        approval.created.elapsed() <= APPROVAL_TTL
            && approval.window == refusal.window
            && same_domain(&approval.domain, &refusal.domain)
            && !(approval.host.eq_ignore_ascii_case(&refusal.host)
                && approval.port == refusal.port
                && approval.route == refusal.route)
    });
    if !other_endpoint {
        state.approvals.remove(&key);
    }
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
    #[cfg(any(target_os = "ios", target_os = "android", test))]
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
        return Err("The fingerprint does not match the certificate".to_owned());
    }
    // Single use: the challenge cannot approve twice.
    state.refusals.remove(&key);
    state.approvals.insert(
        key,
        Approval {
            #[cfg(any(target_os = "ios", target_os = "android", test))]
            challenge: refusal.challenge,
            #[cfg(any(target_os = "ios", target_os = "android", test))]
            claimed: false,
            window: refusal.window,
            domain: refusal.domain,
            host: refusal.host,
            port: refusal.port,
            route: refusal.route,
            fingerprint: refusal.fingerprint,
            created: Instant::now(),
        },
    );
    Ok(())
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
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
        .filter(|approval| !approval.claimed && approval.challenge == challenge && approval.window == window)
        .ok_or("Certificate approval is no longer current; review it again")?;
    if !approval.current() {
        state.approvals.remove(&key);
        return Err("Certificate approval expired; review it again".into());
    }
    let approval = state.approvals.get_mut(&key).unwrap();
    approval.claimed = true;
    Ok(approval.clone())
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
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

/// Takes the account's approval when this handshake is the one it was given for. An
/// approval that names another window, endpoint or domain stays untouched.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(crate) fn consume_approval(
    account: &str,
    window: &str,
    domain: &str,
    host: &str,
    port: u16,
    route: Route,
) -> Option<Approval> {
    let mut state = STATE.lock().unwrap();
    let key = account_key(account);
    let approval = state.approvals.get(&key)?;
    if !approval.current() {
        state.approvals.remove(&key);
        return None;
    }
    let matches = approval.window == window && approval.names_endpoint(domain, host, port, route);
    if matches {
        state.approvals.remove(&key)
    } else {
        None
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
            saved_fingerprint: None,
            not_before: 0,
            not_after: i64::MAX,
            reviewable: true,
        }
    }

    // FLM-1215 phone scope: only the retry bearing this approval may claim it,
    // and cancellation, expiration or a prior claim never returns another approval.
    #[test]
    fn phone_approval_cannot_outlive_its_explicit_retry() {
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
        assert!(finish_approval(account, &approval, || panic!("cancelled approval reached save")).is_err());
        let superseded = create();
        let old = claim_approval(account, "login", &superseded).unwrap();
        let replacement = create();
        assert!(finish_approval(account, &old, || panic!("superseded approval reached save")).is_err());
        let active = claim_approval(account, "login", &replacement).unwrap();
        assert!(finish_approval(account, &active, || Ok(())).is_ok());
        assert!(finish_approval(account, &active, || panic!("consumed approval reached save")).is_err());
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

        // Another window, endpoint, port or route cannot use it; the right handshake can, once.
        let take = |window, host, port, route| {
            consume_approval(
                "me@chat.example.test",
                window,
                "chat.example.test",
                host,
                port,
                route,
            )
        };
        assert!(take("other", "xmpp.example.test", 5223, Route::DirectTls).is_none());
        assert!(take("main", "evil.example.test", 5223, Route::DirectTls).is_none());
        assert!(take("main", "xmpp.example.test", 5222, Route::DirectTls).is_none());
        assert!(take("main", "xmpp.example.test", 5223, Route::Starttls).is_none());
        let used = take("main", "xmpp.example.test", 5223, Route::DirectTls).unwrap();
        assert_eq!(used.fingerprint, fingerprint);
        assert!(take("main", "xmpp.example.test", 5223, Route::DirectTls).is_none());
    }

    // A domain whose SRV lists direct TLS and STARTTLS refuses at the first endpoint before the
    // approved one is tried: that refusal must not take the approval away.
    #[test]
    fn a_refusal_from_another_endpoint_of_the_retry_keeps_the_approval() {
        let _lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_tests(scratch("two-endpoints"));
        let fingerprint = "34".repeat(32);
        let account = "me@chat.example.test";
        let mut starttls = refusal("main", &fingerprint);
        starttls.port = 5222;
        starttls.route = Route::Starttls;
        let review = record_refusal(account, starttls);
        approve(account, "main", &review.challenge, &fingerprint).unwrap();
        // The retry meets the direct TLS endpoint first, and is refused there.
        record_refusal(account, refusal("main", &fingerprint));
        let take = |host, port, route| {
            consume_approval(account, "main", "chat.example.test", host, port, route)
        };
        assert!(take("xmpp.example.test", 5223, Route::DirectTls).is_none());
        assert!(take("xmpp.example.test", 5222, Route::Starttls).is_some());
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
        assert!(consume_approval(
            account,
            "main",
            "chat.example.test",
            "xmpp.example.test",
            5223,
            Route::DirectTls
        )
        .is_none());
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
        assert!(consume_approval(
            "me@chat.example.test",
            "main",
            "chat.example.test",
            "xmpp.example.test",
            5223,
            Route::DirectTls
        )
        .is_none());

        withdraw("me@chat.example.test", &second.challenge);
        assert!(approve(
            "me@chat.example.test",
            "main",
            &second.challenge,
            &fingerprint
        )
        .is_err());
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
            fingerprint: fingerprint.into(),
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
            "bb"
        );
        assert_eq!(get("other@chat.example.test").unwrap(), None);
        // The record survives a restart.
        open(path.clone());
        assert_eq!(
            get("me@chat.example.test").unwrap().unwrap().fingerprint,
            "bb"
        );
        forget("me@chat.example.test").unwrap();
        assert_eq!(get("me@chat.example.test").unwrap(), None);
        let _ = std::fs::remove_file(path);
    }
}
