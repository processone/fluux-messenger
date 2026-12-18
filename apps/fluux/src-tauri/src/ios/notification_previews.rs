//! Prepares a decryption-only capability; the push plugin owns its shared-keychain write.
#[cfg(target_os = "ios")]
use crate::openpgp::OpenpgpState;
use crate::xmpp_proxy::dns::{parse_server_input, resolve_xmpp_server, ParsedServer, XmppEndpoint};
#[cfg(any(target_os = "ios", test))]
use crate::xmpp_proxy::dns::{to_ascii_host, ConnectionMode};
#[cfg(any(target_os = "ios", test))]
use crate::xmpp_proxy::minimum;
#[cfg(target_os = "ios")]
use serde::Serialize;
#[cfg(target_os = "ios")]
use std::sync::Arc;
#[cfg(any(target_os = "ios", test))]
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock, RwLock},
};
#[cfg(target_os = "ios")]
use tauri::{Emitter, State};

/// The app process's record of each account's connection policy. Material preparation,
/// provisioning and invalidation read their floor from here and retire against its
/// generation. The extension process cannot see this memory: it is retired through the
/// shared snapshot, which the app revokes before moving the generation.
#[cfg(any(target_os = "ios", test))]
#[derive(Clone, Copy, PartialEq, Debug)]
struct Policy {
    level: u8,
    generation: u64,
}
#[cfg(any(target_os = "ios", test))]
fn policies() -> &'static Mutex<(u64, HashMap<String, Policy>)> {
    static POLICIES: OnceLock<Mutex<(u64, HashMap<String, Policy>)>> = OnceLock::new();
    POLICIES.get_or_init(|| Mutex::new((0, HashMap::new())))
}
/// Credential writes hold this for reading; retiring or changing a policy takes it for writing,
/// so no write that was admitted under the old policy can still be starting once the change has
/// returned, and none starts after it.
#[cfg(any(target_os = "ios", test))]
fn admission() -> &'static RwLock<()> {
    static ADMISSION: OnceLock<RwLock<()>> = OnceLock::new();
    ADMISSION.get_or_init(|| RwLock::new(()))
}
/// Runs `write` only while `policy` is still the account's, atomically with retirement.
#[cfg(any(target_os = "ios", test))]
fn admit(account: &str, policy: Policy, write: &mut dyn FnMut()) -> bool {
    let _admitted = admission().read().unwrap_or_else(|e| e.into_inner());
    if !still_current(account, policy) {
        return false;
    }
    write();
    true
}
/// Records the account's saved floor; a changed floor starts a new generation.
#[cfg(any(target_os = "ios", test))]
fn set_policy(account: &str, level: u8) -> Result<Policy, String> {
    minimum::parse(level)?;
    let _retiring = admission().write().unwrap_or_else(|e| e.into_inner());
    let mut guard = policies()
        .lock()
        .map_err(|_| "Policy unavailable".to_string())?;
    if let Some(existing) = guard.1.get(account).filter(|p| p.level == level) {
        return Ok(*existing);
    }
    guard.0 += 1;
    let policy = Policy {
        level,
        generation: guard.0,
    };
    guard.1.insert(account.to_owned(), policy);
    Ok(policy)
}
/// Forgets the account's policy so every attempt fails closed until a floor is reported again.
#[cfg(any(target_os = "ios", test))]
fn drop_policy(account: &str) -> Result<(), String> {
    let _retiring = admission().write().unwrap_or_else(|e| e.into_inner());
    policies()
        .lock()
        .map_err(|_| "Policy unavailable".to_string())?
        .1
        .remove(account);
    Ok(())
}
#[cfg(any(target_os = "ios", test))]
fn policy_of(account: &str) -> Result<Policy, String> {
    // Without the app's report of the saved floor, no attempt may assume No minimum.
    policies()
        .lock()
        .map_err(|_| "Policy unavailable".to_string())?
        .1
        .get(account)
        .copied()
        .ok_or_else(|| "Connection policy is not loaded".to_string())
}
#[cfg(any(target_os = "ios", test))]
fn still_current(account: &str, policy: Policy) -> bool {
    policy_of(account).is_ok_and(|now| now == policy)
}

