use super::*;
use quick_xml::{
    encoding::EncodingError,
    errors::{IllFormedError, SyntaxError},
    events::Event,
    Reader,
};
use std::{
    io::{Read, Write},
    net::{Shutdown, SocketAddr, TcpStream},
    sync::mpsc,
};
use tls_trust_policy::{classify, Evidence, Identity, Minimum};
use xml::{same_bare_jid, stanza, Node};
mod sasl;
use sasl::{FastReplyRejected, Purpose};
pub use sasl::{FastToken, FastUnavailable, Refused};
const CLIENT: &str = "jabber:client";
const STREAM: &str = "http://etherx.jabber.org/streams";
const SASL: &str = "urn:ietf:params:xml:ns:xmpp-sasl";

struct Deadline {
    done: mpsc::Sender<()>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Deadline {
    fn new(socket: &TcpStream, end: Instant, cancelled: Arc<AtomicBool>) -> Result<Self> {
        let socket = socket.try_clone()?;
        let (done, wait) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("nse-deadline".into())
            .stack_size(64 * 1024)
            .spawn(move || loop {
                if cancelled.load(Ordering::Relaxed) || Instant::now() >= end {
                    let _ = socket.shutdown(Shutdown::Both);
                    break;
                }
                match wait.recv_timeout(Duration::from_millis(20)) {
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    _ => break,
                }
            })?;
        Ok(Self {
            done,
            thread: Some(thread),
        })
    }
}
impl Drop for Deadline {
    fn drop(&mut self) {
        let _ = self.done.send(());
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
enum Transport {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}
impl Transport {
    fn socket(&self) -> &TcpStream {
        match self {
            Self::Plain(s) => s,
            Self::Tls(s) => &s.sock,
        }
    }
}
#[derive(Debug)]
struct StreamFraming;
impl std::fmt::Display for StreamFraming {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("invalid XML stream frame")
    }
}
impl std::error::Error for StreamFraming {}

#[derive(Debug)]
struct StreamLimit;
impl std::fmt::Display for StreamLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("stream byte limit")
    }
}
impl std::error::Error for StreamLimit {}

struct Xmpp {
    transport: Transport,
    end: Instant,
    pending: Vec<u8>,
    peer_stream: Option<String>,
    received: usize,
    wire: Arc<std::sync::atomic::AtomicUsize>,
}
impl Xmpp {
    fn timeout(&self) -> Result<()> {
        let remaining = self
            .end
            .checked_duration_since(Instant::now())
            .context(Reason::BudgetExpired)?;
        self.transport.socket().set_read_timeout(Some(remaining))?;
        self.transport.socket().set_write_timeout(Some(remaining))?;
        Ok(())
    }
    fn socket_result<T>(&self, result: std::io::Result<T>) -> Result<T> {
        let timed_out = result.as_ref().is_err_and(|e| {
            matches!(
                e.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            )
        });
        if timed_out {
            Reason::BudgetExpired.tag(result.map_err(anyhow::Error::from))
        } else {
            socket_result(self.end, result)
        }
    }
    fn send(&mut self, text: &str) -> Result<()> {
        self.timeout()?;
        let result = match &mut self.transport {
            Transport::Plain(s) => s.write_all(text.as_bytes()).and_then(|_| s.flush()),
            Transport::Tls(s) => s.write_all(text.as_bytes()).and_then(|_| s.flush()),
        };
        self.socket_result(result)
    }
    fn next(&mut self) -> Result<Vec<u8>> {
        loop {
            self.timeout()?;
            match frame_end(&self.pending, self.peer_stream.as_deref()).context(StreamFraming)? {
                Some(Frame::Element(end)) => return Ok(self.pending.drain(..end).collect()),
                Some(Frame::Closed) => bail!("stream closed"),
                None => {}
            }
            ensure!(
                self.pending.len() < LIMIT * 2 && self.received < 1024 * 1024,
                StreamLimit
            );
            let mut buf = [0u8; 2048];
            let n = match &mut self.transport {
                Transport::Plain(s) => s.read(&mut buf),
                Transport::Tls(s) => s.read(&mut buf),
            };
            let n = self.socket_result(n)?;
            if n == 0 {
                ensure!(Instant::now() < self.end, Reason::BudgetExpired);
                bail!("stream EOF");
            }
            self.received += n;
            ensure!(self.received <= 1024 * 1024, StreamLimit);
            ensure!(
                self.wire.fetch_add(n, Ordering::Relaxed) + n <= 1024 * 1024,
                StreamLimit
            );
            self.pending.extend_from_slice(&buf[..n]);
        }
    }
    fn features(&mut self) -> Result<Node> {
        self.peer_stream = None;
        let opening = self.next()?;
        let mut reader = Reader::from_reader(opening.as_slice());
        loop {
            match reader.read_event()? {
                Event::Start(e) => {
                    ensure!(e.local_name().as_ref() == "stream", "stream open");
                    self.peer_stream = Some(e.name().as_ref().to_owned());
                    break;
                }
                Event::Decl(_) => {}
                _ => bail!("stream open"),
            }
        }
        let features = stanza(&self.next()?)?;
        ensure!(
            features.name == "features" && features.ns == STREAM,
            "features"
        );
        Ok(features)
    }
    fn iq(&mut self, id: &str) -> Result<Node> {
        for _ in 0..16 {
            let node = stanza(&self.next()?)?;
            if node.name == "iq" && node.ns == CLIENT && node.attr("id") == id {
                ensure!(node.attr("type") == "result", "IQ error");
                return Ok(node);
            }
            ensure!(node.name != "error", "stream error");
        }
        bail!("unrelated stanzas")
    }
}
fn socket_result<T>(end: Instant, result: std::io::Result<T>) -> Result<T> {
    // Only the overall budget is a deadline; an earlier per-address timeout is not.
    let result = result.map_err(anyhow::Error::from);
    if Instant::now() >= end {
        Reason::BudgetExpired.tag(result)
    } else {
        result
    }
}
#[derive(Debug, PartialEq, Eq)]
enum Frame {
    Element(usize),
    Closed,
}

fn frame_end(bytes: &[u8], peer_stream: Option<&str>) -> Result<Option<Frame>> {
    let mut reader = Reader::from_reader(bytes);
    let mut depth = 0usize;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if depth == 0 && e.local_name().as_ref() == "stream" {
                    return Ok(Some(Frame::Element(reader.buffer_position() as usize)));
                }
                depth += 1;
                ensure!(depth <= 16, "XML depth");
            }
            Ok(Event::Empty(_)) if depth == 0 => {
                return Ok(Some(Frame::Element(reader.buffer_position() as usize)))
            }
            Ok(Event::End(_)) => {
                depth = depth.checked_sub(1).context("stream end")?;
                if depth == 0 {
                    return Ok(Some(Frame::Element(reader.buffer_position() as usize)));
                }
            }
            Ok(Event::DocType(_)) => bail!("DOCTYPE forbidden"),
            Ok(Event::Eof) => return Ok(None),
            // The stream's opening tag was consumed separately; only its own end tag can close it.
            Err(quick_xml::Error::IllFormed(IllFormedError::UnmatchedEndTag(name)))
                if peer_stream == Some(name.as_str()) =>
            {
                return Ok(Some(Frame::Closed))
            }
            // Before `<` or another `&`, the reader stops at that delimiter, not at the buffer end.
            Err(quick_xml::Error::IllFormed(IllFormedError::UnclosedReference))
                if reader.buffer_position() == bytes.len() as u64 =>
            {
                return Ok(None)
            }
            Err(
                error @ quick_xml::Error::Syntax(
                    SyntaxError::InvalidBangMarkup
                    | SyntaxError::UnclosedComment
                    | SyntaxError::UnclosedCData
                    | SyntaxError::UnclosedDoctype,
                ),
            ) => {
                // The slice reader reports some invalid declaration openers as incomplete.
                let tail = &bytes[reader.error_position() as usize..];
                if [b"<!--".as_slice(), b"<![CDATA["]
                    .into_iter()
                    .any(|prefix| prefix.starts_with(tail) || tail.starts_with(prefix))
                    || (tail.len() < b"<!DOCTYPE".len() && b"<!DOCTYPE".starts_with(tail))
                {
                    return Ok(None);
                }
                return Err(error.into());
            }
            Err(quick_xml::Error::Syntax(_)) => return Ok(None),
            // A read may stop inside a UTF-8 character; invalid complete bytes remain errors.
            Err(quick_xml::Error::Encoding(EncodingError::Utf8(_))) if matches!(std::str::from_utf8(bytes), Err(e) if e.error_len().is_none()) => {
                return Ok(None)
            }
            Err(e) => return Err(e.into()),
            _ => {}
        }
    }
}
fn esc(s: &str) -> String {
    quick_xml::escape::escape(s).into_owned()
}
/// The session was refused because the account's floor or policy generation was not met,
/// as distinct from a network or credential failure.
#[derive(Debug)]
pub struct PolicyRefused;
/// This build's crypto provider cannot offer anything the account's floor allows, so nothing was
/// sent; the server was never asked and is not at fault.
#[derive(Debug)]
pub struct PolicyUnsupported;
impl std::fmt::Display for PolicyUnsupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("this device cannot offer the minimum connection level")
    }
}
impl std::error::Error for PolicyUnsupported {}
/// True when the helper's certificate verifier rejected the server's certificate, which no minimum level or
/// network retry changes.
pub fn is_untrusted(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        let rejected = |e: &rustls::Error| match e {
            rustls::Error::InvalidCertificate(_) => true,
            rustls::Error::General(message) => {
                message.starts_with(tls_trust_policy::certificate_pin::CHANGED_MARKER)
            }
            _ => false,
        };
        cause.downcast_ref::<rustls::Error>().is_some_and(rejected)
            || cause
                .downcast_ref::<std::io::Error>()
                .and_then(|io| io.get_ref())
                .and_then(|inner| inner.downcast_ref::<rustls::Error>())
                .is_some_and(rejected)
    })
}
/// The caller's policy generation changed before authentication began.
#[derive(Debug)]
pub struct PolicyRetired;
impl std::fmt::Display for PolicyRetired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("connection policy changed before sign-in")
    }
}
impl std::error::Error for PolicyRetired {}
impl std::fmt::Display for PolicyRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("minimum connection level was not met")
    }
}
impl std::error::Error for PolicyRefused {}
/// Runs one write only while the gate admits it; without a gate the attempt is ungated.
fn admitted(r: &Request, write: impl FnOnce() -> Result<()>) -> Result<()> {
    let Some(gate) = r.gate.as_ref() else {
        return write();
    };
    let (mut write, mut outcome) = (Some(write), None);
    let ran = gate(&mut || outcome = write.take().map(|write| write()));
    ensure!(ran, PolicyRetired);
    outcome.context("gated write did not run")?
}
#[derive(Debug)]
pub(crate) struct UnknownFloor;
impl std::fmt::Display for UnknownFloor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("minimum connection level is not supported")
    }
}
impl std::error::Error for UnknownFloor {}

fn minimum(r: &Request) -> Result<Minimum> {
    let floor = Minimum::from_level(r.minimum).context(UnknownFloor)?;
    if floor == Minimum::Level3
        && r.hybrid_policy != Some(tls_trust_policy::rustls_offer::MOBILE_HYBRID_POLICY_VERSION)
    {
        return Err(PolicyUnsupported.into());
    }
    Ok(floor)
}
/// Whether this device's crypto provider can offer the floor at all, asked before any network
/// work. An unknown level is refused like one that cannot be offered.
pub fn supports_minimum(level: u8) -> Result<()> {
    let (provider, versions) = offer(Minimum::from_level(level).ok_or(PolicyUnsupported)?)?;
    rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&versions)
        .map(drop)
        .context(PolicyUnsupported)
}
fn offer(floor: Minimum) -> Result<tls_trust_policy::rustls_offer::Offer> {
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    tls_trust_policy::rustls_offer::mobile(provider, floor, cfg!(feature = "level3-qualified"))
        .ok_or_else(|| PolicyUnsupported.into())
}
fn preview_certificate_name(domain: &str) -> Result<String> {
    let encoded = idna::domain_to_ascii(domain)?;
    tls_trust_policy::certificate_pin::certificate_name(&encoded)
        .map(str::to_owned)
        .context("invalid preview certificate name")
}

