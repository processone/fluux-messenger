//! The whole trusted-certificate flow through the real proxy listener, a real WebSocket
//! client and a loopback server presenting a fixture certificate, over direct TLS and
//! STARTTLS. With No minimum, the proxy must retain the build's TLS 1.3
//! key exchange and still connect to TLS 1.2-only peers.

use super::pinned_fixtures::{self as fx, Fixture};
use super::trusted;
use super::*;
use futures_util::StreamExt;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::version::{TLS12, TLS13};
use rustls::{NamedGroup, ProtocolVersion, SupportedProtocolVersion, DEFAULT_VERSIONS};
use std::sync::Mutex as StdMutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const DOMAIN: &str = "chat.fixture.test";
const ME: &str = "me@chat.fixture.test";
const WINDOW: &str = "main";

fn acceptor(
    chain: &[&str],
    key: &Fixture,
    versions: &[&'static SupportedProtocolVersion],
) -> tokio_rustls::TlsAcceptor {
    crate::tls::init_crypto_provider();
    let provider = rustls::crypto::CryptoProvider::get_default().unwrap().clone();
    let chain = chain
        .iter()
        .map(|pem| CertificateDer::from_pem_slice(pem.as_bytes()).unwrap())
        .collect();
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(versions)
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(chain, PrivateKeyDer::from_pem_slice(key.key.as_bytes()).unwrap())
        .unwrap();
    tokio_rustls::TlsAcceptor::from(Arc::new(config))
}

/// A loopback XMPP server. `starttls` selects STARTTLS over direct TLS. It reports every
/// byte it receives once TLS is up, so a test can prove nothing reached it earlier.
async fn serve(
    chain: Vec<&'static str>,
    key: &'static Fixture,
    starttls: bool,
    received: Arc<StdMutex<Vec<u8>>>,
) -> u16 {
    serve_with_tls(acceptor(&chain, key, DEFAULT_VERSIONS), starttls, received).await
}

async fn serve_with_tls(
    tls: tokio_rustls::TlsAcceptor,
    starttls: bool,
    received: Arc<StdMutex<Vec<u8>>>,
) -> u16 {
    serve_rotating(Arc::new(StdMutex::new(tls)), starttls, received).await
}

async fn serve_rotating(
    tls: Arc<StdMutex<tokio_rustls::TlsAcceptor>>,
    starttls: bool,
    received: Arc<StdMutex<Vec<u8>>>,
) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let tls = tls.lock().unwrap().clone();
            let received = received.clone();
            tokio::spawn(async move {
                if starttls {
                    let mut buffer = [0u8; 4096];
                    let mut seen = String::new();
                    while !seen.contains("<stream:stream") {
                        let Ok(n) = socket.read(&mut buffer).await else { return };
                        if n == 0 {
                            return;
                        }
                        seen.push_str(&String::from_utf8_lossy(&buffer[..n]));
                    }
                    let _ = socket
                        .write_all(
                            b"<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='chat.fixture.test' version='1.0'><stream:features><starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'/></stream:features>",
                        )
                        .await;
                    let mut seen = String::new();
                    while !seen.contains("<starttls") {
                        let Ok(n) = socket.read(&mut buffer).await else { return };
                        if n == 0 {
                            return;
                        }
                        seen.push_str(&String::from_utf8_lossy(&buffer[..n]));
                    }
                    let _ = socket
                        .write_all(b"<proceed xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>")
                        .await;
                }
                let Ok(mut stream) = tls.accept(socket).await else { return };
                let mut buffer = [0u8; 4096];
                while let Ok(n) = stream.read(&mut buffer).await {
                    if n == 0 {
                        return;
                    }
                    received.lock().unwrap().extend_from_slice(&buffer[..n]);
                }
            });
        }
    });
    port
}

fn target(port: u16, starttls: bool) -> String {
    let scheme = if starttls { "tcp" } else { "tls" };
    format!("{scheme}://127.0.0.1:{port}?domain={DOMAIN}")
}