/// The policy an attempt queued under `generation` may still use. A dropped or replaced
/// generation retires that attempt, however long after the change its command arrives.
#[cfg(any(target_os = "ios", test))]
fn held(account: &str, generation: u64) -> Result<Policy, String> {
    policy_of(account)
        .ok()
        .filter(|policy| policy.generation == generation)
        .ok_or_else(|| POLICY_CHANGED.to_string())
}

/// Serializes protected publication with changes to the native policy or certificate record.
#[cfg(any(target_os = "ios", test))]
static SNAPSHOT_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(target_os = "ios")]
pub(crate) async fn change_certificate(
    app: &tauri::AppHandle,
    account: &str,
    check: impl FnOnce() -> Result<(), String>,
    edit: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _writing = SNAPSHOT_WRITE.lock().await;
    check()?;
    replace_certificate_authority(
        account,
        tauri_plugin_push::preview_owner(app),
        |owner| async move { tauri_plugin_push::revoke_preview_owner(app, &owner).await },
        edit,
    )
    .await?;
    let _ = app.emit("notification-preview-certificate-changed", account);
    Ok(())
}

#[cfg(any(target_os = "ios", test))]
async fn replace_certificate_authority<Read, Revoke>(
    account: &str,
    read: Read,
    revoke: impl FnOnce(String) -> Revoke,
    edit: impl FnOnce() -> Result<(), String>,
) -> Result<(), String>
where
    Read: std::future::Future<Output = Result<Option<String>, String>>,
    Revoke: std::future::Future<Output = Result<(), String>>,
{
    // Publication shares SNAPSHOT_WRITE, so no other account can publish while we retire this owner.
    let key = policy_key(account);
    let revoked = match read.await {
        Ok(Some(owner)) if policy_key(&owner) == key => revoke(owner).await,
        Ok(_) => Ok(()),
        Err(error) => Err(error),
    };
    // The helper must not reach credentials through an earlier generation even on a failed edit.
    drop_policy(&key)?;
    revoked?;
    edit()
}

#[cfg(any(target_os = "ios", test))]
fn policy_key(account: &str) -> String {
    crate::xmpp_proxy::trusted::mobile_account_key(
        account.split('/').next().unwrap_or(account).trim(),
    )
}