fn config(r: &Request, floor: Minimum) -> Result<rustls::ClientConfig> {
    let (provider, versions) = offer(floor)?;
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[cfg(feature = "synthetic-lab")]
    roots.add(rustls::pki_types::CertificateDer::from(
        B64.decode(&r.root_b64)?,
    ))?;
    // Unit tests trust their own synthetic CA so a loopback server can complete a real handshake.
    #[cfg(test)]
    roots
        .add(
            <rustls::pki_types::CertificateDer as rustls::pki_types::pem::PemObject>::from_pem_slice(
                include_bytes!("../tests/fixtures/ca.pem"),
            )
            .unwrap(),
        )
        .unwrap();
    let provider = Arc::new(provider);
    let builder = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&versions)?;
    let mut config = if let Some(pin) = &r.trusted_fingerprint {
        use tls_trust_policy::certificate_pin::PinnedVerifier;
        let (_, account_domain) = r
            .account
            .rsplit_once('@')
            .context("invalid pinned account")?;
        let account_name = preview_certificate_name(account_domain)?;
        ensure!(
            preview_certificate_name(&r.domain)? == account_name
                && r.endpoints
                    .iter()
                    .all(|endpoint| preview_certificate_name(&endpoint.tls_name).is_ok_and(|name| name == account_name)),
            "certificate pin does not match preview account identity"
        );
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(PinnedVerifier::new(
                provider,
                pin.clone(),
                Default::default(),
            )))
            .with_no_client_auth()
    } else {
        builder.with_root_certificates(roots).with_no_client_auth()
    };
    if floor != Minimum::None || r.trusted_fingerprint.is_some() {
        config.enable_early_data = false;
        config.resumption = rustls::client::Resumption::disabled();
    }
    Ok(config)
}
/// Completes the handshake and checks the measured result, so no XMPP stream header
/// or credential crosses a socket below the account's floor.
fn enforce(
    tls: &mut rustls::StreamOwned<rustls::ClientConnection, TcpStream>,
    floor: Minimum,
    pinned: bool,
) -> Result<()> {
    if floor == Minimum::None && !pinned {
        return Ok(());
    }
    while tls.conn.is_handshaking() {
        if let Err(error) = tls.conn.complete_io(&mut tls.sock) {
            // A server that cannot meet the offer is a policy outcome; network errors stay network errors.
            let incompatible = error
                .get_ref()
                .and_then(|inner| inner.downcast_ref::<rustls::Error>())
                .is_some_and(|e| {
                    matches!(
                        e,
                        rustls::Error::PeerIncompatible(_)
                            | rustls::Error::AlertReceived(
                                rustls::AlertDescription::HandshakeFailure
                                    | rustls::AlertDescription::ProtocolVersion
                                    | rustls::AlertDescription::InsufficientSecurity
                            )
                    )
                });
            return Err(if incompatible {
                PolicyRefused.into()
            } else {
                error.into()
            });
        }
    }
    let evidence = Evidence {
        encrypted: true,
        identity: if pinned {
            Identity::Pinned
        } else {
            Identity::Verified
        },
        version: tls.conn.protocol_version().map(u16::from),
        group: tls
            .conn
            .negotiated_key_exchange_group()
            .map(|g| g.name().into()),
        suite: tls.conn.negotiated_cipher_suite().map(|s| s.suite().into()),
    };
    ensure!(floor.accepts(classify(evidence).status), PolicyRefused);
    Ok(())
}
/// Fetches the archive window; a FAST token issued while signing in is left in `issued`
/// whatever the outcome, since the server has already rotated it.
pub(crate) fn fetch(
    r: &Request,
    end: Instant,
    cancelled: Arc<AtomicBool>,
    issued: &mut Option<FastToken>,
) -> Result<Batch> {
    each_endpoint(r, end, cancelled, Purpose::Session, issued, |x, r| {
        let result = fetch_settled(x, r);
        if result
            .as_ref()
            .is_err_and(|error| error.is::<StreamLimit>())
        {
            result.context(Reason::WireSize)
        } else {
            Reason::ResponseFailed.tag(result)
        }
    })
}
/// Signs in with the password only and returns the FAST token the server issues for the
/// extension's user agent.
pub(crate) fn provision(
    r: &Request,
    end: Instant,
    cancelled: Arc<AtomicBool>,
) -> Result<FastToken> {
    ensure!(
        !r.password.is_empty() && r.fast_token.is_empty(),
        "provision config"
    );
    let mut issued = None;
    each_endpoint(r, end, cancelled, Purpose::Session, &mut issued, |_, _| {
        Ok(())
    })?;
    issued.context("no token issued")
}
/// Has the server drop the extension's FAST token; it issues no successor (XEP-0484 §6).
pub(crate) fn invalidate(r: &Request, end: Instant, cancelled: Arc<AtomicBool>) -> Result<()> {
    ensure!(
        r.password.is_empty() && !r.fast_token.is_empty(),
        "invalidate config"
    );
    each_endpoint(r, end, cancelled, Purpose::Invalidate, &mut None, |_, _| {
        Ok(())
    })
}
fn each_endpoint<T>(
    r: &Request,
    end: Instant,
    cancelled: Arc<AtomicBool>,
    purpose: Purpose,
    issued: &mut Option<FastToken>,
    then: fn(&mut Xmpp, &Request) -> Result<T>,
) -> Result<T> {
    ensure!(
        !r.endpoints.is_empty()
            && r.endpoints.len() <= 8
            && r.password.len() <= 4096
            && r.user_agent_id.len() <= 64,
        Reason::InvalidRequest
    );
    let floor = minimum(r)?;
    // Built before any socket exists: a provider that cannot offer the floor is this device's
    // limit, reported as such, and never mistaken for a server or network outcome.
    let tls = Arc::new(Reason::NegotiationFailed.tag(config(r, floor))?);
    let wire = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    // Endpoints offering FAST come first, so a stored token is used and renewed; a session
    // falls back to the plain sign-in only when no endpoint offers FAST (XEP-0484).
    let mut last = None;
    let mut policy_refused = false;
    let mut budget_expired = false;
    let mut untrusted: Option<anyhow::Error> = None;
    for fast_only in [true, false] {
        if !fast_only
            && (purpose != Purpose::Session
                || !last
                    .as_ref()
                    .is_some_and(|e: &anyhow::Error| e.is::<FastUnavailable>()))
        {
            break;
        }
        let mut fast_unavailable = false;
        for endpoint in &r.endpoints {
            ensure!(
                Instant::now() < end && !cancelled.load(Ordering::Relaxed),
                Reason::BudgetExpired
            );
            match on_endpoint(
                r,
                endpoint,
                end,
                cancelled.clone(),
                wire.clone(),
                (purpose, fast_only, &mut *issued),
                (floor, &tls),
                then,
            ) {
                Ok(value) => return Ok(value),
                // Authentication refusals and definitive archive failures end the attempt, not just this route.
                Err(e)
                    if e.is::<ArchiveUnavailable>()
                        || e.is::<Refused>()
                        || e.is::<FastReplyRejected>() =>
                {
                    return Err(e)
                }
                // Every address leads to the same archive, which would reach the same bound again.
                Err(e)
                    if e.downcast_ref::<Reason>()
                        .is_some_and(|reason| reason.bounds_archive()) =>
                {
                    return Err(e)
                }
                // The gate retires the whole attempt; another endpoint must not continue it.
                Err(e) if e.is::<PolicyRetired>() => return Err(e),
                // The provider is the same for every endpoint, so no other one can succeed.
                Err(e) if e.is::<PolicyUnsupported>() => return Err(e),
                // A pinned identity rejection cannot become a preview through another route.
                Err(e) if r.trusted_fingerprint.is_some() && is_untrusted(&e) => return Err(e),
                Err(e) if is_untrusted(&e) => untrusted = Some(e),
                Err(e) => {
                    policy_refused |= e.is::<PolicyRefused>();
                    budget_expired |=
                        matches!(e.downcast_ref::<Reason>(), Some(Reason::BudgetExpired));
                    fast_unavailable |= e.is::<FastUnavailable>();
                    last = Some(e);
                }
            }
        }
        if fast_unavailable {
            last = Some(FastUnavailable.into());
        }
    }
    // Keep the existing error precedence for callers that manage credentials. For preview
    // telemetry, an observed overall deadline explains why the remaining routes stopped.
    let outcome = if policy_refused {
        Err(PolicyRefused.into())
    } else if let Some(error) = untrusted {
        Err(error)
    } else {
        Err(last.context("no endpoint")?)
    };
    if budget_expired {
        outcome.context(Reason::BudgetExpired)
    } else {
        outcome
    }
}
fn on_endpoint<T>(
    r: &Request,
    endpoint: &Endpoint,
    end: Instant,
    cancelled: Arc<AtomicBool>,
    wire: Arc<std::sync::atomic::AtomicUsize>,
    (purpose, fast_only, issued): (Purpose, bool, &mut Option<FastToken>),
    (floor, tls): (Minimum, &Arc<rustls::ClientConfig>),
    then: fn(&mut Xmpp, &Request) -> Result<T>,
) -> Result<T> {
    let address: SocketAddr = endpoint.address.parse().context(Reason::InvalidRequest)?;
    #[cfg(feature = "synthetic-lab")]
    ensure!(address.ip().is_loopback(), "laboratory loopback only");
    let remaining = end
        .checked_duration_since(Instant::now())
        .context(Reason::BudgetExpired)?
        .min(Duration::from_secs(2));
    let socket = Reason::ConnectionFailed.tag(socket_result(
        end,
        TcpStream::connect_timeout(&address, remaining),
    ))?;
    socket.set_nodelay(true)?;
    let _deadline = Deadline::new(&socket, end, cancelled.clone())?;
    let mut x = Xmpp {
        transport: Transport::Plain(socket),
        end,
        pending: Vec::new(),
        peer_stream: None,
        received: 0,
        wire,
    };
    let opening = format!(
        "<stream:stream xmlns='jabber:client' xmlns:stream='{STREAM}' to='{}' version='1.0'>",
        esc(&r.domain.to_lowercase())
    );
    if !endpoint.direct_tls {
        Reason::NegotiationFailed.tag((|| {
            x.send(&opening)?;
            let features = x.features()?;
            // A reachable server that offers no upgrade cannot meet a numbered floor; that is a policy outcome.
            if features
                .child("starttls", "urn:ietf:params:xml:ns:xmpp-tls")
                .is_none()
            {
                if floor != Minimum::None {
                    return Err(PolicyRefused.into());
                }
                bail!("STARTTLS required");
            }
            x.send("<starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>")?;
            let proceed = stanza(&x.next()?)?;
            if floor != Minimum::None
                && proceed.name == "failure"
                && proceed.ns == "urn:ietf:params:xml:ns:xmpp-tls"
            {
                return Err(PolicyRefused.into());
            }
            ensure!(
                proceed.name == "proceed"
                    && proceed.ns == "urn:ietf:params:xml:ns:xmpp-tls"
                    && x.pending.iter().all(u8::is_ascii_whitespace),
                "STARTTLS rejected"
            );
            x.pending.clear();
            Ok(())
        })())?;
    }
    let Transport::Plain(socket) = x.transport else {
        unreachable!()
    };
    let name = match r.trusted_fingerprint {
        Some(_) => {
            preview_certificate_name(&endpoint.tls_name).context(Reason::NegotiationFailed)?
        }
        None => endpoint.tls_name.clone(),
    };
    let name = rustls::pki_types::ServerName::try_from(name).context(Reason::NegotiationFailed)?;
    let connection =
        rustls::ClientConnection::new(tls.clone(), name).context(Reason::NegotiationFailed)?;
    let mut tls = rustls::StreamOwned::new(connection, socket);
    let handshake = enforce(&mut tls, floor, r.trusted_fingerprint.is_some());
    if Instant::now() >= end && handshake.as_ref().is_err_and(|e| e.is::<std::io::Error>()) {
        Reason::BudgetExpired.tag(handshake)?;
    } else {
        Reason::NegotiationFailed.tag(handshake)?;
    }
    // The account's policy can change while this socket was being set up, so an attempt already
    // retired stops here. The check is not atomic with the header write below, which carries no
    // credential; each credential write is admitted and written under the gate.
    ensure!(!cancelled.load(Ordering::Relaxed), PolicyRetired);
    admitted(r, || Ok(()))?;
    x.transport = Transport::Tls(Box::new(tls));
    // ejabberd offers SASL2 only on a stream that names its sender; that is sent under TLS only (RFC 6120 §4.7.1).
    let secured = opening.replacen(
        " version=",
        &format!(" from='{}' version=", esc(&r.wire_account())),
        1,
    );
    // With no floor or pin, the first secured write also drives the TLS handshake.
    let first_write = x.send(&secured);
    let tls_error = first_write.as_ref().is_err_and(|e| {
        e.downcast_ref::<std::io::Error>()
            .and_then(|io| io.get_ref())
            .is_some_and(|inner| inner.is::<rustls::Error>())
    });
    let negotiating = matches!(&x.transport, Transport::Tls(tls) if tls.conn.is_handshaking());
    let phase = if tls_error || negotiating {
        Reason::NegotiationFailed
    } else {
        Reason::ExchangeFailed
    };
    phase.tag(first_write)?;
    let features = Reason::ExchangeFailed.tag(x.features())?;
    Reason::ExchangeFailed.tag(sasl::sign_in(
        &mut x,
        r,
        &features,
        &secured,
        (purpose, fast_only),
        issued,
    ))?;
    then(&mut x, r)
}
/// Delays before re-querying an archive that holds nothing new yet.
const SETTLE_DELAYS: [Duration; 3] = [
    Duration::from_millis(600),
    Duration::from_millis(1000),
    Duration::from_millis(1600),
];
/// Time a re-query must leave for decryption and delivery before the deadline.
const SETTLE_RESERVE: Duration = Duration::from_millis(1500);
/// How far before the window end an unhandled entry counts as the pushed message.
/// The window ends a few seconds past the push, so this spans that slack too.
const SETTLE_RECENT_SECS: i64 = 25;
/// A server can send the push before its archive write commits, so a query made
/// right away misses the pushed message. Re-query until an unhandled entry from
/// just before the push appears; older unhandled entries do not stand in for it.
fn fetch_settled(x: &mut Xmpp, r: &Request) -> Result<Batch> {
    let recent = chrono::DateTime::parse_from_rfc3339(&r.window_end)
        .context(Reason::InvalidRequest)?
        - chrono::Duration::seconds(SETTLE_RECENT_SECS);
    let mut batch = fetch_pages(x, r)?;
    for delay in SETTLE_DELAYS {
        let settled = batch
            .entries
            .iter()
            .any(|e| e.stamp >= recent && !r.known_ids.contains(&e.uid));
        if settled || Instant::now() + delay + SETTLE_RESERVE > x.end {
            break;
        }
        std::thread::sleep(delay);
        batch = fetch_pages(x, r)?;
    }
    Ok(batch)
}
pub(crate) struct Archived {
    pub uid: String,
    pub id: String,
    pub origin_id: Option<String>,
    pub replace: Option<String>,
    pub cipher: Option<Vec<u8>>,
    pub plaintext: Option<String>,
    pub stamp: chrono::DateTime<chrono::FixedOffset>,
}
/// The account's server answered the archive query with a definitive refusal:
/// it has no XEP-0313 archive to fetch from.
#[derive(Debug)]
pub(crate) struct ArchiveUnavailable;
impl std::fmt::Display for ArchiveUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("archive unavailable")
    }
}
impl std::error::Error for ArchiveUnavailable {}
fn archive_missing(iq: &Node) -> bool {
    iq.child("error", CLIENT).is_some_and(|error| {
        error.children.iter().any(|c| {
            c.ns == "urn:ietf:params:xml:ns:xmpp-stanzas"
                && matches!(
                    c.name.as_str(),
                    "feature-not-implemented" | "service-unavailable"
                )
        })
    })
}
pub(crate) struct Batch {
    /// Every entry of the window from the oldest one here to the newest, in archive order. So an
    /// edit or a retraction that follows an entry is always here with it.
    pub entries: Vec<Archived>,
    /// The bound that left older entries out, if one did.
    pub stopped: Option<Reason>,
}
/// Unhandled entries one lookup decrypts and classifies.
const UNHANDLED_LIMIT: usize = 20;
fn fetch_pages(x: &mut Xmpp, r: &Request) -> Result<Batch> {
    let start =
        chrono::DateTime::parse_from_rfc3339(&r.window_start).context(Reason::InvalidRequest)?;
    let end =
        chrono::DateTime::parse_from_rfc3339(&r.window_end).context(Reason::InvalidRequest)?;
    ensure!(
        start <= end && end.signed_duration_since(start).num_seconds() <= 72 * 3600,
        Reason::InvalidRequest
    );
    let mut before = String::new();
    let mut newest_first = Vec::new();
    let mut identities = std::collections::HashSet::new();
    let mut unhandled = 0;
    ensure!(
        r.known_ids.len() <= 4096
            && r.known_ids.iter().all(|id| xml::valid_id(id))
            && serde_json::to_vec(&r.known_ids)?.len() <= 256 * 1024,
        Reason::InvalidRequest
    );
    let known: std::collections::HashSet<_> = r.known_ids.iter().collect();
    for page in 0..5 {
        let id = format!("nse-mam-{page}");
        let query = format!("nse-preview-{page}");
        x.send(&format!("<iq type='set' id='{id}' to='{}'><query xmlns='urn:xmpp:mam:2' queryid='{query}'><x xmlns='jabber:x:data' type='submit'><field var='FORM_TYPE' type='hidden'><value>urn:xmpp:mam:2</value></field><field var='with'><value>{}</value></field><field var='start'><value>{}</value></field><field var='end'><value>{}</value></field></x><set xmlns='http://jabber.org/protocol/rsm'><max>20</max><before>{}</before></set></query></iq>", esc(&r.wire_account()), esc(&r.sender), esc(&r.window_start), esc(&r.window_end), esc(&before)))?;
        let mut entries = Vec::new();
        let mut scanned = 0;
        let mut finished = None;
        // Results, stream chatter and unexpected stanzas all consume this bound.
        for _ in 0..40 {
            let node = stanza(&x.next()?)?;
            if node.name == "iq" && node.ns == CLIENT && node.attr("id") == id {
                if node.attr("type") == "error" && archive_from(&node, r) && archive_missing(&node)
                {
                    return Err(ArchiveUnavailable.into());
                }
                ensure!(
                    node.attr("type") == "result" && archive_from(&node, r),
                    "MAM error/authority"
                );
                let fin = node.child("fin", "urn:xmpp:mam:2").context("MAM fin")?;
                let complete = matches!(fin.attr("complete"), "true" | "1");
                let first = fin
                    .child("set", "http://jabber.org/protocol/rsm")
                    .and_then(|set| set.child("first", "http://jabber.org/protocol/rsm"))
                    .map(|v| v.text.clone())
                    .unwrap_or_default();
                finished = Some((complete, first));
                break;
            }
            if node.child("result", "urn:xmpp:mam:2").is_some() {
                scanned += 1;
                ensure!(scanned <= 20, Reason::PageSize);
            }
            if let Some(entry) = archived_ox(&node, r, &query)? {
                ensure!(
                    identities.insert(entry.uid.clone()),
                    "repeated archive identity"
                );
                entries.push(entry);
            }
        }
        let (complete, first) = finished.context(Reason::StanzaCount)?;
        // Pages go back in time. The pushed message is among the newest entries, so a long
        // conversation leaves out its oldest ones instead of ending the lookup.
        let mut left_out = !complete;
        for entry in entries.into_iter().rev() {
            if unhandled == UNHANDLED_LIMIT {
                left_out = true;
                break;
            }
            if !known.contains(&entry.uid) {
                unhandled += 1;
            }
            newest_first.push(entry);
        }
        if complete || unhandled == UNHANDLED_LIMIT {
            newest_first.reverse();
            return Ok(Batch {
                entries: newest_first,
                stopped: left_out.then_some(Reason::UnhandledCount),
            });
        }
        ensure!(
            xml::valid_id(&first) && first != before && scanned > 0,
            Reason::CursorStalled
        );
        before = first;
    }
    newest_first.reverse();
    Ok(Batch {
        entries: newest_first,
        stopped: Some(Reason::PageCount),
    })
}
fn archive_from(node: &Node, r: &Request) -> bool {
    // The query is addressed to this account's personal archive. A different
    // archive cannot supply client_ids for this ledger (XEP-0313 / XEP-0359).
    node.attr("from").is_empty() || same_bare_jid(node.attr("from"), &r.account)
}
/// Namespaces that make a body an encryption fallback (including XEP-0380) or a
/// mutation of another message, rather than the message's own content. A XEP-0428
/// fallback marker alone is not one: replies use it for their quote, and every
/// mutation that carries a fallback body also carries its own element.
const CONTENT_MARKERS: &[&str] = &[
    "urn:xmpp:openpgp:0",
    "eu.siacs.conversations.axolotl",
    "urn:xmpp:omemo:2",
    "jabber:x:encrypted",
    "urn:xmpp:eme:0",
    "urn:xmpp:message-retract:0",
    "urn:xmpp:message-retract:1",
    "urn:xmpp:message-moderate:0",
    "urn:xmpp:message-moderate:1",
    "urn:xmpp:fasten:0",
    "urn:xmpp:reactions:0",
    "urn:xmpp:message-correct:0",
];
fn archived_ox(node: &Node, r: &Request, query: &str) -> Result<Option<Archived>> {
    if node.name != "message" || node.ns != CLIENT {
        return Ok(None);
    }
    let Some(result) = node.child("result", "urn:xmpp:mam:2") else {
        return Ok(None);
    };
    ensure!(
        result.attr("queryid") == query && xml::valid_id(result.attr("id")),
        "MAM query"
    );
    ensure!(archive_from(node, r), "archive sender");
    let forwarded = result
        .child("forwarded", "urn:xmpp:forward:0")
        .context("forwarded message")?;
    let delay = forwarded
        .child("delay", "urn:xmpp:delay")
        .context("archive eligibility time")?;
    let stamp = chrono::DateTime::parse_from_rfc3339(delay.attr("stamp"))?;
    ensure!(
        stamp >= chrono::DateTime::parse_from_rfc3339(&r.window_start)?
            && stamp <= chrono::DateTime::parse_from_rfc3339(&r.window_end)?,
        "outside eligibility window"
    );
    let message = forwarded
        .child("message", CLIENT)
        .context("archived message")?;
    let sender = message.attr("from").split('/').next().unwrap_or("");
    let recipient = message.attr("to").split('/').next().unwrap_or("");
    if same_bare_jid(sender, &r.account) && recipient == r.sender {
        return Ok(None);
    }
    ensure!(
        sender == r.sender
            && same_bare_jid(recipient, &r.account)
            && matches!(message.attr("type"), "" | "chat" | "normal"),
        "message participants"
    );
    let id = message.attr("id").to_owned();
    let origin_id = message
        .children
        .iter()
        .find(|child| {
            child.ns == "urn:xmpp:sid:0"
                && child.name == "origin-id"
                && xml::valid_id(child.attr("id"))
        })
        .map(|child| child.attr("id").to_owned());
    let replacements: Vec<_> = message
        .children
        .iter()
        .filter(|c| c.name == "replace")
        .collect();
    ensure!(
        replacements.len() <= 1
            && replacements
                .iter()
                .all(|c| c.ns == "urn:xmpp:message-correct:0"
                    && c.children.is_empty()
                    && xml::valid_id(c.attr("id"))),
        "outer correction"
    );
    let replace = replacements.first().map(|c| c.attr("id").into());
    let cipher = if let Some(ox) = message.child("openpgp", "urn:xmpp:openpgp:0") {
        ensure!(
            message
                .children
                .iter()
                .filter(|c| c.name == "openpgp" && c.ns == ox.ns)
                .count()
                == 1
                && ox.children.is_empty()
                && ox.text.len() <= LIMIT * 4 / 3 + 4,
            "OX size"
        );
        Some(B64.decode(ox.text.trim())?)
    } else {
        None
    };
    let marked = message
        .children
        .iter()
        .any(|c| CONTENT_MARKERS.contains(&c.ns.as_str()));
    let plaintext = message
        .child("body", CLIENT)
        .map(|body| body.text.as_str())
        .filter(|body| {
            cipher.is_none() && !marked && !body.trim().is_empty() && body.len() <= LIMIT
        })
        .map(xml::plaintext_preview);
    Ok(Some(Archived {
        uid: crate::identity::personal_archive_id(
            Some(result.attr("id")),
            None,
            None,
            &r.wire_account(),
        )
        .into(),
        id,
        origin_id,
        replace,
        cipher,
        plaintext,
        stamp,
    }))
}

