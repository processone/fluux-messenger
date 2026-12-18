//! A bounded, read-only XMPP/MAM fetch and authenticated OX preview for the iOS NSE.
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use pgp::cert::amalgamation::key::PrimaryKey;
use pgp::{
    crypto::SessionKey,
    packet::{PKESK, SKESK},
    parse::{stream::*, Parse},
    policy::StandardPolicy,
    types::SymmetricAlgorithm,
    Cert, KeyHandle,
};
use sequoia_openpgp as pgp;
use serde::{Deserialize, Serialize};
use tls_trust_policy::certificate_pin::Pin;
use std::{
    collections::HashMap,
    io::Read,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
mod diagnostic;
use diagnostic::{LookupDiagnostic, Reason};
mod event;
pub mod identity;
mod xml;
mod xmpp;
pub use event::{ArchiveEvent, EventKind};
pub use xmpp::{
    is_untrusted, supports_minimum, FastToken, PolicyRefused, PolicyRetired, PolicyUnsupported,
    Refused,
};
const LIMIT: usize = 64 * 1024;
#[derive(Clone, Deserialize, Serialize)]
pub struct Endpoint {
    pub address: String,
    pub tls_name: String,
    pub direct_tls: bool,
}
#[derive(Clone, Deserialize, Serialize)]
pub struct Verifier {
    pub fingerprint: String,
    #[serde(rename = "publicArmored")]
    pub public_armored: String,
}
/// Runs `write` only while the caller's authority for this attempt (the app's policy generation,
/// or the extension's published snapshot) is still current, and keeps that authority from being
/// retired until `write` returns. Returns whether `write` ran. A credential write, never the
/// wait for the server's reply, is what it covers.
pub type Gate = Arc<dyn Fn(&mut dyn FnMut()) -> bool + Send + Sync>;
mod preview_pin {
    use super::Pin;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<Option<Pin>, D::Error> {
        Option::<String>::deserialize(input)?
            .map(|wire| Pin::parse_preview(&wire)
                .ok_or_else(|| serde::de::Error::custom("Invalid preview server pin")))
            .transpose()
    }

    pub fn serialize<S: Serializer>(pin: &Option<Pin>, output: S) -> Result<S::Ok, S::Error> {
        pin.as_ref().map(Pin::preview_value).serialize(output)
    }
}

#[derive(Deserialize, Serialize)]
pub struct Request {
    pub account: String,
    pub domain: String,
    #[serde(default)]
    pub password: String,
    /// XEP-0388 user agent of the extension, distinct from the app's so their FAST tokens never collide.
    #[serde(default)]
    pub user_agent_id: String,
    #[serde(default)]
    pub fast_token: String,
    pub endpoints: Vec<Endpoint>,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub secret_b64: String,
    #[serde(default)]
    pub peers: HashMap<String, Vec<Verifier>>,
    #[serde(default)]
    pub opt_in: bool,
    /// Account's minimum connection level (0 = none). Every TLS socket must meet it
    /// before a credential is sent; a value the policy does not know refuses the session.
    #[serde(default)]
    pub minimum: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hybrid_policy: Option<u8>,
    /// Keep the snapshot field so an older helper refuses a tagged pin instead of using roots.
    #[serde(default, with = "preview_pin")]
    pub trusted_fingerprint: Option<Pin>,
    /// Checked after each socket's TLS check and before anything secured is sent.
    #[serde(skip)]
    pub gate: Option<Gate>,
    #[serde(default = "budget")]
    pub deadline_ms: u64,
    #[serde(default)]
    pub window_start: String,
    #[serde(default)]
    pub window_end: String,
    #[serde(default)]
    pub known_ids: Vec<String>,
    #[cfg(feature = "synthetic-lab")]
    pub root_b64: String,
}
impl Request {
    /// The spelling sent to the server, which normalizes case. `account` keeps the app's
    /// spelling, which owns the local key, token and snapshot; incoming addresses are compared
    /// with [`xml::same_bare_jid`].
    pub(crate) fn wire_account(&self) -> String {
        self.account.to_lowercase()
    }
}
fn budget() -> u64 {
    7000
}
#[derive(Serialize)]
pub struct Outcome {
    pub events: Vec<ArchiveEvent>,
    pub complete: bool,
    #[serde(rename = "archiveUnavailable")]
    pub archive_unavailable: bool,
    pub elapsed_ms: f64,
    #[serde(skip)]
    pub lookup: LookupDiagnostic,
    #[serde(rename = "fastToken", skip_serializing_if = "Option::is_none")]
    pub fast_token: Option<FastToken>,
    /// The server refused the FAST token in the request, so the caller must stop using it.
    #[serde(rename = "tokenRefused", skip_serializing_if = "std::ops::Not::not")]
    pub token_refused: bool,
}
/// A refusal after signing in with a stored token means the server no longer accepts it.
fn token_refused<T>(r: &Request, result: &Result<T>) -> bool {
    !r.fast_token.is_empty() && result.as_ref().is_err_and(|e| e.is::<xmpp::Refused>())
}
struct Helper {
    secret: Cert,
    senders: Vec<Cert>,
}
impl VerificationHelper for Helper {
    fn get_certs(&mut self, _: &[KeyHandle]) -> pgp::Result<Vec<Cert>> {
        Ok(self.senders.clone())
    }
    fn check(&mut self, structure: MessageStructure) -> pgp::Result<()> {
        let mut valid = false;
        for layer in structure.iter() {
            if let MessageLayer::SignatureGroup { results } = layer {
                for result in results {
                    result
                        .as_ref()
                        .map_err(|_| anyhow::anyhow!("signature invalid or unknown"))?;
                    valid = true;
                }
            }
        }
        ensure!(valid, "unsigned");
        Ok(())
    }
}
impl DecryptionHelper for Helper {
    fn decrypt(
        &mut self,
        pkesks: &[PKESK],
        _: &[SKESK],
        algo: Option<SymmetricAlgorithm>,
        decrypt: &mut dyn FnMut(Option<SymmetricAlgorithm>, &SessionKey) -> bool,
    ) -> pgp::Result<Option<Cert>> {
        for ka in self
            .secret
            .keys()
            .with_policy(&StandardPolicy::new(), None)
            .alive()
            .revoked(false)
            .for_transport_encryption()
            .secret()
        {
            ensure!(!ka.primary(), "primary secret forbidden");
            let mut pair = ka.key().clone().into_keypair()?;
            for pkesk in pkesks {
                if pkesk
                    .decrypt(&mut pair, algo)
                    .map(|(a, k)| decrypt(a, &k))
                    .unwrap_or(false)
                {
                    return Ok(Some(self.secret.clone()));
                }
            }
        }
        bail!("no decrypting subkey")
    }
}
struct Prepared {
    secret: Cert,
    senders: Vec<Cert>,
}
impl Prepared {
    fn new(r: &Request) -> Result<Self> {
        ensure!(r.secret_b64.len() <= 32 * 1024, "subkey size");
        let secret = Cert::from_bytes(&B64.decode(&r.secret_b64)?)?;
        let entries = r.peers.get(&r.sender).context("unknown sender")?;
        ensure!(!entries.is_empty() && entries.len() <= 4, "verifier count");
        let policy = StandardPolicy::new();
        let mut senders = Vec::new();
        for entry in entries {
            ensure!(entry.public_armored.len() <= 32 * 1024, "certificate size");
            let sender = Cert::from_bytes(entry.public_armored.as_bytes())?;
            ensure!(!sender.is_tsk(), "sender must be public");
            let valid = sender.with_policy(&policy, None)?;
            valid.alive()?;
            ensure!(
                matches!(
                    valid.revocation_status(),
                    pgp::types::RevocationStatus::NotAsFarAsWeKnow
                ),
                "revoked sender"
            );
            ensure!(
                sender.fingerprint().to_hex() == entry.fingerprint,
                "fingerprint mismatch"
            );
            ensure!(
                sender
                    .with_policy(&StandardPolicy::new(), None)?
                    .userids()
                    .any(|u| u.userid().value() == format!("xmpp:{}", r.sender).as_bytes()),
                "sender UID"
            );
            senders.push(sender);
        }
        for ka in secret.keys().secret() {
            ensure!(!ka.primary(), "primary secret forbidden");
            ensure!(
                secret
                    .keys()
                    .with_policy(&StandardPolicy::new(), None)
                    .for_transport_encryption()
                    .any(|k| k.key().fingerprint() == ka.key().fingerprint()
                        && k.key_flags().is_some_and(|flags| !flags.for_signing()
                            && !flags.for_certification()
                            && !flags.for_authentication())),
                "non-encryption secret forbidden"
            );
        }
        Ok(Self { secret, senders })
    }
    fn decrypt(&self, ciphertext: &[u8], account: &str) -> Result<EventKind> {
        ensure!(ciphertext.len() <= LIMIT, "ciphertext size");
        let p = StandardPolicy::new();
        let mut dec = DecryptorBuilder::from_bytes(ciphertext)?
            .buffer_size(LIMIT)
            .with_policy(
                &p,
                None,
                Helper {
                    secret: self.secret.clone(),
                    senders: self.senders.clone(),
                },
            )?;
        let mut plain = Vec::new();
        dec.by_ref()
            .take((LIMIT + 1) as u64)
            .read_to_end(&mut plain)?;
        ensure!(plain.len() <= LIMIT, "plaintext size");
        // Drain through the authenticated EOF before returning any preview.
        let mut extra = [0u8; 1];
        ensure!(dec.read(&mut extra)? == 0, "plaintext overflow");
        xml::ox_event(&plain, account)
    }
}
pub fn decrypt_ox(ciphertext: &[u8], r: &Request) -> Result<EventKind> {
    Prepared::new(r)?.decrypt(ciphertext, &r.account)
}
#[cfg(test)]
fn ox_body(xml: &[u8], account: &str) -> Result<String> {
    xml::ox_body(xml, account)
}
pub fn run(r: &Request, cancelled: Arc<AtomicBool>) -> Outcome {
    let start = Instant::now();
    let end = start + Duration::from_millis(r.deadline_ms.min(7000));
    let mut issued = None;
    let result = (|| {
        ensure!(
            r.opt_in && xml::bare_jid(&r.account) && xml::bare_jid(&r.sender),
            Reason::InvalidRequest
        );
        ensure!(r.peers.contains_key(&r.sender), Reason::InvalidRequest);
        ensure!(!cancelled.load(Ordering::Relaxed), Reason::Cancelled);
        let prepared = Reason::InvalidRequest.tag(Prepared::new(r))?;
        let batch = xmpp::fetch(r, end, cancelled.clone(), &mut issued)?;
        let mut events = Vec::new();
        for entry in batch.entries {
            ensure!(
                Instant::now() < end && !cancelled.load(Ordering::Relaxed),
                Reason::BudgetExpired
            );
            let kind = if r.known_ids.contains(&entry.uid) {
                EventKind::AlreadyHandled
            } else {
                match entry.cipher.as_ref() {
                    Some(cipher) => prepared
                        .decrypt(cipher, &r.account)
                        .unwrap_or(EventKind::Unknown),
                    None => entry
                        .plaintext
                        .clone()
                        .map_or(EventKind::Unknown, |body| EventKind::Plaintext { body }),
                }
            };
            events.push(ArchiveEvent {
                uid: entry.uid,
                id: entry.id,
                origin_id: entry.origin_id,
                event: event::outer_correction(kind, entry.replace),
            });
        }
        ensure!(
            Instant::now() < end && !cancelled.load(Ordering::Relaxed),
            Reason::BudgetExpired
        );
        Ok::<_, anyhow::Error>((events, batch.complete))
    })();
    let reason = match &result {
        Ok((_, true)) => Reason::Finished,
        // The fetcher returns an empty incomplete batch when it reaches the page cap.
        Ok((_, false)) => Reason::PageCount,
        Err(error) => Reason::failure(error, cancelled.load(Ordering::Relaxed)),
    };
    let refused = token_refused(r, &result);
    let elapsed = start.elapsed();
    Outcome {
        events: result.as_ref().map(|v| v.0.clone()).unwrap_or_default(),
        archive_unavailable: result
            .as_ref()
            .is_err_and(|e| e.is::<xmpp::ArchiveUnavailable>()),
        complete: result.map(|v| v.1).unwrap_or(false),
        elapsed_ms: elapsed.as_secs_f64() * 1000.,
        lookup: LookupDiagnostic::new(reason, elapsed),
        fast_token: issued,
        token_refused: refused,
    }
}
/// Obtains the extension's FAST token with the password, for the app to store when previews are
/// enabled. Only the account, domain, password, user agent, endpoints, minimum and gate of `r` are used.
pub fn provision(r: &Request) -> Result<FastToken> {
    ensure!(xml::bare_jid(&r.account), "invalid account");
    let end = Instant::now() + Duration::from_millis(r.deadline_ms.min(7000));
    xmpp::provision(r, end, Arc::new(AtomicBool::new(false)))
}
/// Has the server drop the extension's FAST token in `r.fast_token`, when the app stops using it.
/// A [`Refused`] error means the server no longer accepts that token.
pub fn invalidate(r: &Request) -> Result<()> {
    ensure!(xml::bare_jid(&r.account), "invalid account");
    let end = Instant::now() + Duration::from_millis(r.deadline_ms.min(7000));
    xmpp::invalidate(r, end, Arc::new(AtomicBool::new(false)))
}
/// Allocates an independently cancellable invocation.
#[no_mangle]
pub extern "C" fn fluux_nse_new() -> *mut Arc<AtomicBool> {
    Box::into_raw(Box::new(Arc::new(AtomicBool::new(false))))
}
/// # Safety
/// `handle` is a live handle returned by `fluux_nse_new`.
#[no_mangle]
pub unsafe extern "C" fn fluux_nse_cancel(handle: *mut Arc<AtomicBool>) {
    if let Some(flag) = handle.as_ref() {
        flag.store(true, Ordering::Relaxed);
    }
}
/// # Safety
/// Release a live handle exactly once, after all run/cancel calls have ended.
#[no_mangle]
pub unsafe extern "C" fn fluux_nse_free(handle: *mut Arc<AtomicBool>) {
    if !handle.is_null() {
        drop(Box::from_raw(handle));
    }
}
/// Callback that runs `run(run_context)` only while the snapshot and ledger session this
/// invocation started from are current, holding off their retirement until it returns.
pub type NativeGate = extern "C" fn(
    *mut std::ffi::c_void,
    extern "C" fn(*mut std::ffi::c_void),
    *mut std::ffi::c_void,
) -> bool;
struct GateContext(*mut std::ffi::c_void);
// The caller promises the context outlives the invocation and may be read from any thread.
unsafe impl Send for GateContext {}
unsafe impl Sync for GateContext {}
extern "C" fn run_write(write: *mut std::ffi::c_void) {
    // SAFETY: `write` is the address of the `&mut dyn FnMut()` that `admit` keeps alive for this call.
    unsafe { (*(write as *mut &mut dyn FnMut()))() }
}
impl GateContext {
    fn admit(&self, gate: NativeGate, write: &mut dyn FnMut()) -> bool {
        let mut write: &mut dyn FnMut() = write;
        gate(
            self.0,
            run_write,
            &mut write as *mut &mut dyn FnMut() as *mut std::ffi::c_void,
        )
    }
}
/// # Safety
/// `handle` is live. Input, output and lookup must be non-overlapping readable/writable
/// regions of their respective lengths and remain valid until the call returns. `lookup` is
/// optional, and receives zero-terminated JSON when it has room. `context` stays valid and
/// thread-safe for `gate` until the call returns.
#[no_mangle]
pub unsafe extern "C" fn fluux_nse_preview_gated(
    handle: *mut Arc<AtomicBool>,
    input: *const u8,
    len: usize,
    output: *mut u8,
    capacity: usize,
    lookup: *mut u8,
    lookup_capacity: usize,
    gate: NativeGate,
    context: *mut std::ffi::c_void,
) -> usize {
    let context = GateContext(context);
    let lookup = if lookup.is_null() {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(lookup, lookup_capacity)
    };
    preview(handle, input, len, output, capacity, lookup, move |write| {
        context.admit(gate, write)
    })
}
unsafe fn preview(
    handle: *mut Arc<AtomicBool>,
    input: *const u8,
    len: usize,
    output: *mut u8,
    capacity: usize,
    lookup: &mut [u8],
    gate: impl Fn(&mut dyn FnMut()) -> bool + Send + Sync + 'static,
) -> usize {
    if let Some(first) = lookup.first_mut() {
        *first = 0;
    }
    if handle.is_null() || input.is_null() || output.is_null() || len > 1024 * 1024 {
        return 0;
    }
    let Ok(mut request) = serde_json::from_slice::<Request>(std::slice::from_raw_parts(input, len))
    else {
        return 0;
    };
    request.gate = Some(Arc::new(gate));
    let outcome = run(&request, (*handle).clone());
    let Ok(bytes) = serde_json::to_vec(&outcome) else {
        return 0;
    };
    if bytes.len() > capacity {
        return 0;
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), output, bytes.len());
    // Telemetry must not consume any of the original preview and token result capacity.
    if let Ok(diagnostic) = serde_json::to_vec(&outcome.lookup) {
        if diagnostic.len() < lookup.len() {
            lookup[..diagnostic.len()].copy_from_slice(&diagnostic);
            lookup[diagnostic.len()] = 0;
        }
    }
    bytes.len()
}
#[cfg(test)]
mod envelope_tests {
    use super::*;
    #[test]
    fn nested_recipient_cannot_authorize_a_preview() {
        let xml = b"<signcrypt xmlns='urn:xmpp:openpgp:0'><payload xmlns='jabber:client'><to xmlns='urn:xmpp:openpgp:0' jid='bob@nse.invalid'/><time xmlns='urn:xmpp:openpgp:0' stamp='2026-10-09T09:00:00Z'/><body>synthetic</body></payload></signcrypt>";
        assert!(ox_body(xml, "bob@nse.invalid").is_err());
    }
    #[test]
    fn nested_body_is_not_a_message_body() {
        let xml = b"<signcrypt xmlns='urn:xmpp:openpgp:0'><to jid='bob@nse.invalid'/><time stamp='2026-10-09T09:00:00Z'/><payload xmlns='jabber:client'><extra><body>synthetic</body></extra></payload></signcrypt>";
        assert!(ox_body(xml, "bob@nse.invalid").is_err());
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod token_refusal {
    use super::*;

    // FLM-8: a refused token was never reported, so the extension kept retrying it on every push.
    fn request(token: &str) -> Request {
        serde_json::from_value(serde_json::json!({
            "account": "bob@nse.invalid", "domain": "nse.invalid", "endpoints": [],
            "fast_token": token,
            "root_b64": ""
        }))
        .unwrap()
    }

    #[test]
    fn a_refused_stored_token_is_reported() {
        let refused: Result<()> = Err(xmpp::Refused.into());
        assert!(token_refused(&request("stale"), &refused));
    }

    #[test]
    fn other_failures_and_runs_without_a_token_are_not_a_refusal() {
        let refused: Result<()> = Err(xmpp::Refused.into());
        let unreachable: Result<()> = Err(anyhow::anyhow!("connection reset"));
        assert!(!token_refused(&request(""), &refused));
        assert!(!token_refused(&request("stored"), &unreachable));
        assert!(!token_refused(&request("stored"), &Ok(())));
    }

    #[test]
    fn the_outcome_names_a_refusal_only_when_there_is_one() {
        let outcome = |token_refused| {
            serde_json::to_value(Outcome {
                events: vec![],
                complete: false,
                archive_unavailable: false,
                elapsed_ms: 0.,
                lookup: LookupDiagnostic::new(Reason::CredentialsRefused, Duration::ZERO),
                fast_token: None,
                token_refused,
            })
            .unwrap()
        };
        assert_eq!(outcome(true)["tokenRefused"], true);
        assert!(outcome(false).get("tokenRefused").is_none());
    }
}

#[cfg(test)]
mod native_gate {
    use super::*;

    extern "C" fn admits(
        _: *mut std::ffi::c_void,
        run: extern "C" fn(*mut std::ffi::c_void),
        write: *mut std::ffi::c_void,
    ) -> bool {
        run(write);
        true
    }
    extern "C" fn retired(
        _: *mut std::ffi::c_void,
        _: extern "C" fn(*mut std::ffi::c_void),
        _: *mut std::ffi::c_void,
    ) -> bool {
        false
    }

    // The Swift side runs the Rust write inside its own lock through this C callback pair.
    #[test]
    fn the_native_gate_runs_the_write_only_when_it_admits_it() {
        let context = GateContext(std::ptr::null_mut());
        let mut sent = 0;
        assert!(context.admit(admits, &mut || sent += 1));
        assert_eq!(sent, 1);
        assert!(!context.admit(retired, &mut || sent += 1));
        assert_eq!(sent, 1);
    }
}
