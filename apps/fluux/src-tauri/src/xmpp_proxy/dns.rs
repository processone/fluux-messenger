//! XMPP server resolution: input parsing and SRV record lookup.
//!
//! Converts a server input string (bare domain, `tls://host:port`, etc.) into
//! resolved `XmppEndpoint`s ready for TCP connection. Returns all candidate endpoints
//! from SRV records sorted by priority (RFC 2782), enabling fallback when the
//! highest-priority endpoint is unreachable.

use tracing::{info, warn};
use hickory_resolver::config::ResolverConfig;
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::proto::rr::RData;
use hickory_resolver::TokioResolver;

fn elapsed_ms(start: std::time::Instant) -> u64 {
    start.elapsed().as_millis() as u64
}

/// Connection mode for XMPP proxy
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionMode {
    /// Plain TCP connection on port 5222 (may upgrade to TLS via STARTTLS)
    Tcp,
    /// Direct TLS connection on port 5223
    DirectTls,
}

/// Resolved XMPP server endpoint from SRV records or fallback
#[derive(Debug, Clone)]
pub struct XmppEndpoint {
    pub host: String,
    pub port: u16,
    pub mode: ConnectionMode,
    /// Original XMPP domain for TLS SNI and STARTTLS `to=` attribute.
    /// When connecting via SRV, `host` is the SRV target (e.g., "v4.mdosch.de")
    /// but TLS must use the XMPP domain (e.g., "diebesban.de") per RFC 6120 §13.7.2.
    pub domain: Option<String>,
}

impl XmppEndpoint {
    /// Returns the hostname to use for TLS SNI and certificate verification.
    /// Uses the XMPP domain if available (SRV resolution), otherwise the host.
    ///
    /// This is the U-label (Unicode) form for internationalized domains; callers
    /// pass it through [`to_ascii_host`] at the DNS and TLS boundaries.
    pub fn tls_name(&self) -> &str {
        self.domain.as_deref().unwrap_or(&self.host)
    }
}

/// Convert a hostname to its IDNA A-label ("punycode") form for DNS resolution
/// and TLS.
///
/// `rustls::pki_types::ServerName` and most system resolvers accept ASCII names
/// only, so an internationalized domain such as `ツ.com` must be converted to
/// `xn--bdk.com` before either — otherwise the handshake fails with the opaque
/// "invalid dns name" (issue #1042). Certificates for IDNs likewise carry the
/// A-label in their `dNSName` SAN, so this is also the form to verify against.
///
/// Already-ASCII hostnames, existing A-labels, and IP literals pass through
/// unchanged (uppercase is lowercased, which DNS and certificate matching treat
/// as equivalent). The non-strict IDNA profile is deliberate: it tolerates
/// hostnames that are common in practice but not valid IDNA, such as
/// `my_host.local`, which must keep working.
///
/// Deliberately NOT applied to the XMPP domainpart on the wire: RFC 7622 §3.2.1
/// requires domainpart slots (JIDs, the stream header `to=`) to carry U-labels
/// and forbids A-labels. Only the DNS and TLS layers get the ASCII form.
pub fn to_ascii_host(host: &str) -> Result<String, String> {
    idna::domain_to_ascii(host)
        .map_err(|e| format!("Invalid internationalized domain name '{}': {}", host, e))
}

/// Result of parsing the server input string.
#[derive(Debug, Clone, PartialEq)]
pub enum ParsedServer {
    /// Explicit endpoint — skip SRV, connect directly
    /// Fields: host, port, mode, optional XMPP domain (for TLS SNI when reconnecting via cached endpoint)
    Direct(String, u16, ConnectionMode, Option<String>),
    /// Domain only — perform SRV resolution
    Domain(String),
}

/// Strip the surrounding brackets from an IPv6 host literal (`[::1]` → `::1`).
/// Hosts are stored unbracketed because `lookup_host` and the TLS server-name
/// expect the bare address; brackets are only syntax for the combined
/// `[host]:port` form. Non-bracketed hosts pass through unchanged.
fn debracket(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
}