/// The outcome of one sign-in attempt through the proxy.
enum Outcome {
    /// The WebSocket was closed with this reason before any bridge started.
    Refused(String),
    /// The upstream handshake succeeded and reported this identity.
    Connected { identity: String },
}

async fn attempt(url: &str, attempt: &str) -> Outcome {
    match attempt_report(url, attempt).await {
        Ok(report) => Outcome::Connected {
            identity: report["identity"].as_str().unwrap().to_owned(),
        },
        Err(reason) => Outcome::Refused(reason),
    }
}

async fn attempt_report(url: &str, attempt: &str) -> Result<serde_json::Value, String> {
    let (mut socket, _) =
        tokio_tungstenite::connect_async(if url.contains('?') {
            format!("{url}&fluux-attempt={attempt}")
        } else {
            format!("{url}/?fluux-attempt={attempt}")
        })
            .await
            .unwrap();
    socket
        .send(Message::Text(
            format!("<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' to='{DOMAIN}' version='1.0'/>").into(),
        ))
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        if let Some(snapshot) = trust::snapshot(attempt) {
            let mut value = serde_json::to_value(&snapshot).unwrap();
            if value["phase"] == "connected" {
                let _ = socket.close(None).await;
                return Ok(value["report"].take());
            }
        }
        let wait = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(wait.min(std::time::Duration::from_millis(100)), socket.next()).await {
            Ok(Some(Ok(Message::Close(Some(frame))))) => return Err(frame.reason.to_string()),
            Ok(Some(Ok(Message::Close(None)))) | Ok(None) => return Err(String::new()),
            // Bug: after RFC 7395 <close/>, the SDK's handshake 'close' handler (Connection.ts) fails
            // the attempt before the close reason is read, so the app never offers Review certificate.
            Ok(Some(Ok(Message::Text(text)))) => assert!(!text.contains("<close"), "{text} arrived before the close reason"),
            _ => {}
        }
        assert!(tokio::time::Instant::now() < deadline, "no outcome for the attempt");
    }
}

async fn start(server: String, account: &str) -> String {
    page_started();
    start_proxy(server, None, Minimum::None, Some(account.to_owned()), WINDOW.to_owned(), None)
        .await
        .unwrap()
        .url
}

fn refused_with(outcome: Outcome, class: &str) {
    match outcome {
        Outcome::Refused(reason) => assert!(reason.contains(class), "{reason}"),
        Outcome::Connected { identity } => panic!("connected as {identity}, wanted {class}"),
    }
}

async fn retry(server: String, account: &str, minimum: Minimum, challenge: &str) -> String {
    let approval = trusted::claim_approval(account, WINDOW, challenge).unwrap();
    start_proxy(server, None, minimum, Some(account.to_owned()), WINDOW.to_owned(), Some(approval))
        .await.unwrap().url
}

/// Native roots must exist for the normal path to run; the proof needs the real verifier.
fn have_system_roots() -> bool {
    !rustls_native_certs::load_native_certs().certs.is_empty()
}