#[cfg(target_os = "ios")]
fn certificate_pin(
    account: &str,
    domain: &str,
) -> Result<Option<tls_trust_policy::certificate_pin::Pin>, String> {
    use crate::xmpp_proxy::trusted;
    trusted::get(account)?
        .map(|record| {
            if !trusted::same_domain(&record.domain, domain) {
                return Err(CERTIFICATE_UNTRUSTED.to_string());
            }
            Ok(record.fingerprint)
        })
        .transpose()
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_notification_preview_publish(
    app: tauri::AppHandle,
    mut snapshot: serde_json::Value,
    policy_generation: u64,
) -> Result<serde_json::Value, String> {
    let _writing = SNAPSHOT_WRITE.lock().await;
    let values = snapshot
        .as_object_mut()
        .ok_or("Invalid notification snapshot")?;
    let jid = values
        .get("account")
        .and_then(|v| v.as_str())
        .ok_or("Invalid account")?;
    let domain = account_domain(jid)?;
    let policy = held(&policy_key(jid), policy_generation)?;
    require_preview_minimum(policy.level)?;
    if values.get("minimum").and_then(|v| v.as_u64()) != Some(u64::from(policy.level)) {
        return Err(POLICY_CHANGED.to_string());
    }
    let pin = certificate_pin(jid, &domain)?.map(|pin| pin.preview_value());
    values.insert("domain".into(), serde_json::Value::String(domain));
    values.insert("trusted_fingerprint".into(), serde_json::json!(pin));
    tauri_plugin_push::write_preview(&app, snapshot).await
}

/// Reports the saved floor before any notification attempt for the account starts, and answers
/// with the generation that attempt must name.
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_notification_preview_policy(
    app: tauri::AppHandle,
    account_jid: String,
    minimum_level: Option<u8>,
) -> Result<Option<u64>, String> {
    let _writing = SNAPSHOT_WRITE.lock().await;
    crate::xmpp_proxy::trusted::ensure_open(&app);
    let key = policy_key(&account_jid);
    match minimum_level {
        Some(level) => set_policy(&key, level).map(|policy| Some(policy.generation)),
        // The app could not read or decode the saved floor: nothing may assume the previous one.
        None => drop_policy(&key).map(|()| None),
    }
}

#[cfg(target_os = "ios")]
#[derive(Serialize)]
pub struct Endpoint {
    address: String,
    tls_name: String,
    direct_tls: bool,
}
#[cfg(target_os = "ios")]
#[derive(Serialize)]
pub struct Material {
    minimum: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    hybrid_policy: Option<u8>,
    domain: String,
    endpoints: Vec<Endpoint>,
    secret_b64: String,
}
/// Failure codes the settings screen maps to an explanation.
#[cfg(target_os = "ios")]
const KEY_UNAVAILABLE: &str = "key-unavailable";
#[cfg(target_os = "ios")]
const SERVER_UNREACHABLE: &str = "server-unreachable";
#[cfg(target_os = "ios")]
const CREDENTIAL_REFUSED: &str = "credential-refused";
/// The account's floor changed while the attempt ran, so it was dropped locally; the server was
/// not found incompatible and a refresh follows.
#[cfg(any(target_os = "ios", test))]
const POLICY_CHANGED: &str = "policy-changed";
/// This device's crypto provider cannot offer the account's minimum level; the server was not asked.
#[cfg(target_os = "ios")]
const POLICY_UNSUPPORTED: &str = "minimum-unsupported";
/// The server's certificate was rejected against the roots the helper bundles.
#[cfg(target_os = "ios")]
const CERTIFICATE_UNTRUSTED: &str = "certificate-untrusted";
/// The server or its routing could not meet the account's minimum connection level.
#[cfg(any(target_os = "ios", test))]
const POLICY_REFUSED: &str = "minimum-level";
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_notification_preview_material(
    account_jid: String,
    server: String,
    state: State<'_, Arc<OpenpgpState>>,
) -> Result<Material, String> {
    use base64::Engine;
    let domain = account_domain(&account_jid)?;
    let policy_account = policy_key(&account_jid);
    let policy = policy_of(&policy_account)?;
    require_preview_minimum(policy.level)?;
    let secret = state
        .notification_subkeys(&account_jid)
        .map_err(|_| KEY_UNAVAILABLE.to_string())?;
    let pinned = certificate_pin(&account_jid, &domain)?.is_some();
    let endpoints = resolve_endpoints(&domain, &server, policy.level, pinned).await?;
    // A floor change during resolution makes this material stale before it exists.
    if !still_current(&policy_account, policy) {
        return Err(POLICY_CHANGED.to_string());
    }
    Ok(Material {
        minimum: policy.level,
        hybrid_policy: preview_hybrid_policy(policy.level),
        endpoints,
        domain,
        secret_b64: base64::engine::general_purpose::STANDARD.encode(secret),
    })
}

/// Obtains the notification extension's FAST token with the account password.
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_notification_preview_provision(
    account_jid: String,
    policy_generation: u64,
    server: String,
    password: String,
    user_agent_id: String,
) -> Result<fluux_nse_openpgp::FastToken, String> {
    let request = engine_request(
        (&account_jid, policy_generation),
        &server,
        (password, String::new()),
        &user_agent_id,
    )
    .await?;
    run_engine(move || fluux_nse_openpgp::provision(&request)).await
}

#[cfg(any(target_os = "ios", test))]
async fn store_current_token<F>(
    account: &str,
    generation: u64,
    write: impl FnOnce() -> F,
) -> Result<(), String>
where
    F: std::future::Future<Output = Result<(), String>>,
{
    let _writing = SNAPSHOT_WRITE.lock().await;
    let _policy = held(&policy_key(account), generation)?;
    #[cfg(target_os = "ios")]
    require_preview_minimum(_policy.level)?;
    write().await
}

/// Serializes a late provisioning result with native pin and floor changes.
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_notification_preview_store_token(
    app: tauri::AppHandle,
    account_jid: String,
    policy_generation: u64,
    fast_token: serde_json::Value,
) -> Result<(), String> {
    if fast_token.get("account").and_then(|value| value.as_str()) != Some(account_jid.as_str()) {
        return Err("Invalid notification token account".into());
    }
    store_current_token(&account_jid, policy_generation, || {
        tauri_plugin_push::store_preview_token(&app, fast_token)
    })
    .await
}

/// Has the server drop the notification extension's FAST token (XEP-0484 §6).
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_notification_preview_invalidate(
    account_jid: String,
    policy_generation: u64,
    server: String,
    user_agent_id: String,
    token: String,
) -> Result<(), String> {
    let request = engine_request(
        (&account_jid, policy_generation),
        &server,
        (String::new(), token),
        &user_agent_id,
    )
    .await?;
    run_engine(move || fluux_nse_openpgp::invalidate(&request)).await
}

#[cfg(target_os = "ios")]
fn account_domain(account_jid: &str) -> Result<String, String> {
    crate::credentials::secret_account(crate::credentials::SecretKind::FastToken, account_jid)?;
    Ok(account_jid
        .split('@')
        .nth(1)
        .ok_or("Invalid account")?
        .to_owned())
}

#[cfg(target_os = "ios")]
async fn engine_request(
    (account_jid, policy_generation): (&str, u64),
    server: &str,
    (password, fast_token): (String, String),
    user_agent_id: &str,
) -> Result<fluux_nse_openpgp::Request, String> {
    let account = policy_key(account_jid);
    let policy = held(&account, policy_generation)?;
    let domain = account_domain(account_jid)?;
    let pin = certificate_pin(account_jid, &domain)?;
    let endpoints = resolve_endpoints(&domain, server, policy.level, pin.is_some()).await?;
    let mut request: fluux_nse_openpgp::Request = serde_json::from_value(serde_json::json!({
        "account": account_jid,
        "domain": domain,
        "password": password,
        "user_agent_id": user_agent_id,
        "fast_token": fast_token,
        "endpoints": endpoints,
        "minimum": policy.level,
        "hybrid_policy": preview_hybrid_policy(policy.level),
    }))
    .map_err(|_| "Invalid notification preview request".to_string())?;
    request.trusted_fingerprint = pin;
    // Asked after each socket's TLS result and before every credential write, so a change
    // while features or a FAST verdict are pending still sends nothing.
    request.gate = Some(Arc::new(move |write| admit(&account, policy, write)));
    Ok(request)
}

#[cfg(target_os = "ios")]
fn preview_hybrid_policy(level: u8) -> Option<u8> {
    (level == 3).then_some(tls_trust_policy::rustls_offer::MOBILE_HYBRID_POLICY_VERSION)
}

/// Runs a blocking engine sign-in off the async runtime; a refusal is reported apart from a
/// server that could not be reached.
#[cfg(target_os = "ios")]
async fn run_engine<T: Send + 'static>(
    work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| SERVER_UNREACHABLE.to_string())?
        .map_err(|error| {
            if error.is::<fluux_nse_openpgp::Refused>() {
                CREDENTIAL_REFUSED.to_string()
            } else if error.is::<fluux_nse_openpgp::PolicyRetired>() {
                POLICY_CHANGED.to_string()
            } else if error.is::<fluux_nse_openpgp::PolicyRefused>() {
                POLICY_REFUSED.to_string()
            } else if error.is::<fluux_nse_openpgp::PolicyUnsupported>() {
                POLICY_UNSUPPORTED.to_string()
            } else if fluux_nse_openpgp::is_untrusted(&error) {
                CERTIFICATE_UNTRUSTED.to_string()
            } else {
                SERVER_UNREACHABLE.to_string()
            }
        })
}