/// Extract optional `?domain=` parameter from a URI path.
/// Returns (host_port_part, optional_domain).
fn split_domain_param(input: &str) -> (&str, Option<String>) {
    if let Some((host_port, query)) = input.split_once('?') {
        let domain = query.strip_prefix("domain=").map(|d| d.to_string());
        (host_port, domain)
    } else {
        (input, None)
    }
}

/// Parse the server input string into either an explicit endpoint or a domain for SRV resolution.
///
/// Supported formats:
/// - `tls://host:port`              → Direct TLS connection
/// - `tls://host:port?domain=d`     → Direct TLS with XMPP domain for TLS SNI
/// - `tls://host`                   → Direct TLS on port 5223
/// - `tcp://host:port`              → STARTTLS connection
/// - `tcp://host:port?domain=d`     → STARTTLS with XMPP domain for TLS SNI
/// - `tcp://host`                   → STARTTLS on port 5222
/// - `host:port`                    → Direct connection (port 5223 = TLS, otherwise STARTTLS)
/// - `domain`                       → SRV resolution
pub fn parse_server_input(server: &str) -> ParsedServer {
    let trimmed = server.trim();

    // tls:// scheme
    if let Some(rest) = trimmed.strip_prefix("tls://") {
        let (host_port, domain) = split_domain_param(rest);
        if let Some((host, port_str)) = host_port.rsplit_once(':') {
            if let Ok(port) = port_str.parse::<u16>() {
                return ParsedServer::Direct(
                    debracket(host).to_string(),
                    port,
                    ConnectionMode::DirectTls,
                    domain,
                );
            }
        }
        // No port specified — default to 5223
        return ParsedServer::Direct(
            debracket(host_port).to_string(),
            5223,
            ConnectionMode::DirectTls,
            domain,
        );
    }

    // tcp:// scheme
    if let Some(rest) = trimmed.strip_prefix("tcp://") {
        let (host_port, domain) = split_domain_param(rest);
        if let Some((host, port_str)) = host_port.rsplit_once(':') {
            if let Ok(port) = port_str.parse::<u16>() {
                return ParsedServer::Direct(
                    debracket(host).to_string(),
                    port,
                    ConnectionMode::Tcp,
                    domain,
                );
            }
        }
        // No port specified — default to 5222
        return ParsedServer::Direct(
            debracket(host_port).to_string(),
            5222,
            ConnectionMode::Tcp,
            domain,
        );
    }

    // host:port (no scheme) — use rsplit_once to handle IPv6 addresses
    if let Some((host, port_str)) = trimmed.rsplit_once(':') {
        if let Ok(port) = port_str.parse::<u16>() {
            let mode = if port == 5223 {
                ConnectionMode::DirectTls
            } else {
                ConnectionMode::Tcp
            };
            return ParsedServer::Direct(debracket(host).to_string(), port, mode, None);
        }
    }

    // Bare domain — SRV resolution
    ParsedServer::Domain(trimmed.to_string())
}

/// SRV answers a test serves for a domain, so a sign-in by domain can be proved over several
/// endpoints without a DNS server.
#[cfg(test)]
pub(crate) static TEST_SRV: std::sync::Mutex<Vec<(String, Vec<XmppEndpoint>)>> =
    std::sync::Mutex::new(Vec::new());