#[cfg(test)]
#[path = "xmpp/openssl_fixture.rs"]
mod openssl_fixture;

#[cfg(test)]
mod tests {
    use super::*;
    fn request() -> Request {
        let mut json = serde_json::json!({"account":"bob@nse.invalid", "domain":"nse.invalid", "password":"synthetic", "endpoints":[], "sender":"alice@nse.invalid", "secret_b64":"", "peers":{}, "opt_in":true,"window_start":"2026-10-10T00:00:00Z","window_end":"2026-10-10T01:00:00Z"});
        #[cfg(feature = "synthetic-lab")]
        {
            json["root_b64"] = serde_json::Value::String(String::new());
        }
        #[cfg(not(feature = "synthetic-lab"))]
        let _ = &mut json;
        serde_json::from_value(json).unwrap()
    }
    // FLM-28: probe the extension's real bundled-root configuration.
    #[test]
    #[ignore = "public network probe; run explicitly for TLS security updates"]
    fn emudhra_live_notification_connector() {
        for host in [
            "dv-g3b-emudhra.we-have-a-problem.com",
            "dv-g3b-aaa-emudhra.we-have-a-problem.com",
            "demo.fluux.io",
        ] {
            let socket = std::net::TcpStream::connect((host, 443)).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(15)))
                .unwrap();
            socket
                .set_write_timeout(Some(Duration::from_secs(15)))
                .unwrap();
            let connection = rustls::ClientConnection::new(
                Arc::new(config(&request(), Minimum::None).unwrap()),
                rustls::pki_types::ServerName::try_from(host)
                    .unwrap()
                    .to_owned(),
            )
            .unwrap();
            let mut tls = rustls::StreamOwned::new(connection, socket);
            let result = tls.conn.complete_io(&mut tls.sock);
            if host == "demo.fluux.io" {
                assert!(result.is_ok(), "{host}: {result:?}");
                println!("{host}: legitimate notification TLS handshake accepted");
            } else {
                let error = result.unwrap_err().to_string();
                println!("{host}: {error}");
                assert!(error.contains("CertDistrusted"), "{host}: {error}");
            }
        }
    }

    pub(super) fn with_minimum(minimum: u8) -> Request {
        Request {
            minimum,
            hybrid_policy: (minimum == 3)
                .then_some(tls_trust_policy::rustls_offer::MOBILE_HYBRID_POLICY_VERSION),
            ..request()
        }
    }
    fn words(bytes: &[u8]) -> Vec<u16> {
        bytes
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect()
    }
    // The approved shared policy decides the extension's offer; the ClientHello rustls
    // emits is read back rather than trusting the adapter's own configuration.
    #[test]
    fn numbered_offers_contain_only_policy_options() {
        let last = if cfg!(feature = "level3-qualified") { 3 } else { 2 };
        for level in 1..=last {
            let floor = minimum(&with_minimum(level)).unwrap();
            let mut connection = rustls::ClientConnection::new(
                Arc::new(config(&with_minimum(level), floor).unwrap()),
                rustls::pki_types::ServerName::try_from("nse.invalid").unwrap(),
            )
            .unwrap();
            let mut wire = Vec::new();
            connection.write_tls(&mut wire).unwrap();
            let mut offset = 5 + 4 + 2 + 32;
            offset += 1 + wire[offset] as usize;
            let size = u16::from_be_bytes([wire[offset], wire[offset + 1]]) as usize;
            offset += 2;
            let suites: Vec<_> = words(&wire[offset..offset + size])
                .into_iter()
                // RFC 5746 SCSV signals secure renegotiation; it is not a cipher.
                .filter(|s| *s != u16::from(rustls::CipherSuite::TLS_EMPTY_RENEGOTIATION_INFO_SCSV))
                .collect();
            offset += size;
            offset += 1 + wire[offset] as usize;
            let end = offset + 2 + u16::from_be_bytes([wire[offset], wire[offset + 1]]) as usize;
            offset += 2;
            let (mut versions, mut groups) = (vec![], vec![]);
            while offset < end {
                let kind = u16::from_be_bytes([wire[offset], wire[offset + 1]]);
                let len = u16::from_be_bytes([wire[offset + 2], wire[offset + 3]]) as usize;
                offset += 4;
                match kind {
                    43 => versions = words(&wire[offset + 1..offset + len]),
                    10 => groups = words(&wire[offset + 2..offset + len]),
                    _ => {}
                }
                offset += len;
            }
            assert!(!versions.is_empty() && !groups.is_empty() && !suites.is_empty());
            assert!(versions.iter().all(|v| floor.allows_version(*v)));
            assert!(groups
                .iter()
                .all(|g| versions.iter().any(|v| floor.allows_group(*v, *g))));
            assert!(suites
                .iter()
                .all(|s| versions.iter().any(|v| floor.allows_suite(*v, *s))));
            assert_eq!(versions.contains(&0x0303), level == 1);
            if level == 3 {
                assert_eq!(groups, tls_trust_policy::HYBRID_GROUPS);
            }
        }
    }

    fn floor(level: u8) -> Minimum {
        Minimum::from_level(level).unwrap()
    }
    fn sentinel(level: u8) -> Request {
        Request {
            endpoints: vec![Endpoint {
                address: "127.0.0.1:9".into(),
                tls_name: "nse.invalid".into(),
                direct_tls: true,
            }],
            ..with_minimum(level)
        }
    }

    // The approved plan keeps Level 3 unavailable where the provider has no hybrid group,
    // and an unknown stored value must refuse the session, never become No minimum.
    #[test]
    fn unsupported_floors_refuse_the_session() {
        // The same capability is required by the app before lookup and by the helper's config.
        assert_eq!(supports_minimum(3).is_ok(), cfg!(feature = "level3-qualified"));
        assert_eq!(
            config(&with_minimum(3), floor(3)).is_ok(),
            cfg!(feature = "level3-qualified")
        );
        assert!(config(&with_minimum(0), floor(0)).is_ok());
        assert!(supports_minimum(4).unwrap_err().is::<PolicyUnsupported>());
        assert!(supports_minimum(1).is_ok() && supports_minimum(0).is_ok());
        // A valid endpoint is present, so only the floor can make this fail.
        let session = each_endpoint(
            &sentinel(9),
            Instant::now() + Duration::from_secs(1),
            Arc::new(AtomicBool::new(false)),
            sasl::Purpose::Session,
            &mut None,
            |_, _| Ok(()),
        );
        let error = session.unwrap_err();
        assert_eq!(
            error.to_string(),
            "minimum connection level is not supported"
        );
        assert!(matches!(
            Reason::failure(&error, false),
            Reason::PolicyUnsupported
        ));
    }

    // A device whose provider cannot offer the floor reports that before it touches the network,
    // so an unsupported floor is never mistaken for a server's refusal or an unreachable server.
    #[test]
    fn an_unsupported_floor_is_reported_before_any_connection() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut policies = vec![None, Some(0)];
        if !cfg!(feature = "level3-qualified") {
            policies.push(with_minimum(3).hybrid_policy);
        }
        for hybrid_policy in policies {
            let request = Request {
                hybrid_policy,
                endpoints: vec![Endpoint {
                    address: listener.local_addr().unwrap().to_string(),
                    tls_name: "nse.invalid".into(),
                    direct_tls: true,
                }],
                ..with_minimum(3)
            };
            let error = each_endpoint(
                &request,
                Instant::now() + Duration::from_secs(1),
                Arc::new(AtomicBool::new(false)),
                sasl::Purpose::Session,
                &mut None,
                |_, _| Ok(()),
            )
            .unwrap_err();
            assert!(error.is::<PolicyUnsupported>(), "{error:#}");
            assert_eq!(
                listener.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        }
    }

    const SASL2_FEATURES: &str = "<features xmlns='http://etherx.jabber.org/streams'><authentication xmlns='urn:xmpp:sasl:2'><mechanism>PLAIN</mechanism><inline><bind xmlns='urn:xmpp:bind:0'/><fast xmlns='urn:xmpp:fast:0'><mechanism>HT-SHA-256-NONE</mechanism></fast></inline></authentication></features>";
    const LEGACY_FEATURES: &str = "<features xmlns='http://etherx.jabber.org/streams'><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms></features>";
    const STREAM_OPEN: &str = "<?xml version='1.0'?><stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='nse.invalid' id='s1' version='1.0'>";
    const SASL2_FAILURE: &str = "<failure xmlns='urn:xmpp:sasl:2'><not-authorized xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/></failure>";
    /// What a scripted XMPP server does once TLS completes; `retire` is flipped at the moment
    /// the server would otherwise answer, so the client's gate changes while it is waiting.
    #[derive(Clone)]
    struct Script {
        features: &'static str,
        retire: Option<(Arc<AtomicBool>, Moment)>,
        /// Replies to successive authentication requests.
        verdicts: Vec<&'static str>,
    }
    #[derive(Clone, Copy, PartialEq)]
    enum Moment {
        /// Before the features answer the secured stream header.
        Features,
        /// Before the features of the second connection, once the first was found to lack FAST.
        SecondFeatures,
        /// Before the reply to the first authentication request.
        FirstVerdict,
    }
    /// A certificate-verified loopback server; returns what it read after each handshake.
    fn serve_fixture(
        version: &'static rustls::SupportedProtocolVersion,
    ) -> (SocketAddr, std::thread::JoinHandle<Vec<u8>>) {
        serve_scripted(version, None, 1)
    }
    fn serve_scripted(
        version: &'static rustls::SupportedProtocolVersion,
        script: Option<Script>,
        connections: usize,
    ) -> (SocketAddr, std::thread::JoinHandle<Vec<u8>>) {
        serve_certificate(version, include_bytes!("../tests/fixtures/server.pem"), script, connections)
    }

    fn serve_certificate(
        version: &'static rustls::SupportedProtocolVersion,
        certificate: &[u8],
        script: Option<Script>,
        connections: usize,
    ) -> (SocketAddr, std::thread::JoinHandle<Vec<u8>>) {
        use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
        let chain = vec![CertificateDer::from_pem_slice(certificate).unwrap()];
        let key =
            PrivateKeyDer::from_pem_slice(include_bytes!("../tests/fixtures/server.key")).unwrap();
        let server = Arc::new(
            rustls::ServerConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_protocol_versions(&[version])
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(chain, key)
            .unwrap(),
        );
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let thread = std::thread::spawn(move || {
            let mut all = Vec::new();
            for index in 0..connections {
                if index > 0 {
                    listener.set_nonblocking(true).unwrap();
                    let started = Instant::now();
                    while Instant::now() - started < Duration::from_millis(800) {
                        if let Ok((socket, _)) = listener.accept() {
                            socket.set_nonblocking(false).unwrap();
                            all.extend(talk(index, socket, &server, script.as_ref()));
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    continue;
                }
                let (socket, _) = listener.accept().unwrap();
                all.extend(talk(index, socket, &server, script.as_ref()));
            }
            all
        });
        (address, thread)
    }
    fn talk(
        index: usize,
        socket: TcpStream,
        server: &Arc<rustls::ServerConfig>,
        script: Option<&Script>,
    ) -> Vec<u8> {
        socket
            .set_read_timeout(Some(Duration::from_millis(1500)))
            .unwrap();
        let mut tls = rustls::StreamOwned::new(
            rustls::ServerConnection::new(server.clone()).unwrap(),
            socket,
        );
        let mut seen = Vec::new();
        let mut buffer = [0u8; 1024];
        let (mut headers, mut verdicts) = (0, 0);
        // A failed handshake or a silent client both end in an empty or short read.
        while let Ok(n) = tls.read(&mut buffer) {
            if n == 0 {
                break;
            }
            seen.extend_from_slice(&buffer[..n]);
            let Some(script) = script else { continue };
            let text = String::from_utf8_lossy(&seen).into_owned();
            if text.matches("<stream:stream").count() > headers {
                headers += 1;
                if let Some((flag, moment)) = &script.retire {
                    if *moment == Moment::Features
                        || (*moment == Moment::SecondFeatures && index > 0)
                    {
                        flag.store(true, Ordering::SeqCst);
                    }
                }
                let _ = tls.write_all(format!("{STREAM_OPEN}{}", script.features).as_bytes());
            }
            let sent = text.matches("</authenticate>").count() + text.matches("</auth>").count();
            if sent > verdicts {
                verdicts += 1;
                if let Some((flag, Moment::FirstVerdict)) = &script.retire {
                    flag.store(true, Ordering::SeqCst);
                }
                let Some(reply) = script.verdicts.get(verdicts - 1) else {
                    break;
                };
                let _ = tls.write_all(reply.as_bytes());
            }
        }
        seen
    }
    fn provision_against(
        address: SocketAddr,
        level: u8,
        gate: Option<Gate>,
    ) -> (anyhow::Error, Request) {
        let mut request = Request {
            endpoints: vec![Endpoint {
                address: address.to_string(),
                tls_name: "nse.invalid".into(),
                direct_tls: true,
            }],
            gate,
            ..with_minimum(level)
        };
        request.password = "synthetic".into();
        let result = provision(
            &request,
            Instant::now() + Duration::from_secs(3),
            Arc::new(AtomicBool::new(false)),
        );
        (result.unwrap_err(), request)
    }

    // Positive control: a compliant verified socket does reach the secured stream header,
    // so the refusals below are caused by the policy and not by the fixture.
    #[test]
    fn a_compliant_verified_socket_reaches_the_secured_stream_header() {
        let (address, server) = serve_fixture(&rustls::version::TLS13);
        provision_against(address, 2, None);
        let seen = String::from_utf8_lossy(&server.join().unwrap()).into_owned();
        assert!(
            seen.contains("<stream:stream") && seen.contains("from='bob@nse.invalid'"),
            "{seen}"
        );
    }

    // FLM-1853: snapshot digest kind controls TLS before the helper can send a stream header.
    #[test]
    fn protected_preview_pin_distinguishes_legacy_leaf_and_public_key() {
        let leaf = "afb87d3a58a70a240fb1c6d94893aa8fb76ecfd426cd9907f7676b1fa1b7ad09";
        let issuer = "97812e45ade5ce13331aa3c0a0d84a6423998411b2f82b11d605fe32f8a24722";
        // Independent openssl x509 -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256.
        let key = "spki-sha256:5ec427f0d102e9d7449cf5a9fb1de1c3c0d67e12d372c78e4298e6fa440e71e5";
        let other_key = format!("spki-sha256:{issuer}");
        let original = include_bytes!("../tests/fixtures/server.pem").as_slice();
        let renewal = include_bytes!("../tests/fixtures/server-renewed.pem").as_slice();
        let mut wire = serde_json::to_value(with_minimum(0)).unwrap();
        wire["account"] = "bob@NSE.invalid。".into();
        wire["domain"] = "NSE.invalid。".into();
        wire["endpoints"] = serde_json::json!([{"address":"127.0.0.1:0", "tls_name":"nse.invalid", "direct_tls":true}]);
        for malformed in ["", "spki-sha256:123", "unknown:0123456789", "LEAF-SHA256:123"] {
            wire["trusted_fingerprint"] = malformed.into();
            assert!(serde_json::from_value::<Request>(wire.clone()).is_err());
        }
        // Older helpers only accept a canonical untagged hex digest in this same field.
        assert_eq!(tls_trust_policy::certificate_pin::normalize_fingerprint(key), None);
        for (pin, certificate, permits_stream) in [
            (leaf, original, true), (issuer, original, false), (leaf, renewal, false),
            (key, original, true), (key, renewal, true), (other_key.as_str(), original, false),
        ] {
            wire["trusted_fingerprint"] = pin.into();
            let mut request: Request = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(serde_json::to_value(&request).unwrap()["trusted_fingerprint"], pin);
            config(&request, Minimum::None).expect("preview must use the normalized account name");
            let (address, server) = serve_certificate(&rustls::version::TLS13, certificate, None, 1);
            request.endpoints[0].address = address.to_string();
            let alternate = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            alternate.set_nonblocking(true).unwrap();
            if !permits_stream {
                request.endpoints.push(Endpoint {
                    address: alternate.local_addr().unwrap().to_string(),
                    tls_name: "nse.invalid".into(),
                    direct_tls: true,
                });
            }
            let error = each_endpoint(
                &request,
                Instant::now() + Duration::from_secs(3),
                Arc::new(AtomicBool::new(false)),
                Purpose::Session,
                &mut None,
                |_, _| Ok(()),
            )
            .unwrap_err();
            let seen = server.join().unwrap();
            if permits_stream {
                assert!(String::from_utf8_lossy(&seen).contains("<stream:stream"), "{error:#}");
            } else {
                assert!(is_untrusted(&error), "{error:#}");
                assert!(seen.is_empty());
                assert_eq!(alternate.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
            }
        }
    }

    // The approved plan refuses before any secured header or credential: a server that
    // can only speak TLS 1.2 cannot satisfy a TLS 1.3 floor.
    #[test]
    fn a_below_floor_server_is_a_typed_refusal_before_any_xmpp_byte() {
        let (address, server) = serve_fixture(&rustls::version::TLS12);
        let (error, _) = provision_against(address, 2, None);
        assert!(error.is::<PolicyRefused>(), "{error:#}");
        assert!(server.join().unwrap().is_empty());
    }

    // A certificate the verifier rejects is reported as untrusted, not as an unreachable server
    // or a floor the server could not meet, at any floor.
    #[test]
    fn a_certificate_for_another_name_is_untrusted_not_unreachable() {
        for level in [0, 2] {
            let (address, server) = serve_fixture(&rustls::version::TLS13);
            let request = Request {
                endpoints: vec![Endpoint {
                    address: address.to_string(),
                    tls_name: "other.invalid".into(),
                    direct_tls: true,
                }],
                password: "synthetic".into(),
                ..with_minimum(level)
            };
            let error = provision(
                &request,
                Instant::now() + Duration::from_secs(3),
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap_err();
            assert!(is_untrusted(&error), "level {level}: {error:#}");
            assert!(!error.is::<PolicyRefused>(), "level {level}");
            let _ = server.join();
        }
        assert!(!is_untrusted(&anyhow::anyhow!("connection refused")));
    }

    // A policy change after the socket was checked retires the attempt before the
    // secured header, even though TLS completed against a verified, compliant server.
    #[test]
    fn a_retired_policy_generation_sends_nothing_after_tls_completes() {
        let (address, server) = serve_fixture(&rustls::version::TLS13);
        let (error, _) = provision_against(address, 2, Some(Arc::new(|_| false)));
        assert!(error.is::<PolicyRetired>(), "{error:#}");
        assert!(server.join().unwrap().is_empty());
    }

    fn signed_in(address: SocketAddr, token: &str, password: &str, gate: Gate) -> Request {
        Request {
            endpoints: vec![Endpoint {
                address: address.to_string(),
                tls_name: "nse.invalid".into(),
                direct_tls: true,
            }],
            gate: Some(gate),
            user_agent_id: "8a1f5c1e-2f7b-4d8e-9b0a-3c4d5e6f7a8b".into(),
            fast_token: token.into(),
            password: password.into(),
            ..with_minimum(2)
        }
    }
    fn script(
        features: &'static str,
        retire: Option<(Arc<AtomicBool>, Moment)>,
        verdicts: Vec<&'static str>,
    ) -> Option<Script> {
        Some(Script {
            features,
            retire,
            verdicts,
        })
    }
    fn gate_of(flag: &Arc<AtomicBool>) -> Gate {
        let flag = flag.clone();
        Arc::new(move |write| {
            if flag.load(Ordering::SeqCst) {
                return false;
            }
            write();
            true
        })
    }
    fn heard(server: std::thread::JoinHandle<Vec<u8>>) -> String {
        String::from_utf8_lossy(&server.join().unwrap()).into_owned()
    }
    const DEADLINE: Duration = Duration::from_secs(4);

    // The approved plan forbids stale authentication, not only a stale stream header: the
    // floor can change while the server is still sending its features.
    #[test]
    fn a_floor_changed_while_features_are_pending_sends_no_password() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(
                SASL2_FEATURES,
                Some((flag.clone(), Moment::Features)),
                vec![],
            ),
            1,
        );
        let request = signed_in(address, "", "synthetic-password", gate_of(&flag));
        let error = provision(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
        assert!(error.is::<PolicyRetired>(), "{error:#}");
        let seen = heard(server);
        assert!(
            seen.contains("<stream:stream") && !seen.contains("<authenticate"),
            "{seen}"
        );
    }
    #[test]
    fn a_current_floor_sends_the_password_on_the_same_server() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(SASL2_FEATURES, None, vec![SASL2_FAILURE]),
            1,
        );
        let request = signed_in(address, "", "synthetic-password", gate_of(&flag));
        let error = provision(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
        assert!(error.is::<Refused>(), "{error:#}");
        assert!(heard(server).contains("mechanism='PLAIN'"));
    }
    // Every address leads to the same archive, so repeating the lookup there only spends the
    // budget, and used to report the deadline instead of the limit.
    #[test]
    fn an_archive_limit_ends_the_lookup_on_the_first_route() {
        const SUCCESS: &str = "<success xmlns='urn:xmpp:sasl:2'><authorization-identifier>bob@nse.invalid/preview</authorization-identifier><token xmlns='urn:xmpp:fast:0' token='issued' expiry='2099-01-01T00:00:00Z'/></success>";
        let limits: [(fn(&mut Xmpp, &Request) -> Result<()>, &str); 3] = [
            (|_, _| Err(Reason::StanzaCount.into()), "StanzaCount"),
            (
                |_, _| Err(anyhow::Error::from(StreamLimit).context(Reason::WireSize)),
                "WireSize",
            ),
            (|_, _| Err(Reason::CursorStalled.into()), "CursorStalled"),
        ];
        for (then, expected) in limits {
            let (address, server) = serve_scripted(
                &rustls::version::TLS13,
                script(SASL2_FEATURES, None, vec![SUCCESS]),
                1,
            );
            let next = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            next.set_nonblocking(true).unwrap();
            let mut request = signed_in(
                address,
                "",
                "synthetic-password",
                Arc::new(|write| {
                    write();
                    true
                }),
            );
            request.endpoints.push(Endpoint {
                address: next.local_addr().unwrap().to_string(),
                tls_name: "nse.invalid".into(),
                direct_tls: true,
            });
            let error = each_endpoint(
                &request,
                Instant::now() + Duration::from_millis(1500),
                Arc::new(AtomicBool::new(false)),
                Purpose::Session,
                &mut None,
                then,
            )
            .unwrap_err();
            heard(server);
            assert_eq!(Reason::failure(&error, false).to_string(), expected);
            assert_eq!(
                next.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        }
    }
    // The server knows accounts in lower case; the app's own spelling still owns the local key
    // and token, and must not decide whether the preview can sign in.
    #[test]
    fn a_mixed_case_account_signs_in_as_the_server_knows_it() {
        const SUCCESS: &str = "<success xmlns='urn:xmpp:sasl:2'><authorization-identifier>bob@nse.invalid/preview</authorization-identifier><token xmlns='urn:xmpp:fast:0' token='issued' expiry='2099-01-01T00:00:00Z'/></success>";
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(SASL2_FEATURES, None, vec![SUCCESS]),
            1,
        );
        let mut request = signed_in(
            address,
            "",
            "synthetic-password",
            Arc::new(|write| {
                write();
                true
            }),
        );
        request.account = "Bob@NSE.invalid".into();
        let token = provision(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap();
        assert_eq!(token.token, "issued");
        let seen = heard(server);
        assert!(seen.contains("from='bob@nse.invalid'"), "{seen}");
        // base64 of "\0bob\0synthetic-password"
        assert!(seen.contains("AGJvYgBzeW50aGV0aWMtcGFzc3dvcmQ="), "{seen}");
        assert_eq!(request.account, "Bob@NSE.invalid");
    }

    fn assert_fast_reply_ends_attempt(purpose: Purpose, reply: &'static str) {
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(SASL2_FEATURES, None, vec![reply]),
            1,
        );
        let fallback = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        fallback.set_nonblocking(true).unwrap();
        let password = if purpose == Purpose::Session {
            "synthetic-password"
        } else {
            ""
        };
        let mut request = signed_in(
            address,
            "stored-token",
            password,
            gate_of(&Arc::new(AtomicBool::new(false))),
        );
        request.endpoints.push(Endpoint {
            address: fallback.local_addr().unwrap().to_string(),
            ..request.endpoints[0].clone()
        });
        let mut issued = None;
        let end = Instant::now() + DEADLINE;
        let cancelled = Arc::new(AtomicBool::new(false));
        let result = match purpose {
            Purpose::Session => fetch(&request, end, cancelled, &mut issued).map(|_| ()),
            Purpose::Invalidate => invalidate(&request, end, cancelled),
        };
        assert!(result.as_ref().is_err_and(|e| e.is::<FastReplyRejected>()));
        assert_eq!(issued, None);
        let seen = heard(server);
        assert_eq!(seen.matches("</authenticate>").count(), 1);
        assert!(seen.contains("mechanism='HT-SHA-256-NONE'"));
        assert!(!seen.contains("<iq"));
        assert_eq!(
            fallback.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn proofless_success_ends_fast_without_archive_access_or_rotation() {
        let reply = "<success xmlns='urn:xmpp:sasl:2'><authorization-identifier>bob@nse.invalid/preview</authorization-identifier><token xmlns='urn:xmpp:fast:0' token='unverified' expiry='2099-01-01T00:00:00Z'/></success>";
        assert_fast_reply_ends_attempt(Purpose::Session, reply);
    }

    #[test]
    fn malformed_fast_frame_ends_preview_and_invalidation_without_retry() {
        for reply in [
            "<success xmlns='urn:xmpp:sasl:2'><additional-data></success>",
            "<!X",
        ] {
            for purpose in [Purpose::Session, Purpose::Invalidate] {
                assert_fast_reply_ends_attempt(purpose, reply);
            }
        }
    }

    #[test]
    fn transport_drop_or_stream_close_during_fast_still_tries_the_next_route() {
        for replies in [vec![], vec![" \r\n</stream:stream >"]] {
            let (address, server) = serve_scripted(
                &rustls::version::TLS13,
                script(SASL2_FEATURES, None, replies),
                2,
            );
            let mut request = signed_in(
                address,
                "stored-token",
                "",
                gate_of(&Arc::new(AtomicBool::new(false))),
            );
            request.endpoints.push(request.endpoints[0].clone());
            let result = invalidate(
                &request,
                Instant::now() + DEADLINE,
                Arc::new(AtomicBool::new(false)),
            );
            assert!(!result.unwrap_err().is::<FastReplyRejected>());
            let seen = heard(server);
            assert_eq!(seen.matches("</authenticate>").count(), 2);
            assert_eq!(seen.matches("invalidate='true'").count(), 2);
        }
    }

    #[test]
    fn temporary_fast_failure_does_not_send_the_password_or_clear_the_token() {
        let reply = "<failure xmlns='urn:xmpp:sasl:2'><text xmlns='urn:ietf:params:xml:ns:xmpp-sasl'>Please try again</text><s:temporary-auth-failure xmlns:s='urn:ietf:params:xml:ns:xmpp-sasl'/></failure>";
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(SASL2_FEATURES, None, vec![reply, SASL2_FAILURE]),
            1,
        );
        let request = signed_in(
            address,
            "stored-token",
            "synthetic-password",
            gate_of(&Arc::new(AtomicBool::new(false))),
        );
        let mut issued = None;
        let result = fetch(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
            &mut issued,
        );
        assert!(result.as_ref().is_err_and(|e| e.is::<FastReplyRejected>()));
        assert!(!crate::token_refused(&request, &result));
        assert_eq!(issued, None);
        let seen = heard(server);
        assert_eq!(seen.matches("</authenticate>").count(), 1);
        assert!(seen.contains("mechanism='HT-SHA-256-NONE'"));
        assert!(!seen.contains("<iq"));
    }

    // A FAST refusal is followed by the password; that second credential write is a
    // separate admission, so a change during the verdict wait must stop it.
    #[test]
    fn a_floor_changed_during_a_fast_verdict_sends_no_password_fallback() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(
                SASL2_FEATURES,
                Some((flag.clone(), Moment::FirstVerdict)),
                vec![SASL2_FAILURE],
            ),
            1,
        );
        let request = signed_in(address, "stale-token", "synthetic-password", gate_of(&flag));
        let mut issued = None;
        let error = fetch(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
            &mut issued,
        )
        .err()
        .unwrap();
        assert!(error.is::<PolicyRetired>(), "{error:#}");
        let seen = heard(server);
        assert_eq!(seen.matches("</authenticate>").count(), 1, "{seen}");
        assert!(
            seen.contains("HT-SHA-256-NONE") && !seen.contains("mechanism='PLAIN'"),
            "{seen}"
        );
    }
    #[test]
    fn a_current_floor_falls_back_to_the_password_after_a_fast_refusal() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(SASL2_FEATURES, None, vec![SASL2_FAILURE, SASL2_FAILURE]),
            1,
        );
        let request = signed_in(address, "stale-token", "synthetic-password", gate_of(&flag));
        let mut issued = None;
        let error = fetch(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
            &mut issued,
        )
        .err()
        .unwrap();
        assert!(error.is::<Refused>(), "{error:#}");
        assert!(heard(server).contains("mechanism='PLAIN'"));
    }
    #[test]
    fn a_floor_changed_before_legacy_plain_sends_no_password() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(
                LEGACY_FEATURES,
                Some((flag.clone(), Moment::SecondFeatures)),
                vec![],
            ),
            2,
        );
        let request = signed_in(address, "", "synthetic-password", gate_of(&flag));
        let mut issued = None;
        let error = fetch(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
            &mut issued,
        )
        .err()
        .unwrap();
        assert!(error.is::<PolicyRetired>(), "{error:#}");
        assert!(!heard(server).contains("<auth "));
    }
    #[test]
    fn a_current_floor_sends_legacy_plain() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(
                LEGACY_FEATURES,
                None,
                vec!["<failure xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/>"],
            ),
            2,
        );
        let request = signed_in(address, "", "synthetic-password", gate_of(&flag));
        let mut issued = None;
        let error = fetch(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
            &mut issued,
        )
        .err()
        .unwrap();
        assert!(error.is::<Refused>(), "{error:#}");
        assert!(heard(server).contains("<auth "));
    }
    #[test]
    fn a_floor_changed_before_invalidation_sends_no_token() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(
                SASL2_FEATURES,
                Some((flag.clone(), Moment::Features)),
                vec![],
            ),
            1,
        );
        let request = signed_in(address, "stored-token", "", gate_of(&flag));
        let error = invalidate(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
        assert!(error.is::<PolicyRetired>(), "{error:#}");
        assert!(!heard(server).contains("<authenticate"));
    }
    #[test]
    fn a_current_floor_sends_the_invalidating_token() {
        let flag = Arc::new(AtomicBool::new(false));
        let (address, server) = serve_scripted(
            &rustls::version::TLS13,
            script(SASL2_FEATURES, None, vec![SASL2_FAILURE]),
            1,
        );
        let request = signed_in(address, "stored-token", "", gate_of(&flag));
        let error = invalidate(
            &request,
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
        assert!(error.is::<Refused>(), "{error:#}");
        assert!(heard(server).contains("invalidate='true'"));
    }

    fn accept_fixture(listener: std::net::TcpListener) -> TcpStream {
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    return stream;
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    let remaining = deadline
                        .checked_duration_since(Instant::now())
                        .expect("lookup did not connect to its fixture endpoint");
                    std::thread::park_timeout(remaining.min(Duration::from_millis(5)));
                }
                Err(error) => panic!("fixture accept failed: {error}"),
            }
        }
    }

    /// Plain-text XMPP peer answering each request ending in `until`; returns what it read.
    fn serve_plain(
        replies: Vec<(&'static str, &'static str)>,
    ) -> (SocketAddr, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let thread = std::thread::spawn(move || {
            let mut socket = accept_fixture(listener);
            socket
                .set_read_timeout(Some(Duration::from_millis(1500)))
                .unwrap();
            let mut seen = Vec::new();
            for (until, reply) in replies {
                while !seen.ends_with(until.as_bytes()) {
                    let mut byte = [0u8];
                    if socket.read_exact(&mut byte).is_err() {
                        return String::from_utf8_lossy(&seen).into_owned();
                    }
                    seen.push(byte[0]);
                }
                socket.write_all(reply.as_bytes()).unwrap();
            }
            std::thread::sleep(Duration::from_millis(100));
            String::from_utf8_lossy(&seen).into_owned()
        });
        (address, thread)
    }
    fn starttls_endpoint(address: SocketAddr, level: u8) -> Request {
        Request {
            endpoints: vec![Endpoint {
                address: address.to_string(),
                tls_name: "nse.invalid".into(),
                direct_tls: false,
            }],
            password: "synthetic-password".into(),
            ..with_minimum(level)
        }
    }
    const NO_STARTTLS: &str = "<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='nse.invalid' id='p1' version='1.0'><stream:features/>";
    const OFFERS_STARTTLS: &str = "<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='nse.invalid' id='p1' version='1.0'><stream:features><starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'/></stream:features>";
    const STARTTLS_FAILURE: &str = "<failure xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>";
    fn through_starttls(replies: Vec<(&'static str, &'static str)>, level: u8) -> anyhow::Error {
        let (address, server) = serve_plain(replies);
        let error = provision(
            &starttls_endpoint(address, level),
            Instant::now() + DEADLINE,
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
        server.join().unwrap();
        error
    }

    // A reachable server that omits or rejects the upgrade cannot meet a numbered floor, which
    // the person must see apart from an unreachable server; with no minimum it stays generic.
    #[test]
    fn a_server_without_starttls_is_a_policy_refusal_only_under_a_floor() {
        let replies = || vec![(">", NO_STARTTLS)];
        assert!(through_starttls(replies(), 1).is::<PolicyRefused>());
        let open = through_starttls(replies(), 0);
        assert!(
            !open.is::<PolicyRefused>() && !open.is::<PolicyRetired>(),
            "{open:#}"
        );
    }
    #[test]
    fn a_rejected_starttls_upgrade_is_a_policy_refusal_only_under_a_floor() {
        let replies = || {
            vec![
                (">", OFFERS_STARTTLS),
                (
                    "<starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>",
                    STARTTLS_FAILURE,
                ),
            ]
        };
        assert!(through_starttls(replies(), 2).is::<PolicyRefused>());
        let open = through_starttls(replies(), 0);
        assert!(!open.is::<PolicyRefused>(), "{open:#}");
    }

    #[test]
    fn lookup_deadline_remains_visible_after_an_earlier_tls_policy_refusal() {
        // The journal should report that lookup stopped on its budget, without reclassifying the
        // earlier policy error for token and provisioning callers.
        let (below_floor, policy_peer) = serve_plain(vec![(">", NO_STARTTLS)]);
        let stalled = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut r = starttls_endpoint(below_floor, 1);
        r.endpoints.push(Endpoint {
            address: stalled.local_addr().unwrap().to_string(),
            tls_name: "nse.invalid".into(),
            direct_tls: true,
        });
        let peer = std::thread::spawn(move || {
            let mut socket = accept_fixture(stalled);
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut hello = Vec::new();
            socket.read_to_end(&mut hello).unwrap();
            assert!(!hello.is_empty());
        });
        let error = fetch(
            &r,
            Instant::now() + Duration::from_millis(750),
            Arc::new(AtomicBool::new(false)),
            &mut None,
        )
        .err()
        .unwrap();
        peer.join().unwrap();
        policy_peer.join().unwrap();
        assert!(error.is::<PolicyRefused>());
        assert!(matches!(
            Reason::failure(&error, false),
            Reason::BudgetExpired
        ));
    }

    // The measured-result predicate is independent of the offer: a completed, verified
    // TLS 1.2 socket passes Level 1 and is refused by Level 2 from its measurements alone.
    #[test]
    fn a_completed_socket_is_judged_by_its_measured_version() {
        let (address, server) = serve_fixture(&rustls::version::TLS12);
        let connection = rustls::ClientConnection::new(
            Arc::new(config(&with_minimum(1), floor(1)).unwrap()),
            rustls::pki_types::ServerName::try_from("nse.invalid").unwrap(),
        )
        .unwrap();
        let mut tls = rustls::StreamOwned::new(connection, TcpStream::connect(address).unwrap());
        enforce(&mut tls, Minimum::Level1, false).unwrap();
        assert_eq!(
            tls.conn.protocol_version(),
            Some(rustls::ProtocolVersion::TLSv1_2)
        );
        let error = enforce(&mut tls, Minimum::Level2, false).unwrap_err();
        assert!(error.is::<PolicyRefused>(), "{error:#}");
        drop(tls);
        server.join().unwrap();
    }

    fn entry(uid: &str, page: usize) -> String {
        entry_at(uid, page, "2026-10-10T00:30:00Z")
    }
    fn entry_at(uid: &str, page: usize, stamp: &str) -> String {
        format!("<message from='bob@nse.invalid'><result xmlns='urn:xmpp:mam:2' queryid='nse-preview-{page}' id='{uid}'><forwarded xmlns='urn:xmpp:forward:0'><delay xmlns='urn:xmpp:delay' stamp='{stamp}'/><message xmlns='jabber:client' id='{uid}' from='alice@nse.invalid/device' to='bob@nse.invalid/device'><openpgp xmlns='urn:xmpp:openpgp:0'>c3ludGhldGlj</openpgp><stanza-id xmlns='urn:xmpp:sid:0' by='mallory@nse.invalid' id='foreign'/></message></forwarded></result></message>")
    }
    fn pages(responses: Vec<String>) -> Result<Batch> {
        pages_known(responses, Vec::new())
    }
    fn pages_known(responses: Vec<String>, known: Vec<String>) -> Result<Batch> {
        serve(responses, known, Duration::from_secs(2), fetch_pages, true)
    }
    fn serve(
        responses: Vec<String>,
        known: Vec<String>,
        budget: Duration,
        fetch: fn(&mut Xmpp, &Request) -> Result<Batch>,
        paged: bool,
    ) -> Result<Batch> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            for (page, response) in responses.into_iter().enumerate() {
                let mut query = Vec::new();
                loop {
                    let mut byte = [0u8];
                    if stream.read_exact(&mut byte).is_err() {
                        return;
                    }
                    query.push(byte[0]);
                    if query.ends_with(b"</iq>") {
                        break;
                    }
                }
                let query = String::from_utf8(query).unwrap();
                assert!(query.contains("<max>20</max>"));
                assert!(query.contains("var='start'") && query.contains("var='end'"));
                if page > 0 && paged {
                    assert!(!query.contains("<before></before>"));
                }
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let mut x = Xmpp {
            transport: Transport::Plain(TcpStream::connect(addr)?),
            end: Instant::now() + budget,
            pending: Vec::new(),
            peer_stream: None,
            received: 0,
            wire: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let mut r = request();
        r.known_ids = known;
        let result = fetch(&mut x, &r);
        drop(x);
        server.join().unwrap();
        result
    }
    fn fin(page: usize, complete: bool) -> String {
        format!("<iq type='result' from='bob@nse.invalid' id='nse-mam-{page}'><fin xmlns='urn:xmpp:mam:2' complete='{complete}'><set xmlns='http://jabber.org/protocol/rsm'><first>opaque-z</first></set></fin></iq>")
    }
    #[test]
    fn an_archive_without_the_pushed_message_is_queried_again() {
        let batch = serve(
            vec![
                fin(0, true),
                entry_at("late", 0, "2026-10-10T00:59:58Z") + &fin(0, true),
            ],
            Vec::new(),
            Duration::from_secs(5),
            fetch_settled,
            false,
        )
        .unwrap();
        assert_eq!(
            batch
                .entries
                .iter()
                .map(|e| e.uid.as_str())
                .collect::<Vec<_>>(),
            vec!["late"]
        );
    }
    #[test]
    fn handled_or_older_entries_do_not_settle_the_query() {
        let recent = |uid| entry_at(uid, 0, "2026-10-10T00:59:50Z");
        let batch = serve(
            vec![
                entry("older", 0) + &recent("seen") + &fin(0, true),
                entry("older", 0) + &recent("seen") + &recent("new") + &fin(0, true),
            ],
            vec!["seen".into()],
            Duration::from_secs(5),
            fetch_settled,
            false,
        )
        .unwrap();
        assert!(batch.entries.iter().any(|e| e.uid == "new"));
    }
    #[test]
    fn re_queries_stop_when_the_deadline_leaves_no_room() {
        let start = Instant::now();
        let batch = serve(
            vec![fin(0, true)],
            Vec::new(),
            Duration::from_secs(2),
            fetch_settled,
            false,
        )
        .unwrap();
        assert!(batch.entries.is_empty() && batch.stopped.is_none());
        assert!(start.elapsed() < Duration::from_millis(500));
    }
    #[test]
    fn bounded_pages_preserve_server_order_and_foreign_client_ids_are_excluded() {
        let batch = pages(vec![
            entry("three", 0) + &fin(0, false),
            entry("one", 1) + &entry("two", 1) + &fin(1, true),
        ])
        .unwrap();
        assert!(batch.stopped.is_none());
        assert_eq!(
            batch
                .entries
                .iter()
                .map(|e| e.uid.as_str())
                .collect::<Vec<_>>(),
            vec!["one", "two", "three"]
        );
        assert!(batch
            .entries
            .iter()
            .all(|e| e.id != "foreign" && e.origin_id.as_deref() != Some("foreign")));
        assert!(
            pages(vec![
                entry("one", 0) + &fin(0, false),
                entry("two", 1) + &fin(1, false)
            ])
            .is_err(),
            "repeated continuation token is incomplete"
        );
        assert!(
            pages(vec![
                entry("one", 0) + &fin(0, false),
                entry("one", 1) + &fin(1, true)
            ])
            .is_err(),
            "repeated result ID is incomplete"
        );
        assert!(
            pages(vec![
                (0..21)
                    .map(|n| entry(&format!("{n}"), 0))
                    .collect::<String>()
                    + &fin(0, true)
            ])
            .is_err(),
            "classification budget is absolute"
        );
        assert!(
            pages(vec![
                entry("one", 0).replace("2026-10-10T00:30:00Z", "2026-10-09T00:00:00Z")
                    + &fin(0, true)
            ])
            .is_err(),
            "activation/window boundary uses archive delay"
        );
        let empty = pages(vec![fin(0, true)]).unwrap();
        assert!(
            empty.stopped.is_none() && empty.entries.is_empty(),
            "archive visibility/transient absence cannot identify the push"
        );
    }
    #[test]
    fn handled_ids_do_not_spend_the_decryption_budget_but_scan_bound_still_applies() {
        let responses = (0..5)
            .map(|page| {
                (0..20)
                    .map(|n| entry(&format!("id-{}", page * 20 + n), page))
                    .collect::<String>()
                    + &fin(page, page == 4).replace("opaque-z", &format!("opaque-{page}"))
            })
            .collect::<Vec<_>>();
        let known = (0..99).map(|n| format!("id-{n}")).collect::<Vec<_>>();
        let batch = pages_known(responses.clone(), known.clone()).unwrap();
        assert!(batch.stopped.is_none());
        assert_eq!(batch.entries.len(), 100);
        assert_eq!(
            batch
                .entries
                .iter()
                .filter(|e| !known.contains(&e.uid))
                .count(),
            1
        );
        assert_eq!(
            uids(&pages(responses).unwrap()),
            (0..20).map(|n| format!("id-{n}")).collect::<Vec<_>>(),
            "the first page already holds the twenty newest unhandled entries"
        );
        let incomplete = (0..5)
            .map(|page| {
                (0..20)
                    .map(|n| entry(&format!("id-{}", page * 20 + n), page))
                    .collect::<String>()
                    + &fin(page, false).replace("opaque-z", &format!("opaque-{page}"))
            })
            .collect::<Vec<_>>();
        let batch = pages_known(incomplete, (0..100).map(|n| format!("id-{n}")).collect()).unwrap();
        assert_eq!(batch.entries.len(), 100);
        assert!(
            matches!(batch.stopped, Some(Reason::PageCount)),
            "the hundred-entry scan never claims complete coverage"
        );
    }
    fn uids(batch: &Batch) -> Vec<String> {
        batch.entries.iter().map(|e| e.uid.clone()).collect()
    }
    // Messages the user read in the app stay unhandled for the extension, so an active
    // conversation passes the limit; the pushed message is the newest one and must survive it.
    #[test]
    fn a_long_conversation_keeps_its_newest_unhandled_entries() {
        let page = |page: usize, ids: std::ops::Range<usize>, complete| {
            ids.map(|n| entry(&format!("id-{n}"), page))
                .collect::<String>()
                + &fin(page, complete).replace("opaque-z", &format!("opaque-{page}"))
        };
        // Oldest is id-0. The newest page holds five handled entries, so five more come from the next.
        let known = (35..40).map(|n| format!("id-{n}")).collect::<Vec<_>>();
        let batch = pages_known(vec![page(0, 20..40, false), page(1, 0..20, true)], known).unwrap();
        assert_eq!(
            uids(&batch),
            (15..40).map(|n| format!("id-{n}")).collect::<Vec<_>>(),
            "only entries older than the twenty newest unhandled ones are left out"
        );
        assert!(matches!(batch.stopped, Some(Reason::UnhandledCount)));
    }
    #[test]
    fn twenty_unhandled_entries_in_a_finished_archive_are_not_a_limit() {
        let all = (0..20)
            .map(|n| entry(&format!("id-{n}"), 0))
            .collect::<String>();
        let batch = pages(vec![all + &fin(0, true)]).unwrap();
        assert_eq!(batch.entries.len(), 20);
        assert!(batch.stopped.is_none());
    }
    #[test]
    fn archive_envelope_is_bound_to_account_sender_and_query() {
        let mut json = serde_json::json!({"account":"bob@nse.invalid", "domain":"nse.invalid", "password":"synthetic", "endpoints":[], "sender":"alice@nse.invalid", "secret_b64":"", "peers":{}, "opt_in":true,"window_start":"2026-10-10T00:00:00Z","window_end":"2026-10-10T01:00:00Z"});
        #[cfg(feature = "synthetic-lab")]
        {
            json["root_b64"] = serde_json::Value::String(String::new());
        }
        #[cfg(not(feature = "synthetic-lab"))]
        let _ = &mut json;
        let r: Request = serde_json::from_value(json).unwrap();
        let valid = "<message from='bob@nse.invalid'><result xmlns='urn:xmpp:mam:2' queryid='nse-preview' id='synthetic'><forwarded xmlns='urn:xmpp:forward:0'><delay xmlns='urn:xmpp:delay' stamp='2026-10-10T00:30:00Z'/><message xmlns='jabber:client' from='alice@nse.invalid/device' to='bob@nse.invalid/device' type='chat'><openpgp xmlns='urn:xmpp:openpgp:0'>c3ludGhldGlj</openpgp></message></forwarded></result></message>";
        assert_eq!(
            archived_ox(&stanza(valid.as_bytes()).unwrap(), &r, "nse-preview")
                .unwrap()
                .unwrap()
                .cipher,
            Some(b"synthetic".to_vec())
        );
        let outgoing = valid
            .replace(
                "from='alice@nse.invalid/device'",
                "from='bob@nse.invalid/device'",
            )
            .replace(
                "to='bob@nse.invalid/device'",
                "to='alice@nse.invalid/device'",
            );
        let non_ox = valid.replace("urn:xmpp:openpgp:0", "urn:spoofed");
        let newer = valid.replace("c3ludGhldGlj", "bmV3ZXI=");
        let mut selected = None;
        for entry in [valid, newer.as_str(), non_ox.as_str(), outgoing.as_str()] {
            if let Some(ox) =
                archived_ox(&stanza(entry.as_bytes()).unwrap(), &r, "nse-preview").unwrap()
            {
                if let Some(cipher) = ox.cipher {
                    selected = Some(cipher);
                }
            }
        }
        assert_eq!(selected, Some(b"newer".to_vec()));
        // The local spelling does not decide which archive entries belong to the account.
        let mut spelled = r;
        spelled.account = "Bob@NSE.invalid".into();
        assert!(
            archived_ox(&stanza(valid.as_bytes()).unwrap(), &spelled, "nse-preview")
                .unwrap()
                .is_some()
        );
        let r = spelled;
        for invalid in [
            valid.replacen("bob@nse.invalid", "mallory@nse.invalid", 1),
            valid.replace("nse-preview", "another-query"),
            valid.replace("alice@nse.invalid/device", "mallory@nse.invalid/device"),
            valid.replace(
                "to='bob@nse.invalid/device'",
                "to='other@nse.invalid/device'",
            ),
            valid.replace("type='chat'", "type='groupchat'"),
        ] {
            assert!(archived_ox(&stanza(invalid.as_bytes()).unwrap(), &r, "nse-preview").is_err());
        }
    }
    #[test]
    fn a_server_without_archive_is_reported_as_such() {
        let error = |condition: &str, from: &str| {
            format!("<iq type='error' from='{from}' id='nse-mam-0'><error type='cancel'><{condition} xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></error></iq>")
        };
        for condition in ["feature-not-implemented", "service-unavailable"] {
            let err = pages(vec![error(condition, "bob@nse.invalid")])
                .err()
                .unwrap();
            assert!(
                err.downcast_ref::<ArchiveUnavailable>().is_some(),
                "{condition}"
            );
        }
        for response in [
            error("internal-server-error", "bob@nse.invalid"),
            error("feature-not-implemented", "mallory@nse.invalid"),
        ] {
            let err = pages(vec![response]).err().unwrap();
            assert!(err.downcast_ref::<ArchiveUnavailable>().is_none());
        }
    }
    #[test]
    fn only_an_unmarked_body_is_plaintext() {
        let r = request();
        let entry = |payload: &str| {
            format!("<message from='bob@nse.invalid'><result xmlns='urn:xmpp:mam:2' queryid='nse-preview' id='synthetic'><forwarded xmlns='urn:xmpp:forward:0'><delay xmlns='urn:xmpp:delay' stamp='2026-10-10T00:30:00Z'/><message xmlns='jabber:client' from='alice@nse.invalid/device' to='bob@nse.invalid/device' type='chat'>{payload}</message></forwarded></result></message>")
        };
        let plaintext = |payload: &str| {
            archived_ox(
                &stanza(entry(payload).as_bytes()).unwrap(),
                &r,
                "nse-preview",
            )
            .unwrap()
            .unwrap()
            .plaintext
        };
        assert_eq!(
            plaintext("<body>hello</body><active xmlns='http://jabber.org/protocol/chatstates'/><origin-id xmlns='urn:xmpp:sid:0' id='o1'/>"),
            Some("hello".into())
        );
        assert_eq!(
            plaintext("<body>&gt; quoted\nreply</body><reply xmlns='urn:xmpp:reply:0' id='target'/><fallback xmlns='urn:xmpp:fallback:0' for='urn:xmpp:reply:0'><body start='0' end='9'/></fallback>"),
            Some("> quoted\nreply".into()),
            "a reply keeps its quote"
        );
        for payload in [
            "",
            "<body> </body>",
            "<active xmlns='http://jabber.org/protocol/chatstates'/>",
            "<body xmlns='urn:spoofed'>hello</body>",
            "<body>fallback</body><openpgp xmlns='urn:xmpp:openpgp:0'>c3ludGhldGlj</openpgp>",
            "<body>fallback</body><encrypted xmlns='eu.siacs.conversations.axolotl'/>",
            "<body>fallback</body><encrypted xmlns='urn:xmpp:omemo:2'/>",
            "<body>fallback</body><x xmlns='jabber:x:encrypted'>c3ludGhldGlj</x>",
            "<body>fallback</body><encryption xmlns='urn:xmpp:eme:0' namespace='urn:unknown'/>",
            "<body>fallback</body><retract xmlns='urn:xmpp:message-retract:1' id='target'/><fallback xmlns='urn:xmpp:fallback:0' for='urn:xmpp:message-retract:1'/>",
            "<body>fallback</body><moderated xmlns='urn:xmpp:message-moderate:1'/>",
            "<body>fallback</body><retract xmlns='urn:xmpp:message-retract:1' id='target'/>",
            "<body>fallback</body><retract xmlns='urn:xmpp:message-retract:0' id='target'/>",
            "<body>fallback</body><apply-to xmlns='urn:xmpp:fasten:0' id='target'/>",
            "<body>fallback</body><reactions xmlns='urn:xmpp:reactions:0' id='target'/>",
        ] {
            assert_eq!(plaintext(payload), None, "{payload}");
        }
    }
    // A long archived reply must keep the start of the actual message, not overflow
    // the notification result or spend the preview on its leading quote.
    #[test]
    fn long_archived_plaintext_keeps_the_start_of_the_reply() {
        let quoted = "Ancien horaire du train pour Lyon. ".repeat(12);
        let opening = "Voici le planning des départs pour Lyon.\n";
        let timetable: String = (0..830)
            .map(|index| {
                format!(
                    "{{\"course\":\"TER-{}\",\"quai\":\"B\",\"heure\":\"18:{:02}\",\"etat\":\"confirmé\"}}\n",
                    860000 + index,
                    index % 60
                )
            })
            .collect();
        let stanza = entry("timetable", 0).replace(
            "<openpgp xmlns='urn:xmpp:openpgp:0'>c3ludGhldGlj</openpgp>",
            &format!("<body>&gt; {quoted}\n{opening}{timetable}</body>"),
        );
        let batch = pages(vec![stanza + &fin(0, true)]).unwrap();
        let [message] = batch.entries.as_slice() else {
            panic!("expected one archive entry")
        };
        let body = message.plaintext.as_deref().expect("readable plaintext");
        assert_eq!(body.lines().next(), Some(opening.trim_end()));
        assert!(body.contains("\"etat\":\"confirmé\""));
        assert_eq!(body.chars().count(), 240);
        assert!(body.ends_with('…'));
    }
    // A long indentation must not leave the ellipsis as the only visible content.
    #[test]
    fn archive_preview_leaves_room_for_text_after_indent() {
        let indentation = " ".repeat(239);
        let source = entry("platform", 0).replace(
            "<openpgp xmlns='urn:xmpp:openpgp:0'>c3ludGhldGlj</openpgp>",
            &format!("<body>{indentation}&gt; Porte B, rendez-vous à 18 h 42.</body>"),
        );
        let batch = pages(vec![source + &fin(0, true)]).unwrap();
        assert_eq!(
            batch.entries[0].plaintext.as_deref(),
            Some(" > Porte B, rendez-vous à 18 h 42.")
        );
    }
    #[test]
    fn framing_waits_for_incomplete_markup_and_rejects_malformed_frames() {
        let bytes =
            "<message><body>é &amp; &#x20; <![CDATA[excerpt]]><!-- kept --></body></message>"
                .as_bytes();
        for end in 0..bytes.len() {
            assert_eq!(frame_end(&bytes[..end], None).unwrap(), None, "byte {end}");
        }
        assert_eq!(
            frame_end(bytes, None).unwrap(),
            Some(Frame::Element(bytes.len()))
        );
        for invalid in [
            b"<message></presence>".as_slice(),
            b"<!DOCTYPE x><message/>",
            b"<message>\xff</message>",
            b"<message>\xff",
            b"<!X",
            b"<!-X",
            b"<![CDATX",
            b"<message><body>&amp<",
            b"<message><body>&amp&",
        ] {
            assert!(frame_end(invalid, None).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn only_the_current_streams_matching_end_tag_is_a_close() {
        let opening = Some("s:stream");
        assert_eq!(
            frame_end(b"\r\n</s:stream >", opening).unwrap(),
            Some(Frame::Closed)
        );
        assert!(frame_end(b"</other:stream>", opening).is_err());
        assert!(frame_end(b"<success></s:stream>", opening).is_err());
        assert!(frame_end(b"</s:stream>", None).is_err());
    }
}
