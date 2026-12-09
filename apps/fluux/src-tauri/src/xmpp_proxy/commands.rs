use crate::xmpp_proxy;

/// Upper bound for one start/stop proxy IPC command.
///
/// Normal operation is expected to complete quickly; these are circuit breakers
/// so a wedged proxy command cannot block the frontend indefinitely.
const START_XMPP_PROXY_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const STOP_XMPP_PROXY_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Start XMPP WebSocket-to-TCP proxy.
/// The `server` parameter supports: `tls://host:port`, `tcp://host:port`, `host:port`, or bare `domain`.
#[tauri::command]
pub(crate) async fn start_xmpp_proxy(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    server: String,
    minimum_level: Option<u8>,
    account: Option<String>,
) -> Result<xmpp_proxy::ProxyStartResult, String> {
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    super::trusted::ensure_open(&app);
    tokio::time::timeout(
        START_XMPP_PROXY_COMMAND_TIMEOUT,
        xmpp_proxy::start_proxy(
            server,
            Some(app),
            super::minimum::parse(minimum_level.unwrap_or(0))?,
            account,
            window.label().to_owned(),
        ),
    )
    .await
    .map_err(|_| {
        tracing::warn!(
            timeout_secs = START_XMPP_PROXY_COMMAND_TIMEOUT.as_secs(),
            "start_xmpp_proxy command timed out"
        );
        format!(
            "start_xmpp_proxy timed out after {}s",
            START_XMPP_PROXY_COMMAND_TIMEOUT.as_secs()
        )
    })?
}

/// Stop XMPP WebSocket-to-TCP proxy
#[tauri::command]
pub(crate) async fn stop_xmpp_proxy() -> Result<(), String> {
    tokio::time::timeout(STOP_XMPP_PROXY_COMMAND_TIMEOUT, xmpp_proxy::stop_proxy())
        .await
        .map_err(|_| {
            tracing::warn!(
                timeout_secs = STOP_XMPP_PROXY_COMMAND_TIMEOUT.as_secs(),
                "stop_xmpp_proxy command timed out"
            );
            format!(
                "stop_xmpp_proxy timed out after {}s",
                STOP_XMPP_PROXY_COMMAND_TIMEOUT.as_secs()
            )
        })?
}

#[tauri::command]
pub(crate) fn get_xmpp_tls_status(attempt: String) -> Option<xmpp_proxy::trust::Snapshot> {
    xmpp_proxy::trust::snapshot(&attempt)
}

/// Numbered minimums this build can offer; the selector shows only these.
#[tauri::command]
pub(crate) fn get_xmpp_minimum_levels() -> Vec<u8> {
    super::minimum::available_levels()
}

/// What the refusal panel and Account settings show about a certificate.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertificateReview {
    challenge: String,
    kind: super::trusted::ReviewKind,
    account: String,
    domain: String,
    host: String,
    port: u16,
    route: super::trusted::Route,
    fingerprint: String,
    saved_fingerprint: Option<String>,
    not_before: i64,
    not_after: i64,
    reviewable: bool,
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrustedCertificateInfo {
    domain: String,
    fingerprint: String,
    host: String,
    port: u16,
    route: super::trusted::Route,
    saved_at: u64,
}

/// The account's saved certificate, if any. An unreadable record is an error, never "none".
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub(crate) fn get_trusted_certificate(
    app: tauri::AppHandle,
    account: String,
) -> Result<Option<TrustedCertificateInfo>, String> {
    super::trusted::ensure_open(&app);
    Ok(super::trusted::get(&account)?.map(|saved| TrustedCertificateInfo {
        domain: saved.domain,
        fingerprint: saved.fingerprint,
        host: saved.host,
        port: saved.port,
        route: saved.route,
        saved_at: saved.saved_at,
    }))
}

/// The newest certificate this window's refused attempt for the account presented.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub(crate) fn get_certificate_review(
    window: tauri::WebviewWindow,
    account: String,
) -> Option<CertificateReview> {
    super::trusted::refusal_for(&account, window.label()).map(|refusal| CertificateReview {
        challenge: refusal.challenge,
        kind: refusal.kind,
        account: super::trusted::account_key(&account),
        domain: refusal.domain,
        host: refusal.host,
        port: refusal.port,
        route: refusal.route,
        fingerprint: refusal.fingerprint,
        saved_fingerprint: refusal.saved_fingerprint,
        not_before: refusal.not_before,
        not_after: refusal.not_after,
        reviewable: refusal.reviewable,
    })
}

/// Approves the refused certificate once, only when the fingerprint, shown or typed, matches. Nothing
/// is saved here: the next handshake must prove the certificate first.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub(crate) fn trust_certificate(
    window: tauri::WebviewWindow,
    account: String,
    challenge: String,
    fingerprint: String,
) -> Result<(), String> {
    super::trusted::approve(&account, window.label(), &challenge, &fingerprint)
}

/// Cancel, an edit or a new attempt withdraws the review.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub(crate) fn withdraw_certificate_review(account: String, challenge: String) {
    super::trusted::withdraw(&account, &challenge);
}

/// Returns the account to normal certificate checks.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub(crate) fn forget_trusted_certificate(app: tauri::AppHandle, account: String) -> Result<(), String> {
    super::trusted::ensure_open(&app);
    super::trusted::forget(&account)
}