#[cfg(target_os = "ios")]
fn require_preview_minimum(minimum_level: u8) -> Result<(), String> {
    let supported = if minimum_level == 3 {
        minimum::ios_level3_qualified()
    } else {
        fluux_nse_openpgp::supports_minimum(minimum_level).is_ok()
    };
    if !supported {
        return Err(POLICY_UNSUPPORTED.to_owned());
    }
    Ok(())
}

#[cfg(target_os = "ios")]
async fn resolve_endpoints(
    domain: &str,
    server: &str,
    minimum_level: u8,
    pinned: bool,
) -> Result<Vec<Endpoint>, String> {
    require_preview_minimum(minimum_level)?;
    let resolution = async {
        let input =
            if server.is_empty() || server.starts_with("ws://") || server.starts_with("wss://") {
                domain
            } else {
                server
            };
        let candidates =
            preview_candidates_with_identity(input, domain, minimum_level, pinned).await?;
        let mut endpoints = Vec::new();
        for endpoint in candidates.into_iter().take(4) {
            let host = to_ascii_host(&endpoint.host)?;
            let tls_name = crate::xmpp_proxy::trusted::mobile_domain(endpoint.tls_name())?;
            let addresses = tokio::net::lookup_host((host.as_str(), endpoint.port))
                .await
                .map_err(|_| "Endpoint resolution failed".to_string())?;
            for address in addresses.take(2) {
                endpoints.push(Endpoint {
                    address: address.to_string(),
                    tls_name: tls_name.clone(),
                    direct_tls: endpoint.mode == ConnectionMode::DirectTls,
                });
            }
        }
        if endpoints.is_empty() {
            return Err("No notification fetch endpoint".to_string());
        }
        Ok(endpoints)
    };
    tokio::time::timeout(std::time::Duration::from_secs(8), resolution)
        .await
        .map_err(|_| SERVER_UNREACHABLE.to_string())?
        .map_err(|error: String| {
            if error == POLICY_REFUSED {
                error
            } else {
                SERVER_UNREACHABLE.to_string()
            }
        })
}