// The approved identity-line flow, per route and per certificate kind: refused as an unknown
// issuer, approved by the exact fingerprint, trusted by a fresh handshake, then used alone.
async fn trust_flow(
    chain: &[&str],
    key: &Fixture,
    spki: &str,
    starttls: bool,
    version: &'static SupportedProtocolVersion,
) {
    let received = Arc::new(StdMutex::new(Vec::new()));
    let tls = acceptor(chain, key, &[version]);
    let port = serve_with_tls(tls, starttls, received.clone()).await;
    let url = start(target(port, starttls), ME).await;

    // 1. Native TLS refuses only for an unknown issuer, and no XMPP byte reaches the server.
    refused_with(attempt(&url, "flow-1").await, "certificate-untrusted");
    assert!(received.lock().unwrap().is_empty());
    let review = trusted::refusal_for(ME, WINDOW).expect("a reviewable refusal");
    assert_eq!(review.fingerprint, spki);
    assert_eq!(review.route, if starttls { trusted::Route::Starttls } else { trusted::Route::DirectTls });
    assert!(trusted::get(ME).unwrap().is_none(), "nothing is saved by a refusal");

    // 2. A wrong fingerprint approves nothing; the exact one does, once, and still saves nothing.
    assert!(trusted::approve(ME, WINDOW, &review.challenge, &review.leaf_fingerprint).is_err());
    trusted::approve(ME, WINDOW, &review.challenge, &spki.to_uppercase()).unwrap();
    assert!(trusted::get(ME).unwrap().is_none(), "approval alone saves nothing");

    // 3. The fresh handshake proves the certificate and only then is it saved.
    let url = retry(target(port, starttls), ME, Minimum::None, &review.challenge).await;
    let report = attempt_report(&url, "flow-2")
        .await
        .unwrap_or_else(|reason| panic!("refused {version:?} after approval: {reason}"));
    assert_eq!(report["identity"], "pinned");
    assert_eq!(
        report["route"],
        if starttls { "starttls" } else { "direct-tls" }
    );
    assert_eq!(report["version"]["id"], u16::from(version.version));
    if version.version == ProtocolVersion::TLSv1_3 {
        let group = if cfg!(feature = "production-tls") {
            NamedGroup::X25519MLKEM768
        } else {
            rustls::crypto::ring::DEFAULT_KX_GROUPS[0].name()
        };
        assert_eq!(report["group"]["id"], u16::from(group), "{report}");
    }
    println!("No minimum: {report}");
    let saved = trusted::get(ME).unwrap().expect("saved after the fresh handshake");
    assert_eq!(saved.fingerprint, pinned::Pin::Spki(spki.into()));
    assert_eq!(saved.domain, DOMAIN);

    // 4. A new proxy start (a restart) keeps using it without another approval.
    stop_proxy().await.unwrap();
    let url = start(target(port, starttls), ME).await;
    match attempt(&url, "flow-3").await {
        Outcome::Connected { identity } => assert_eq!(identity, "pinned"),
        Outcome::Refused(reason) => panic!("refused: {reason}"),
    }

    // 5. Another account on the same server is not trusted.
    stop_proxy().await.unwrap();
    let url = start(target(port, starttls), "other@chat.fixture.test").await;
    refused_with(attempt(&url, "flow-4").await, "certificate-untrusted");

    // 6. Forget returns this account to normal checks.
    trusted::forget(ME).unwrap();
    stop_proxy().await.unwrap();
    let url = start(target(port, starttls), ME).await;
    refused_with(attempt(&url, "flow-5").await, "certificate-untrusted");
    stop_proxy().await.unwrap();
}

// Each case shares the global proxy and record store, so they run one after another.
#[tokio::test]
async fn direct_tls_self_signed_and_private_authority_leaf_and_starttls() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    assert!(have_system_roots(), "the normal TLS verifier needs a CA bundle");
    let records = std::env::temp_dir().join(format!("fluux-flow-{}.json", std::process::id()));
    trusted::reset_for_tests(records.clone());
    for starttls in [false, true] {
        trust_flow(&[fx::SELF.cert], &fx::SELF, fx::SELF_SPKI, starttls, &TLS13).await;
        trust_flow(&[fx::LEAF.cert, fx::CA_CERT], &fx::LEAF, fx::LEAF_SPKI, starttls, &TLS13).await;
        trust_flow(&[fx::SELF.cert], &fx::SELF, fx::SELF_SPKI, starttls, &TLS12).await;
    }
    std::fs::remove_file(records).unwrap();
}