/// Resolve XMPP server using SRV records (RFC 6120).
///
/// Returns all candidate endpoints in connection-attempt order:
/// 1. All `_xmpps-client._tcp.{domain}` records (direct TLS), sorted by priority/weight
/// 2. All `_xmpp-client._tcp.{domain}` records (STARTTLS), sorted by priority/weight
/// 3. Fallback to `domain:5222` with STARTTLS — only if no SRV records exist at all
///
/// Within each SRV type, records are sorted by priority ascending (lower = preferred)
/// then weight descending (higher = preferred) per RFC 2782. The caller should try
/// endpoints in order, falling through to the next on connection failure.
pub async fn resolve_xmpp_server(domain: &str) -> Result<Vec<XmppEndpoint>, String> {
    #[cfg(test)]
    if let Some((_, endpoints)) = TEST_SRV.lock().unwrap().iter().find(|(name, _)| name == domain) {
        return Ok(endpoints.clone());
    }
    let resolve_started = std::time::Instant::now();
    let resolver_init_started = std::time::Instant::now();
    // On Android, Hickory reads the active network's DNS servers through the
    // `ndk-context` application context. tao (0.36+) registers it when the first
    // activity is created and `ndk-context` aborts on a second registration, so
    // the app must never call `initialize_android_context` itself.
    let resolver = match TokioResolver::builder_tokio().and_then(|b| b.build()) {
        Ok(r) => {
            info!(
                resolver_init_ms = elapsed_ms(resolver_init_started),
                "Using system DNS resolver"
            );
            r
        }
        Err(e) => {
            warn!(
                resolver_init_ms = elapsed_ms(resolver_init_started),
                "Failed to load system DNS config: {}, falling back to default resolver", e
            );
            match TokioResolver::builder_with_config(
                ResolverConfig::default(),
                TokioRuntimeProvider::default(),
            )
            .build()
            {
                Ok(r) => r,
                Err(e) => return Err(format!("Failed to build fallback DNS resolver: {}", e)),
            }
        }
    };

    let mut endpoints: Vec<XmppEndpoint> = Vec::new();

    // Collect direct TLS SRV records
    let srv_name = format!("_xmpps-client._tcp.{}", domain);
    info!(domain, srv = %srv_name, "SRV lookup: trying direct TLS");
    let srv_lookup_started = std::time::Instant::now();
    match resolver.srv_lookup(&srv_name).await {
        Ok(lookup) => {
            let lookup_ms = elapsed_ms(srv_lookup_started);
            let mut srvs: Vec<_> = lookup
                .answers()
                .iter()
                .filter_map(|r| match &r.data {
                    RData::SRV(srv) => Some(srv),
                    _ => None,
                })
                .collect();
            if !srvs.is_empty() {
                // Sort by priority ascending (lower = preferred), then weight descending (higher = preferred)
                srvs.sort_by(|a, b| a.priority.cmp(&b.priority).then(b.weight.cmp(&a.weight)));
                for srv in &srvs {
                    let target = srv.target.to_string().trim_end_matches('.').to_string();
                    // RFC 2782: target "." means service explicitly not available
                    if target.is_empty() {
                        info!(domain, "SRV record with '.' target (service not available), skipping");
                        continue;
                    }
                    info!(domain, host = %target, port = srv.port,
                        priority = srv.priority, weight = srv.weight,
                        "SRV record (direct TLS)");
                    endpoints.push(XmppEndpoint {
                        host: target,
                        port: srv.port,
                        mode: ConnectionMode::DirectTls,
                        domain: Some(domain.to_string()),
                    });
                }
                info!(domain, count = endpoints.len(), lookup_ms, "SRV resolved (direct TLS)");
            } else {
                info!(domain, srv = %srv_name, lookup_ms, "SRV lookup returned empty results");
            }
        }
        Err(e) => {
            info!(
                domain,
                srv = %srv_name,
                lookup_ms = elapsed_ms(srv_lookup_started),
                error = %e,
                "SRV lookup failed"
            );
        }
    }

    // Collect STARTTLS SRV records
    let srv_name = format!("_xmpp-client._tcp.{}", domain);
    info!(domain, srv = %srv_name, "SRV lookup: trying STARTTLS");
    let srv_lookup_started = std::time::Instant::now();
    let xmpps_count = endpoints.len();
    match resolver.srv_lookup(&srv_name).await {
        Ok(lookup) => {
            let lookup_ms = elapsed_ms(srv_lookup_started);
            let mut srvs: Vec<_> = lookup
                .answers()
                .iter()
                .filter_map(|r| match &r.data {
                    RData::SRV(srv) => Some(srv),
                    _ => None,
                })
                .collect();
            if !srvs.is_empty() {
                srvs.sort_by(|a, b| a.priority.cmp(&b.priority).then(b.weight.cmp(&a.weight)));
                for srv in &srvs {
                    let target = srv.target.to_string().trim_end_matches('.').to_string();
                    if target.is_empty() {
                        info!(domain, "SRV record with '.' target (service not available), skipping");
                        continue;
                    }
                    info!(domain, host = %target, port = srv.port,
                        priority = srv.priority, weight = srv.weight,
                        "SRV record (STARTTLS)");
                    endpoints.push(XmppEndpoint {
                        host: target,
                        port: srv.port,
                        mode: ConnectionMode::Tcp,
                        domain: Some(domain.to_string()),
                    });
                }
                info!(domain, count = endpoints.len() - xmpps_count, lookup_ms,
                    "SRV resolved (STARTTLS)");
            } else {
                info!(domain, srv = %srv_name, lookup_ms, "SRV lookup returned empty results");
            }
        }
        Err(e) => {
            info!(
                domain,
                srv = %srv_name,
                lookup_ms = elapsed_ms(srv_lookup_started),
                error = %e,
                "SRV lookup failed"
            );
        }
    }

    if endpoints.is_empty() {
        // Fallback to direct connection on standard XMPP client port (RFC 6120)
        // No SRV target, so host IS the domain — no separate domain field needed
        warn!(
            domain,
            resolve_total_ms = elapsed_ms(resolve_started),
            "No SRV records found, using fallback: {}:5222 (STARTTLS)",
            domain
        );
        endpoints.push(XmppEndpoint {
            host: domain.to_string(),
            port: 5222,
            mode: ConnectionMode::Tcp,
            domain: None,
        });
    } else {
        info!(
            domain,
            total = endpoints.len(),
            resolve_total_ms = elapsed_ms(resolve_started),
            "SRV resolution complete"
        );
    }

    Ok(endpoints)
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- parse_server_input tests ---

    #[test]
    fn test_parse_tls_uri_with_port() {
        assert_eq!(
            parse_server_input("tls://chat.example.com:5223"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5223,
                ConnectionMode::DirectTls,
                None
            )
        );
    }

    #[test]
    fn test_parse_tls_uri_custom_port() {
        assert_eq!(
            parse_server_input("tls://chat.example.com:5270"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5270,
                ConnectionMode::DirectTls,
                None
            )
        );
    }

    #[test]
    fn test_parse_tls_uri_no_port() {
        assert_eq!(
            parse_server_input("tls://chat.example.com"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5223,
                ConnectionMode::DirectTls,
                None
            )
        );
    }

    #[test]
    fn test_parse_tcp_uri_with_port() {
        assert_eq!(
            parse_server_input("tcp://chat.example.com:5222"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5222,
                ConnectionMode::Tcp,
                None
            )
        );
    }

    #[test]
    fn test_parse_tcp_uri_no_port() {
        assert_eq!(
            parse_server_input("tcp://chat.example.com"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5222,
                ConnectionMode::Tcp,
                None
            )
        );
    }

    // --- IPv6 literal tests ---
    // A bracketed IPv6 host must be stored WITHOUT brackets: lookup_host and the
    // TLS server-name expect the bare address; brackets are only syntax for the
    // combined `[host]:port` form.

    #[test]
    fn test_parse_bracketed_ipv6_host_port() {
        assert_eq!(
            parse_server_input("[::1]:5222"),
            ParsedServer::Direct("::1".to_string(), 5222, ConnectionMode::Tcp, None)
        );
    }

    #[test]
    fn test_parse_bracketed_ipv6_tls_uri() {
        assert_eq!(
            parse_server_input("tls://[2001:db8::1]:5223"),
            ParsedServer::Direct(
                "2001:db8::1".to_string(),
                5223,
                ConnectionMode::DirectTls,
                None
            )
        );
    }

    #[test]
    fn test_parse_bracketed_ipv6_tcp_uri() {
        assert_eq!(
            parse_server_input("tcp://[fe80::1]:5222"),
            ParsedServer::Direct("fe80::1".to_string(), 5222, ConnectionMode::Tcp, None)
        );
    }

    #[test]
    fn test_parse_bracketed_ipv6_no_port_defaults() {
        // No explicit port → tls:// defaults to 5223, still debracketed.
        assert_eq!(
            parse_server_input("tls://[::1]"),
            ParsedServer::Direct("::1".to_string(), 5223, ConnectionMode::DirectTls, None)
        );
    }

    #[test]
    fn test_parse_host_port_5223_is_tls() {
        // Port 5223 is conventionally direct TLS
        assert_eq!(
            parse_server_input("chat.example.com:5223"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5223,
                ConnectionMode::DirectTls,
                None
            )
        );
    }

    #[test]
    fn test_parse_host_port_5222_is_tcp() {
        assert_eq!(
            parse_server_input("chat.example.com:5222"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5222,
                ConnectionMode::Tcp,
                None
            )
        );
    }

    #[test]
    fn test_parse_host_port_custom_is_tcp() {
        // Non-standard port defaults to STARTTLS mode
        assert_eq!(
            parse_server_input("chat.example.com:5280"),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5280,
                ConnectionMode::Tcp,
                None
            )
        );
    }

    #[test]
    fn test_parse_bare_domain() {
        assert_eq!(
            parse_server_input("process-one.net"),
            ParsedServer::Domain("process-one.net".to_string())
        );
    }

    #[test]
    fn test_parse_bare_domain_with_whitespace() {
        assert_eq!(
            parse_server_input("  process-one.net  "),
            ParsedServer::Domain("process-one.net".to_string())
        );
    }

    #[test]
    fn test_parse_tls_uri_with_whitespace() {
        assert_eq!(
            parse_server_input("  tls://chat.example.com:5223  "),
            ParsedServer::Direct(
                "chat.example.com".to_string(),
                5223,
                ConnectionMode::DirectTls,
                None
            )
        );
    }

    // --- parse_server_input with ?domain= parameter ---

    #[test]
    fn test_parse_tls_uri_with_domain() {
        assert_eq!(
            parse_server_input("tls://v6.mdosch.de:5223?domain=diebesban.de"),
            ParsedServer::Direct(
                "v6.mdosch.de".to_string(),
                5223,
                ConnectionMode::DirectTls,
                Some("diebesban.de".to_string())
            )
        );
    }

    #[test]
    fn test_parse_tcp_uri_with_domain() {
        assert_eq!(
            parse_server_input("tcp://v4.mdosch.de:5222?domain=diebesban.de"),
            ParsedServer::Direct(
                "v4.mdosch.de".to_string(),
                5222,
                ConnectionMode::Tcp,
                Some("diebesban.de".to_string())
            )
        );
    }

    #[test]
    fn test_parse_tls_uri_with_domain_no_port() {
        assert_eq!(
            parse_server_input("tls://v6.mdosch.de?domain=diebesban.de"),
            ParsedServer::Direct(
                "v6.mdosch.de".to_string(),
                5223,
                ConnectionMode::DirectTls,
                Some("diebesban.de".to_string())
            )
        );
    }

    // --- to_ascii_host() tests ---

    /// The bug from #1042: a Unicode domain reaches rustls, which rejects it with
    /// "invalid dns name". `to_ascii_host` must yield the A-label instead.
    #[test]
    fn test_to_ascii_host_converts_unicode_to_a_label() {
        assert_eq!(to_ascii_host("ツ.com").unwrap(), "xn--bdk.com");
        assert_eq!(to_ascii_host("xmpp.ツ.com").unwrap(), "xmpp.xn--bdk.com");
    }

    /// Already-ASCII names must survive untouched, so the conversion can sit on
    /// the hot path for every connection without changing existing behaviour.
    #[test]
    fn test_to_ascii_host_passes_through_ascii() {
        assert_eq!(to_ascii_host("example.com").unwrap(), "example.com");
        assert_eq!(
            to_ascii_host("chat.process-one.net").unwrap(),
            "chat.process-one.net"
        );
        assert_eq!(to_ascii_host("localhost").unwrap(), "localhost");
    }

    /// A-labels are already the target form; converting twice must be a no-op.
    #[test]
    fn test_to_ascii_host_is_idempotent_on_a_labels() {
        assert_eq!(to_ascii_host("xn--bdk.com").unwrap(), "xn--bdk.com");
    }

    /// IP literals go through the same code path (`ParsedServer::Direct` keeps
    /// them as `host`), so they must not be mangled or rejected. IPv6 arrives
    /// already debracketed.
    #[test]
    fn test_to_ascii_host_preserves_ip_literals() {
        assert_eq!(to_ascii_host("127.0.0.1").unwrap(), "127.0.0.1");
        assert_eq!(to_ascii_host("::1").unwrap(), "::1");
    }

    /// Regression guard: hostnames that connect today must keep connecting.
    /// Underscores and trailing dots are not valid IDNA but are common in the
    /// wild, and `domain_to_ascii` (non-strict) lets them through.
    #[test]
    fn test_to_ascii_host_accepts_non_idna_hostnames() {
        assert_eq!(to_ascii_host("my_host.local").unwrap(), "my_host.local");
        assert_eq!(to_ascii_host("example.com.").unwrap(), "example.com.");
    }

    /// DNS and certificate matching are case-insensitive, so lowercasing (which
    /// IDNA does as part of mapping) is safe and expected.
    #[test]
    fn test_to_ascii_host_lowercases() {
        assert_eq!(to_ascii_host("EXAMPLE.com").unwrap(), "example.com");
    }

    // --- XmppEndpoint::tls_name() tests ---

    #[test]
    fn test_endpoint_tls_name_with_domain() {
        let ep = XmppEndpoint {
            host: "v6.mdosch.de".to_string(),
            port: 5223,
            mode: ConnectionMode::DirectTls,
            domain: Some("diebesban.de".to_string()),
        };
        assert_eq!(ep.tls_name(), "diebesban.de");
    }

    #[test]
    fn test_endpoint_tls_name_without_domain() {
        let ep = XmppEndpoint {
            host: "chat.example.com".to_string(),
            port: 5223,
            mode: ConnectionMode::DirectTls,
            domain: None,
        };
        assert_eq!(ep.tls_name(), "chat.example.com");
    }

    // --- split_domain_param tests ---

    #[test]
    fn test_split_domain_param_with_domain() {
        let (host_port, domain) = split_domain_param("v6.mdosch.de:5223?domain=diebesban.de");
        assert_eq!(host_port, "v6.mdosch.de:5223");
        assert_eq!(domain, Some("diebesban.de".to_string()));
    }

    #[test]
    fn test_split_domain_param_without_domain() {
        let (host_port, domain) = split_domain_param("chat.example.com:5223");
        assert_eq!(host_port, "chat.example.com:5223");
        assert_eq!(domain, None);
    }

    #[test]
    fn test_split_domain_param_unknown_param() {
        let (host_port, domain) = split_domain_param("host:5223?other=value");
        assert_eq!(host_port, "host:5223");
        assert_eq!(domain, None);
    }

    // --- resolve_xmpp_server tests ---

    #[tokio::test]
    async fn test_resolve_nonexistent_domain_returns_fallback() {
        let endpoints =
            resolve_xmpp_server("this-domain-definitely-does-not-exist-xmpp-test.example")
                .await
                .unwrap();
        assert_eq!(endpoints.len(), 1);
        assert_eq!(
            endpoints[0].host,
            "this-domain-definitely-does-not-exist-xmpp-test.example"
        );
        assert_eq!(endpoints[0].port, 5222);
        assert_eq!(endpoints[0].mode, ConnectionMode::Tcp);
        assert_eq!(endpoints[0].domain, None);
    }

    #[tokio::test]
    async fn test_resolve_returns_vec() {
        // Any domain — the important thing is that we get a Vec back, not a single endpoint
        let endpoints = resolve_xmpp_server("nonexistent-srv-test.example")
            .await
            .unwrap();
        assert!(!endpoints.is_empty(), "Should return at least one endpoint (fallback)");
    }
}