#[cfg(test)]
async fn preview_candidates(
    input: &str,
    account_domain: &str,
    minimum_level: u8,
) -> Result<Vec<XmppEndpoint>, String> {
    preview_candidates_with_identity(input, account_domain, minimum_level, false).await
}

/// A numbered floor or a saved pin verifies the account's own XMPP identity: a routing override or SRV
/// target cannot supply the verification name, as in the foreground connector.
async fn preview_candidates_with_identity(
    input: &str,
    account_domain: &str,
    minimum_level: u8,
    pinned: bool,
) -> Result<Vec<XmppEndpoint>, String> {
    let floor = minimum::parse(minimum_level)?;
    let parsed = parse_server_input(input);
    let explicit_identity = matches!(&parsed, ParsedServer::Direct(_, _, _, Some(_)));
    let mut endpoints = match parsed {
        ParsedServer::Domain(domain) => resolve_xmpp_server(&domain).await?,
        ParsedServer::Direct(host, port, mode, domain) => vec![XmppEndpoint {
            host,
            port,
            mode,
            domain: domain.or_else(|| Some(account_domain.to_owned())),
        }],
    };
    if pinned || floor != tls_trust_policy::Minimum::None {
        minimum::bind_service_identity(&mut endpoints, Some(account_domain), explicit_identity)
            .map_err(|_| POLICY_REFUSED.to_string())?;
    }
    Ok(endpoints)
}