// FLM-1853: a key rotation stops before sign-in and offers both key fingerprints.
#[tokio::test]
async fn a_rotated_key_stops_sign_in_and_keeps_both_fingerprints() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = trusted::TestStoreDir::new();
    trusted::reset_for_tests(dir.store());
    trusted::save(
        ME,
        &trusted::TrustedCertificate {
            domain: DOMAIN.into(),
            fingerprint: pinned::Pin::Spki(fx::SELF_SPKI.into()),
            host: "127.0.0.1".into(),
            port: 1,
            route: trusted::Route::DirectTls,
            saved_at: 1,
        },
    )
    .unwrap();
    let received = Arc::new(StdMutex::new(Vec::new()));
    let port = serve(vec![fx::SECOND.cert], &fx::SECOND, false, received.clone()).await;
    let url = start(target(port, false), ME).await;
    refused_with(attempt(&url, "changed-1").await, "certificate-changed");
    assert!(received.lock().unwrap().is_empty());
    let review = trusted::refusal_for(ME, WINDOW).unwrap();
    assert_eq!(review.kind, trusted::ReviewKind::KeyChanged);
    assert_eq!(review.fingerprint, fx::SECOND_SPKI);
    assert_eq!(review.saved.unwrap().fingerprint, pinned::Pin::Spki(fx::SELF_SPKI.into()));
    // The saved certificate is untouched until the person approves the new one.
    assert_eq!(trusted::get(ME).unwrap().unwrap().fingerprint, pinned::Pin::Spki(fx::SELF_SPKI.into()));
    stop_proxy().await.unwrap();
}

// FLM-1853: a v1 record proves only the original DER leaf. Promote it at the TLS gate, not on read.
#[tokio::test]
async fn exact_v1_leaf_promotes_on_both_routes_and_survives_same_key_renewal() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    for starttls in [false, true] {
        let dir = trusted::TestStoreDir::new();
        let store = dir.store();
        let received = Arc::new(StdMutex::new(Vec::new()));
        let port = serve(vec![fx::SELF.cert], &fx::SELF, starttls, received.clone()).await;
        let route = if starttls { "starttls" } else { "direct-tls" };
        let legacy = serde_json::json!({"domain":DOMAIN, "fingerprint":fx::SELF_LEAF,
            "host":"127.0.0.1", "port":port, "route":route, "savedAt":1});
        let other = "other@chat.fixture.test";
        let v1 = serde_json::json!({"version":1, "entries":{(ME):legacy.clone(), (other):legacy}});
        std::fs::write(&store, serde_json::to_vec(&v1).unwrap()).unwrap();
        trusted::reset_for_tests(store.clone());
        assert_eq!(trusted::get(ME).unwrap().unwrap().fingerprint, pinned::Pin::Leaf(fx::SELF_LEAF.into()));

        let url = start(target(port, starttls), ME).await;
        std::fs::create_dir(store.with_extension("json.tmp")).unwrap();
        assert!(attempt_report(&url, "failed-write").await.is_err());
        assert!(received.lock().unwrap().is_empty());
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&std::fs::read(&store).unwrap()).unwrap(), v1);
        assert_eq!(trusted::get(ME).unwrap().unwrap().fingerprint, pinned::Pin::Leaf(fx::SELF_LEAF.into()));
        std::fs::remove_dir(store.with_extension("json.tmp")).unwrap();

        assert_eq!(attempt_report(&url, "upgrade-leaf").await.unwrap()["identity"], "pinned");
        stop_proxy().await.unwrap();
        trusted::open(store.clone());
        assert_eq!(trusted::get(other).unwrap().unwrap().fingerprint, pinned::Pin::Leaf(fx::SELF_LEAF.into()));
        assert_eq!(trusted::get(ME).unwrap().unwrap().fingerprint, pinned::Pin::Spki(fx::SELF_SPKI.into()));
        let renewed = serve(vec![fx::RENEWED.cert], &fx::RENEWED, starttls, received.clone()).await;
        let url = start(target(renewed, starttls), ME).await;
        assert_eq!(attempt_report(&url, "renewed-key").await.unwrap()["identity"], "pinned");
        assert!(trusted::refusal_for(ME, WINDOW).is_none());
        stop_proxy().await.unwrap();
    }
}

