//! The whole trusted-certificate flow through the real proxy listener, a real WebSocket
//! client and a loopback server presenting a fixture certificate, over direct TLS and
//! STARTTLS. The identity-line and fingerprint-check answers own every expectation.

use super::pinned_fixtures::{self as fx, Fixture};
use super::trusted;
use super::*;
use futures_util::StreamExt;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use std::sync::Mutex as StdMutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const DOMAIN: &str = "chat.fixture.test";
const ME: &str = "me@chat.fixture.test";
const WINDOW: &str = "main";

fn acceptor(chain: &[&str], key: &Fixture) -> tokio_rustls::TlsAcceptor {
    crate::tls::init_crypto_provider();
    let chain = chain
        .iter()
        .map(|pem| CertificateDer::from_pem_slice(pem.as_bytes()).unwrap())
        .collect();
    let config = rustls::ServerConfig::builder()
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
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let tls = acceptor(&chain, key);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let tls = tls.clone();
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
    let (mut socket, _) =
        tokio_tungstenite::connect_async(format!("{url}/?fluux-attempt={attempt}"))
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
            let value = serde_json::to_value(&snapshot).unwrap();
            if value["phase"] == "connected" {
                let identity = value["report"]["identity"].as_str().unwrap().to_owned();
                let _ = socket.close(None).await;
                return Outcome::Connected { identity };
            }
        }
        let wait = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(wait.min(std::time::Duration::from_millis(100)), socket.next()).await {
            Ok(Some(Ok(Message::Close(Some(frame))))) => return Outcome::Refused(frame.reason.to_string()),
            Ok(Some(Ok(Message::Close(None)))) | Ok(None) => return Outcome::Refused(String::new()),
            _ => {}
        }
        assert!(tokio::time::Instant::now() < deadline, "no outcome for the attempt");
    }
}

async fn start(server: String, account: &str) -> String {
    page_started();
    start_proxy(server, None, Minimum::None, Some(account.to_owned()), WINDOW.to_owned())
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

fn pin(fixture: &Fixture) -> String {
    pinned::fingerprint(&CertificateDer::from_pem_slice(fixture.cert.as_bytes()).unwrap())
}

/// Native roots must exist for the normal path to run; the proof needs the real verifier.
fn have_system_roots() -> bool {
    !rustls_native_certs::load_native_certs().certs.is_empty()
}

// The approved identity-line flow, per route and per certificate kind: refused as an unknown
// issuer, approved by the exact fingerprint, trusted by a fresh handshake, then used alone.
async fn trust_flow(chain: Vec<&'static str>, key: &'static Fixture, leaf: &Fixture, starttls: bool) {
    if !have_system_roots() {
        eprintln!("no system roots: the normal verifier cannot run here");
        return;
    }
    let received = Arc::new(StdMutex::new(Vec::new()));
    let port = serve(chain.clone(), key, starttls, received.clone()).await;
    let url = start(target(port, starttls), ME).await;

    // 1. Native TLS refuses only for an unknown issuer, and no XMPP byte reaches the server.
    refused_with(attempt(&url, "flow-1").await, "certificate-untrusted");
    assert!(received.lock().unwrap().is_empty());
    let review = trusted::refusal_for(ME, WINDOW).expect("a reviewable refusal");
    assert_eq!(review.fingerprint, pin(leaf));
    assert_eq!(review.route, if starttls { trusted::Route::Starttls } else { trusted::Route::DirectTls });
    assert!(trusted::get(ME).unwrap().is_none(), "nothing is saved by a refusal");

    // 2. A wrong fingerprint approves nothing; the exact one does, once, and still saves nothing.
    assert!(trusted::approve(ME, WINDOW, &review.challenge, &pin(&fx::OTHER)).is_err());
    trusted::approve(ME, WINDOW, &review.challenge, &pin(leaf).to_uppercase()).unwrap();
    assert!(trusted::get(ME).unwrap().is_none(), "approval alone saves nothing");

    // 3. The fresh handshake proves the certificate and only then is it saved.
    match attempt(&url, "flow-2").await {
        Outcome::Connected { identity } => assert_eq!(identity, "pinned"),
        Outcome::Refused(reason) => panic!("refused: {reason}"),
    }
    let saved = trusted::get(ME).unwrap().expect("saved after the fresh handshake");
    assert_eq!(saved.fingerprint, pin(leaf));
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
    for starttls in [false, true] {
        trusted::reset_for_tests(std::env::temp_dir().join(format!(
            "fluux-flow-{}-{starttls}.json",
            std::process::id()
        )));
        trust_flow(vec![fx::SELF.cert], &fx::SELF, &fx::SELF, starttls).await;
        trust_flow(vec![fx::LEAF.cert, fx::CA_CERT], &fx::LEAF, &fx::LEAF, starttls).await;
    }
}

// The approved change rule: a trusted account whose server sends another certificate, even a
// well-formed one, stops with Certificate changed and offers both fingerprints.
#[tokio::test]
async fn a_changed_certificate_stops_sign_in_and_keeps_both_fingerprints() {
    let _proxy = PROXY_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _lock = trusted::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    trusted::reset_for_tests(std::env::temp_dir().join(format!("fluux-changed-{}.json", std::process::id())));
    trusted::save(
        ME,
        &trusted::TrustedCertificate {
            domain: DOMAIN.into(),
            fingerprint: pin(&fx::SELF),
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
    assert_eq!(review.kind, trusted::ReviewKind::Changed);
    assert_eq!(review.fingerprint, pin(&fx::SECOND));
    assert_eq!(review.saved_fingerprint, Some(pin(&fx::SELF)));
    // The saved certificate is untouched until the person approves the new one.
    assert_eq!(trusted::get(ME).unwrap().unwrap().fingerprint, pin(&fx::SELF));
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
    trusted::approve(ME, WINDOW, &review.challenge, &pin(&fx::SELF)).unwrap();

    match attempt(&url, "srv-2").await {
        Outcome::Connected { identity } => assert_eq!(identity, "pinned"),
        Outcome::Refused(reason) => panic!("refused: {reason}"),
    }
    let saved = trusted::get(ME).unwrap().expect("saved by the approved endpoint");
    assert_eq!((saved.port, saved.route), (starttls, trusted::Route::Starttls));
    dns::TEST_SRV.lock().unwrap().clear();
    stop_proxy().await.unwrap();
}