#[cfg(test)]
mod tests {
    use super::*;

    // No minimum keeps the existing routing precedence for helper endpoints.
    #[tokio::test]
    async fn direct_preview_endpoint_preserves_tls_domain_precedence() {
        for (input, expected) in [
            (
                "tls://gateway.example:5223?domain=service.example",
                "service.example",
            ),
            ("tls://gateway.example:5223", "account.example"),
        ] {
            let endpoints = preview_candidates(input, "account.example", 0)
                .await
                .unwrap();
            assert_eq!(endpoints.len(), 1);
            assert_eq!(endpoints[0].host, "gateway.example");
            assert_eq!(endpoints[0].port, 5223);
            assert_eq!(endpoints[0].mode, ConnectionMode::DirectTls);
            assert_eq!(to_ascii_host(endpoints[0].tls_name()).unwrap(), expected);
        }
    }

    // The approved plan verifies the account's own XMPP identity under a numbered floor, so a
    // routing override may move the connection but never choose the verified name.
    #[tokio::test]
    async fn numbered_floors_bind_helpers_to_the_account_identity() {
        let endpoints = preview_candidates("tls://gateway.example:5223", "account.example", 1)
            .await
            .unwrap();
        assert_eq!(endpoints[0].host, "gateway.example");
        assert_eq!(
            to_ascii_host(endpoints[0].tls_name()).unwrap(),
            "account.example"
        );
        let refused = preview_candidates(
            "tls://gateway.example:5223?domain=service.example",
            "account.example",
            3,
        )
        .await;
        assert_eq!(refused.unwrap_err(), POLICY_REFUSED);
        assert!(
            preview_candidates("tls://gateway.example:5223", "account.example", 4)
                .await
                .is_err()
        );
    }

    // Publication and helper attempts share one generation: a changed floor retires every
    // earlier attempt, an unchanged report keeps it, and an unreported account has no policy.
    #[test]
    fn a_floor_change_retires_earlier_attempts() {
        let account = "generation@account.example";
        assert!(policy_of(account).is_err());
        let first = set_policy(account, 0).unwrap();
        assert!(still_current(account, first));
        assert_eq!(set_policy(account, 0).unwrap(), first);
        let raised = set_policy(account, 2).unwrap();
        assert!(!still_current(account, first));
        assert!(still_current(account, raised));
        assert!(set_policy(account, 9).is_err());
        assert!(still_current(account, raised));
        // An unreadable saved floor leaves nothing eligible, including the earlier generation.
        drop_policy(account).unwrap();
        assert!(!still_current(account, raised));
        assert!(policy_of(account).is_err());
    }

    // FLM-1001 retires queued helper work: a command that arrives after the change names the
    // generation it was queued under, and only a fresh report's generation is accepted.
    #[test]
    fn a_queued_attempt_keeps_the_generation_it_started_under() {
        let account = "queued@account.example";
        let first = set_policy(account, 1).unwrap();
        assert_eq!(held(account, first.generation), Ok(first));
        drop_policy(account).unwrap();
        assert_eq!(
            held(account, first.generation),
            Err(POLICY_CHANGED.to_string())
        );
        let again = set_policy(account, 1).unwrap();
        assert_eq!(
            held(account, first.generation),
            Err(POLICY_CHANGED.to_string())
        );
        assert_eq!(held(account, again.generation), Ok(again));
    }