// FLM-1853: a legacy digest cannot identify the key in an already-renewed certificate.
// A second same-key reissue after the review also cannot use that approval.
#[tokio::test]
async fn renewed_legacy_leaf_needs_review_and_the_retry_proves_that_exact_leaf() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = trusted::TestStoreDir::new();
    trusted::reset_for_tests(dir.store());
    let received = Arc::new(StdMutex::new(Vec::new()));
    let current = Arc::new(StdMutex::new(acceptor(&[fx::RENEWED.cert], &fx::RENEWED, DEFAULT_VERSIONS)));
    let port = serve_rotating(current.clone(), false, received.clone()).await;
    trusted::save(ME, &trusted::TrustedCertificate {
        domain: DOMAIN.into(), fingerprint: pinned::Pin::Leaf(fx::SELF_LEAF.into()),
        host: "127.0.0.1".into(), port, route: trusted::Route::DirectTls, saved_at: 1,
    }).unwrap();
    let url = start(target(port, false), ME).await;
    refused_with(attempt(&url, "review-renewal").await, "certificate-changed");
    let review = trusted::refusal_for(ME, WINDOW).unwrap();
    assert_eq!(review.kind, trusted::ReviewKind::Changed);
    assert_eq!(review.fingerprint, fx::SELF_SPKI);
    assert_ne!(review.leaf_fingerprint, fx::SELF_LEAF);
    trusted::approve(ME, WINDOW, &review.challenge, fx::SELF_SPKI).unwrap();
    *current.lock().unwrap() = acceptor(&[fx::SELF.cert], &fx::SELF, DEFAULT_VERSIONS);
    let url = retry(target(port, false), ME, Minimum::None, &review.challenge).await;
    refused_with(attempt(&url, "different-leaf-on-retry").await, "certificate-retry-leaf");
    assert!(trusted::refusal_for(ME, WINDOW).is_none());
    assert!(received.lock().unwrap().is_empty());
    assert!(trusted::claim_approval(ME, WINDOW, &review.challenge).is_err());
    assert_eq!(trusted::get(ME).unwrap().unwrap().fingerprint, pinned::Pin::Leaf(fx::SELF_LEAF.into()));
    *current.lock().unwrap() = acceptor(&[fx::RENEWED.cert], &fx::RENEWED, DEFAULT_VERSIONS);
    let url = start(target(port, false), ME).await;
    refused_with(attempt(&url, "review-again").await, "certificate-changed");
    let replacement = trusted::refusal_for(ME, WINDOW).unwrap();
    trusted::approve(ME, WINDOW, &replacement.challenge, fx::SELF_SPKI).unwrap();
    let url = retry(target(port, false), ME, Minimum::None, &replacement.challenge).await;
    assert_eq!(attempt_report(&url, "exact-leaf-retry").await.unwrap()["identity"], "pinned");
    stop_proxy().await.unwrap();
}

// An expired or wrong-name certificate is not reviewable: no refusal is recorded at all.
#[tokio::test]
async fn expired_and_wrong_name_certificates_get_no_review() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !have_system_roots() {
        return;
    }
    trusted::reset_for_tests(std::env::temp_dir().join(format!("fluux-noreview-{}.json", std::process::id())));
    for (fixture, class) in [(&fx::EXPIRED, "certificate"), (&fx::OTHER, "certificate")] {
        let received = Arc::new(StdMutex::new(Vec::new()));
        let port = serve(vec![fixture.cert], fixture, false, received.clone()).await;
        let url = start(target(port, false), ME).await;
        refused_with(attempt(&url, "noreview").await, class);
        assert!(trusted::refusal_for(ME, WINDOW).is_none());
        stop_proxy().await.unwrap();
    }
}

// A refused sign-in must reach the app with its reason, or it cannot offer Review certificate. A proxy
// that drops TCP before the client answers the close frame resets the connection, and WebKit then
// reports a socket error in place of the reason.
#[tokio::test]
async fn a_refusal_keeps_the_socket_open_until_the_client_answers_the_close() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    trusted::reset_for_tests(std::env::temp_dir().join(format!("fluux-close-{}.json", std::process::id())));
    let received = Arc::new(StdMutex::new(Vec::new()));
    let port = serve(vec![fx::SELF.cert], &fx::SELF, false, received).await;
    let url = start(target(port, false), ME).await;
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("{url}/?fluux-attempt=close"))
        .await
        .unwrap();
    socket
        .send(Message::Text(
            format!("<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' to='{DOMAIN}' version='1.0'/>").into(),
        ))
        .await
        .unwrap();
    let wait = std::time::Duration::from_secs(15);
    let message = tokio::time::timeout(wait, socket.next()).await.unwrap();
    assert!(matches!(message, Some(Ok(Message::Close(Some(_))))), "{message:?}");
    // The client's answer is queued but not yet sent: nothing but a close from the proxy ends this read.
    let tokio_tungstenite::MaybeTlsStream::Plain(tcp) = socket.get_ref() else { panic!("not plain TCP") };
    let early = tokio::time::timeout(std::time::Duration::from_millis(300), tcp.peek(&mut [0u8; 1])).await;
    assert!(early.is_err(), "the proxy closed TCP before the client answered: {early:?}");
    // The next read sends the answer, and the proxy then closes without a reset.
    let end = tokio::time::timeout(wait, socket.next()).await.unwrap();
    assert!(end.is_none(), "{end:?}");
    stop_proxy().await.unwrap();
}

// Sign-in by domain: SRV lists a direct TLS endpoint and a STARTTLS endpoint that both present
// the certificate. The refusal reviewed comes from the last endpoint, so the retry meets the
// first endpoint first and is refused there; trust must still complete at the approved one.
#[tokio::test]
async fn trusting_by_domain_completes_when_the_first_srv_endpoint_refuses_first() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !have_system_roots() {
        return;
    }
    trusted::reset_for_tests(std::env::temp_dir().join(format!("fluux-srv-{}.json", std::process::id())));
    let received = Arc::new(StdMutex::new(Vec::new()));
    let direct = serve(vec![fx::SELF.cert], &fx::SELF, false, received.clone()).await;
    let starttls = serve(vec![fx::SELF.cert], &fx::SELF, true, received.clone()).await;
    let endpoint = |port, mode| dns::XmppEndpoint {
        host: "127.0.0.1".into(),
        port,
        mode,
        domain: Some(DOMAIN.into()),
    };
    dns::TEST_SRV.lock().unwrap().push((
        DOMAIN.into(),
        vec![endpoint(direct, dns::ConnectionMode::DirectTls), endpoint(starttls, dns::ConnectionMode::Tcp)],
    ));
    let url = start(DOMAIN.to_owned(), ME).await;

    refused_with(attempt(&url, "srv-1").await, "certificate-untrusted");
    let review = trusted::refusal_for(ME, WINDOW).expect("a reviewable refusal");
    assert_eq!(review.route, trusted::Route::Starttls, "the review comes from the last endpoint");
    trusted::approve(ME, WINDOW, &review.challenge, fx::SELF_SPKI).unwrap();
    let url = retry(DOMAIN.to_owned(), ME, Minimum::None, &review.challenge).await;

    match attempt(&url, "srv-2").await {
        Outcome::Connected { identity } => assert_eq!(identity, "pinned"),
        Outcome::Refused(reason) => panic!("refused: {reason}"),
    }
    let saved = trusted::get(ME).unwrap().expect("saved by the approved endpoint");
    assert_eq!((saved.port, saved.route), (starttls, trusted::Route::Starttls));
    dns::TEST_SRV.lock().unwrap().clear();
    stop_proxy().await.unwrap();
}

// ── Live proof against a disposable Prosody ────────────────────────────────────────────────
// Not part of the normal gate: it needs a server on 127.0.0.1 (direct TLS 5223, STARTTLS 5222,
// virtual host "localhost", user alice) and runs only when FLUUX_LIVE_CERT names the PEM the
// server presents. FLUUX_LIVE_MODE=trust walks the whole trust flow over both routes;
// FLUUX_LIVE_MODE=changed expects a trusted account to be refused with a different certificate.

const LIVE_DOMAIN: &str = "localhost";
const LIVE_ME: &str = "alice@localhost";