    // FLM-1219: a provisioning reply may arrive before the webview hears about a pin edit.
    #[tokio::test]
    async fn a_late_token_does_not_replace_the_token_held_before_pin_retirement() {
        use std::{cell::Cell, future::ready};
        let account = "preview@bücher.example";
        let key = "preview@xn--bcher-kva.example";
        let original = set_policy(key, 0).unwrap();
        let token = &Cell::new(None);
        let store = |generation, value| {
            store_current_token(account, generation, move || {
                token.set(Some(value));
                ready(Ok(()))
            })
        };
        store(original.generation, "already stored").await.unwrap();
        {
            let _editing = SNAPSHOT_WRITE.lock().await;
            replace_certificate_authority(account, ready(Ok(None)), |_| ready(Ok(())), || Ok(())).await.unwrap();
        }
        assert_eq!(store(original.generation, "late reply").await, Err(POLICY_CHANGED.into()));
        assert_eq!(token.get(), Some("already stored"));
        let refreshed = set_policy(key, 0).unwrap();
        store(refreshed.generation, "current reply").await.unwrap();
        assert_eq!(token.get(), Some("current reply"));
    }

    // FLM-1215 phone scope: editing a pin retires its own preview even when the owner
    // uses another spelling, but must not revoke a different account's capability.
    #[tokio::test]
    async fn pin_edits_retire_only_the_matching_preview_authority() {
        use std::{cell::RefCell, future::ready};
        let owner = "Éloïse@bücher.example";
        let key = "éloïse@xn--bcher-kva.example";
        let spelling = "E\u{301}loïse@BÜCHER.example。/phone";
        let other = "andre@xn--bcher-kva.example";
        let other_policy = set_policy(other, 2).unwrap();
        for (stored, revoke_result, edits) in [
            (Ok(Some(owner.to_owned())), Ok(()), true),
            (
                Ok(Some(owner.to_owned())),
                Err("revoke failed".to_owned()),
                false,
            ),
            (Ok(Some(other.to_owned())), Ok(()), true),
            (Ok(None), Ok(()), true),
            (Err("storage unavailable".to_owned()), Ok(()), false),
        ] {
            let old = set_policy(key, 1).unwrap();
            let writes = RefCell::new(Vec::new());
            let matches_owner = stored
                .as_ref()
                .is_ok_and(|value| value.as_deref() == Some(owner));
            let result = replace_certificate_authority(
                spelling,
                ready(stored),
                |revoked| {
                    assert_eq!(revoked, owner);
                    writes.borrow_mut().push("revoke");
                    ready(revoke_result)
                },
                || {
                    assert!(held(key, old.generation).is_err());
                    writes.borrow_mut().push("edit");
                    Ok(())
                },
            )
            .await;
            assert_eq!(result.is_ok(), edits);
            let expected: Vec<_> = (matches_owner.then_some("revoke"))
                .into_iter()
                .chain(edits.then_some("edit"))
                .collect();
            assert_eq!(writes.into_inner(), expected);
            assert!(held(key, old.generation).is_err());
            assert!(!admit(key, old, &mut || panic!("retired credentials")));
            assert_eq!(held(other, other_policy.generation), Ok(other_policy));
        }
    }

    // The approved plan requires every credential write to honor the current floor: a change must
    // wait for a write already admitted, and a write after it must be refused.
    #[test]
    fn a_floor_change_waits_for_an_admitted_write_and_refuses_later_ones() {
        let retirements: [(&str, fn(&'static str)); 2] = [
            ("raised@account.example", |account| {
                set_policy(account, 2).unwrap();
            }),
            ("dropped@account.example", |account| {
                drop_policy(account).unwrap();
            }),
        ];
        for (account, retire) in retirements {
            let old = set_policy(account, 1).unwrap();
            let mut retiring = None;
            let admitted = admit(account, old, &mut || {
                // While a write is admitted, retirement cannot take the lock.
                assert!(admission().try_write().is_err());
                let thread = std::thread::spawn(move || retire(account));
                // A queued writer turns new readers away, so this observes the retirement
                // waiting on the lock; one that never takes it finishes instead.
                while admission().try_read().is_ok() {
                    assert!(!thread.is_finished(), "retirement did not wait");
                    std::thread::yield_now();
                }
                assert!(still_current(account, old));
                retiring = Some(thread);
            });
            assert!(admitted);
            retiring.unwrap().join().unwrap();
            assert!(!admit(account, old, &mut || panic!("stale write")));
        }
    }
}