/// Signs in over the proxy like the app does: open, then SASL PLAIN once TLS is up.
/// Returns whether the server answered success, after the proxy reported its identity.
async fn live_sign_in(url: &str, token: &str) -> Result<(String, bool), String> {
    use futures_util::SinkExt;
    let (mut socket, _) = tokio_tungstenite::connect_async(if url.contains('?') {
        format!("{url}&fluux-attempt={token}")
    } else {
        format!("{url}/?fluux-attempt={token}")
    })
        .await
        .map_err(|e| e.to_string())?;
    socket
        .send(Message::Text(
            format!("<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' to='{LIVE_DOMAIN}' version='1.0'/>").into(),
        ))
        .await
        .map_err(|e| e.to_string())?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    let mut identity = None;
    let mut authenticated = false;
    let mut sent_auth = false;
    while tokio::time::Instant::now() < deadline {
        if identity.is_none() {
            if let Some(snapshot) = trust::snapshot(token) {
                let value = serde_json::to_value(&snapshot).unwrap();
                if value["phase"] == "connected" {
                    identity = value["report"]["identity"].as_str().map(str::to_owned);
                }
            }
        }
        match tokio::time::timeout(std::time::Duration::from_millis(100), socket.next()).await {
            Ok(Some(Ok(Message::Close(frame)))) => {
                return Err(frame.map(|f| f.reason.to_string()).unwrap_or_default());
            }
            Ok(Some(Ok(Message::Text(text)))) => {
                if text.contains("<success") {
                    authenticated = true;
                    break;
                }
                if text.contains("<mechanisms") && !sent_auth {
                    sent_auth = true;
                    // "\0alice\0secret-pass"
                    socket
                        .send(Message::Text(
                            "<auth xmlns='urn:ietf:params:xml:ns:xmpp-sasl' mechanism='PLAIN'>AGFsaWNlAHNlY3JldC1wYXNz</auth>".into(),
                        ))
                        .await
                        .map_err(|e| e.to_string())?;
                }
            }
            Ok(None) => return Err("closed".into()),
            _ => {}
        }
    }
    let _ = socket.close(None).await;
    Ok((identity.unwrap_or_default(), authenticated))
}

async fn live_refused(url: &str, token: &str, class: &str) {
    match live_sign_in(url, token).await {
        Err(reason) => assert!(reason.contains(class), "{token}: {reason}"),
        Ok((identity, _)) => panic!("{token}: signed in as {identity}, wanted {class}"),
    }
}

async fn live_start(server: &str, account: &str, minimum: u8) -> String {
    page_started();
    start_proxy(
        server.to_owned(),
        None,
        Minimum::from_level(minimum).unwrap_or(Minimum::None),
        Some(account.to_owned()),
        WINDOW.to_owned(),
        None,
    )
    .await
    .map(|started| if minimum > 0 { format!("{}&fluux-minimum={minimum}", started.url) } else { started.url })
    .unwrap()
}

#[tokio::test]
#[ignore = "needs a disposable Prosody; see the comment above"]
async fn live_prosody() {
    let Ok(cert_path) = std::env::var("FLUUX_LIVE_CERT") else { return };
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let leaf = CertificateDer::from_pem_slice(&std::fs::read(&cert_path).unwrap()).unwrap();
    let presented = pinned::spki_fingerprint(&leaf).unwrap();
    let direct = format!("tls://127.0.0.1:5223?domain={LIVE_DOMAIN}");
    let starttls = format!("tcp://127.0.0.1:5222?domain={LIVE_DOMAIN}");
    let store = std::env::temp_dir().join(format!("fluux-live-{}.json", std::process::id()));
    trusted::reset_for_tests(store);
    let mode = std::env::var("FLUUX_LIVE_MODE").unwrap_or_else(|_| "trust".into());

    if mode == "changed" {
        let old = std::env::var("FLUUX_LIVE_OLD_FP").expect("FLUUX_LIVE_OLD_FP");
        trusted::save(
            LIVE_ME,
            &trusted::TrustedCertificate {
                domain: LIVE_DOMAIN.into(),
                fingerprint: pinned::Pin::Leaf(old.clone()),
                host: "127.0.0.1".into(),
                port: 5223,
                route: trusted::Route::DirectTls,
                saved_at: 1,
            },
        )
        .unwrap();
        let url = live_start(&direct, LIVE_ME, 0).await;
        live_refused(&url, "live-changed", "certificate-changed").await;
        let review = trusted::refusal_for(LIVE_ME, WINDOW).expect("a review");
        assert_eq!(review.kind, trusted::ReviewKind::Changed);
        assert_eq!(review.saved.unwrap().fingerprint, pinned::Pin::Leaf(old.clone()));
        assert_eq!(review.fingerprint, presented);
        println!("LIVE changed: refused, saved={old} presented={presented}");
        stop_proxy().await.unwrap();
        return;
    }

    // Another account's certificate for another domain, which Forget must leave alone.
    trusted::save(
        "carol@other.example",
        &trusted::TrustedCertificate {
            domain: "other.example".into(),
            fingerprint: pinned::Pin::Spki(presented.clone()),
            host: "127.0.0.1".into(),
            port: 5223,
            route: trusted::Route::DirectTls,
            saved_at: 1,
        },
    )
    .unwrap();

    for (route, server, minimum) in [("direct TLS", &direct, 0u8), ("STARTTLS", &starttls, 0), ("direct TLS minimum 2", &direct, 2)] {
        // Unknown issuer: refused before any XMPP byte, then reviewed.
        let url = live_start(server, LIVE_ME, minimum).await;
        live_refused(&url, "live-1", "certificate-untrusted").await;
        let review = trusted::refusal_for(LIVE_ME, WINDOW).expect("a reviewable refusal");
        assert_eq!(review.fingerprint, presented);
        // A fingerprint one digit off approves nothing.
        let mut wrong = presented.clone();
        wrong.replace_range(0..1, if presented.starts_with('0') { "1" } else { "0" });
        assert!(trusted::approve(LIVE_ME, WINDOW, &review.challenge, &wrong).is_err());
        // Another account on the same server is not trusted by this review.
        let other = live_start(server, "bob@localhost", minimum).await;
        live_refused(&other, "live-other", "certificate-untrusted").await;
        let review = trusted::refusal_for(LIVE_ME, WINDOW).expect("still reviewable");
        assert!(trusted::get("bob@localhost").unwrap().is_none());
        // Trust with the shown fingerprint (what an empty field sends), then the fresh handshake.
        let url = live_start(server, LIVE_ME, minimum).await;
        live_refused(&url, "live-2", "certificate-untrusted").await;
        let review = trusted::refusal_for(LIVE_ME, WINDOW).unwrap_or(review);
        trusted::approve(LIVE_ME, WINDOW, &review.challenge, &presented).unwrap();
        let floor = Minimum::from_level(minimum).unwrap_or(Minimum::None);
        let url = retry(server.to_string(), LIVE_ME, floor, &review.challenge).await;
        let url = if minimum > 0 { format!("{url}&fluux-minimum={minimum}") } else { url };
        let (identity, authenticated) = live_sign_in(&url, "live-3").await.expect("signs in");
        println!("LIVE {route}: identity={identity} authenticated={authenticated}");
        assert_eq!(identity, "pinned");
        assert!(authenticated, "SASL PLAIN did not succeed");
        assert_eq!(trusted::get(LIVE_ME).unwrap().unwrap().fingerprint, pinned::Pin::Spki(presented.clone()));
        // A restart keeps it; the other account stays untrusted; Forget returns to normal checks.
        stop_proxy().await.unwrap();
        let url = live_start(server, LIVE_ME, minimum).await;
        assert_eq!(live_sign_in(&url, "live-4").await.expect("restart").0, "pinned");
        let other = live_start(server, "bob@localhost", minimum).await;
        live_refused(&other, "live-5", "certificate-untrusted").await;
        trusted::forget(LIVE_ME).unwrap();
        let url = live_start(server, LIVE_ME, minimum).await;
        live_refused(&url, "live-6", "certificate-untrusted").await;
        assert_eq!(trusted::get("carol@other.example").unwrap().map(|c| c.fingerprint), Some(pinned::Pin::Spki(presented.clone())), "Forget removed another account's certificate");
        stop_proxy().await.unwrap();
    }
}
