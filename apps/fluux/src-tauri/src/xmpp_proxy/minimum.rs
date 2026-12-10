use rustls::{ClientConfig, ConfigBuilder, WantsVerifier};
use std::sync::Arc;
use tls_trust_policy::{classify, Evidence, Identity, Minimum, HYBRID_GROUPS};

pub(crate) fn parse(value: u8) -> Result<Minimum, String> {
    Minimum::from_level(value).ok_or_else(|| {
        "Minimum connection level is invalid; choose a supported minimum explicitly".into()
    })
}

pub(super) fn matches_request(
    query: Option<&str>,
    minimum: Minimum,
    listener: Option<&str>,
) -> bool {
    let mut requested_minimum = None;
    let mut requested_listener = None;
    let Ok(endpoint) = tauri::Url::parse(&format!("ws://localhost/?{}", query.unwrap_or("")))
    else {
        return false;
    };
    for (name, value) in endpoint.query_pairs() {
        let destination = match name.as_ref() {
            "fluux-minimum" => &mut requested_minimum,
            "fluux-listener" => &mut requested_listener,
            _ => continue,
        };
        if destination.replace(value.into_owned()).is_some() {
            return false;
        }
    }
    let requested = match requested_minimum {
        Some(value) => match value.parse::<u8>().ok().and_then(|value| parse(value).ok()) {
            Some(value) => value,
            None => return false,
        },
        None => Minimum::None,
    };
    requested == minimum && listener.is_none_or(|id| requested_listener.as_deref() == Some(id))
}

pub(super) fn builder(
    minimum: Minimum,
) -> Result<ConfigBuilder<ClientConfig, WantsVerifier>, String> {
    if minimum == Minimum::None {
        return Ok(ClientConfig::builder());
    }
    if super::is_insecure_tls() {
        return Err("Minimum connection level requires server identity verification".into());
    }
    // Mobile builds use the same policy intersection; ring offers no hybrid group,
    // so Level 3 fails closed there until a hybrid-capable provider is qualified.
    {
        let mut provider = (**rustls::crypto::CryptoProvider::get_default()
            .ok_or("TLS provider is not initialized")?)
        .clone();
        let versions: Vec<_> = rustls::ALL_VERSIONS
            .iter()
            .copied()
            .filter(|v| minimum.allows_version(v.version.into()))
            .collect();
        provider.cipher_suites.retain(|suite| {
            versions
                .iter()
                .any(|v| minimum.allows_suite(v.version.into(), suite.suite().into()))
        });
        // Production defaults omit one supported hybrid. Strict offers intersect all
        // provider capabilities with the policy, without changing process-wide defaults.
        #[cfg(feature = "production-tls")]
        let supported = rustls::crypto::aws_lc_rs::ALL_KX_GROUPS;
        #[cfg(not(feature = "production-tls"))]
        let supported = rustls::crypto::ring::ALL_KX_GROUPS;
        provider.kx_groups = supported
            .iter()
            .copied()
            .filter(|group| {
                versions
                    .iter()
                    .any(|v| minimum.allows_group(v.version.into(), group.name().into()))
            })
            .collect();
        provider.kx_groups.sort_by_key(|group| {
            HYBRID_GROUPS
                .iter()
                .position(|id| *id == u16::from(group.name()))
                .unwrap_or(usize::MAX)
        });
        if provider.kx_groups.is_empty() || provider.cipher_suites.is_empty() {
            return Err("Minimum connection level is unsupported by this TLS provider".into());
        }
        ClientConfig::builder_with_provider(Arc::new(provider))
            .with_protocol_versions(&versions)
            .map_err(|error| format!("Minimum connection level cannot be configured: {error}"))
    }
}

/// Levels this build can actually offer, for the interface selector. The
/// provider intersection is the capability test, so a provider update cannot
/// advertise a level the connector then refuses. A mobile build lists nothing
/// until it opts in after device qualification, and then only the classical
/// levels: hybrid needs its own proof on that platform's actual build.
pub(crate) fn available_levels() -> Vec<u8> {
    levels_for(
        cfg!(any(target_os = "ios", target_os = "android")),
        cfg!(feature = "mobile-minimum-qualified"),
    )
}

fn levels_for(mobile: bool, qualified: bool) -> Vec<u8> {
    if mobile && !qualified {
        return Vec::new();
    }
    (1..=if mobile { 2u8 } else { 3 })
        .filter(|level| parse(*level).and_then(builder).is_ok())
        .collect()
}

pub(super) fn handshake_error_class(error: &std::io::Error, minimum: Minimum) -> &'static str {
    let tls_error = error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>());
    if minimum != Minimum::None
        && matches!(
            tls_error,
            Some(rustls::Error::PeerIncompatible(_))
                | Some(rustls::Error::AlertReceived(
                    rustls::AlertDescription::HandshakeFailure
                        | rustls::AlertDescription::ProtocolVersion
                        | rustls::AlertDescription::InsufficientSecurity
                ))
        )
    {
        "minimum-level"
    } else {
        super::classify_tls_error(&error.to_string())
    }
}

pub(crate) fn bind_service_identity(
    endpoints: &mut [super::XmppEndpoint],
    domain: Option<&str>,
    explicit_identity: bool,
) -> Result<(), String> {
    let identity = domain.ok_or("Minimum connection level requires an XMPP service identity")?;
    let to_name = |domain: &str| {
        let encoded = super::to_ascii_host(domain)?;
        tls_trust_policy::certificate_pin::certificate_name(&encoded)
            .map(str::to_owned)
            .ok_or_else(|| "Invalid XMPP certificate domain".to_owned())
    };
    let identity_ascii = to_name(identity)?;
    for endpoint in endpoints {
        if explicit_identity
            && endpoint.domain.as_ref().is_some_and(|domain| {
                to_name(domain).ok().as_ref() != Some(&identity_ascii)
            })
        {
            return Err("Minimum connection level forbids changing the XMPP service identity (tls-error: minimum-level)".into());
        }
        // A custom routing domain or SRV target is not the account's trust identity.
        endpoint.domain = Some(identity.to_owned());
    }
    Ok(())
}

pub(super) fn enforce(
    connection: &rustls::ClientConnection,
    minimum: Minimum,
    pinned: bool,
) -> Result<(), String> {
    let evidence = Evidence {
        encrypted: true,
        identity: if super::is_insecure_tls() {
            Identity::Bypassed
        } else if pinned {
            Identity::Pinned
        } else {
            Identity::Verified
        },
        version: connection.protocol_version().map(u16::from),
        group: connection
            .negotiated_key_exchange_group()
            .map(|g| g.name().into()),
        suite: connection
            .negotiated_cipher_suite()
            .map(|s| s.suite().into()),
    };
    if minimum.accepts(classify(evidence).status) {
        Ok(())
    } else {
        Err("Connection refused before sign-in: minimum connection level was not met (tls-error: minimum-level)".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(minimum: Minimum) -> Result<rustls::ClientConnection, String> {
        crate::tls::init_crypto_provider();
        let config = builder(minimum)?
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth();
        rustls::ClientConnection::new(Arc::new(config), "xmpp.fixture.test".try_into().unwrap())
            .map_err(|error| error.to_string())
    }

    fn words(bytes: &[u8]) -> Vec<u16> {
        bytes
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect()
    }

    // The accepted offer contract is checked on rustls' emitted ClientHello,
    // not by asserting that the adapter retained its own input configuration.
    #[test]
    fn numbered_offers_intersect_the_shared_policy() {
        for floor in [Minimum::Level1, Minimum::Level2, Minimum::Level3] {
            let mut connection = match client(floor) {
                Ok(connection) => connection,
                Err(error) if floor == Minimum::Level3 && !cfg!(feature = "production-tls") => {
                    assert!(error.contains("unsupported"));
                    continue;
                }
                Err(error) => panic!("{error}"),
            };
            let mut wire = Vec::new();
            connection.write_tls(&mut wire).unwrap();
            assert_eq!(wire[0], 22);
            assert_eq!(wire[5], 1);
            let mut offset = 5 + 4 + 2 + 32;
            offset += 1 + wire[offset] as usize;
            let suite_bytes = u16::from_be_bytes([wire[offset], wire[offset + 1]]) as usize;
            offset += 2;
            // RFC 5746 SCSV signals secure renegotiation; it is not a negotiable cipher.
            let suites: Vec<_> = words(&wire[offset..offset + suite_bytes])
                .into_iter()
                .filter(|suite| {
                    *suite != u16::from(rustls::CipherSuite::TLS_EMPTY_RENEGOTIATION_INFO_SCSV)
                })
                .collect();
            offset += suite_bytes;
            offset += 1 + wire[offset] as usize;
            let extension_bytes = u16::from_be_bytes([wire[offset], wire[offset + 1]]) as usize;
            offset += 2;
            let end = offset + extension_bytes;
            let mut versions = Vec::new();
            let mut groups = Vec::new();
            while offset < end {
                let kind = u16::from_be_bytes([wire[offset], wire[offset + 1]]);
                let size = u16::from_be_bytes([wire[offset + 2], wire[offset + 3]]) as usize;
                offset += 4;
                let extension = &wire[offset..offset + size];
                if kind == 43 {
                    versions = words(&extension[1..]);
                }
                if kind == 10 {
                    groups = words(&extension[2..]);
                }
                offset += size;
            }
            assert!(!versions.is_empty() && !groups.is_empty() && !suites.is_empty());
            assert!(versions
                .iter()
                .all(|version| floor.allows_version(*version)));
            assert!(groups.iter().all(|group| versions
                .iter()
                .any(|version| floor.allows_group(*version, *group))));
            assert!(
                suites.iter().all(|suite| versions
                    .iter()
                    .any(|version| floor.allows_suite(*version, *suite))),
                "offered suites: {suites:x?}"
            );
            if floor == Minimum::Level3 {
                assert_eq!(groups, HYBRID_GROUPS);
            }
        }
    }

    // Numbered starts must retire even a same-policy listener; IPC failures may
    // leave one running after the frontend has discarded its cached URL.
    #[tokio::test]
    async fn native_reuse_does_not_cross_a_numbered_attempt() {
        let server = "tls://127.0.0.1:5223";
        for floor in [Minimum::None, Minimum::Level1] {
            let mut proxy = super::super::XmppProxy::new();
            proxy.minimum = floor;
            proxy.start(server.to_owned()).await.unwrap();
            assert_eq!(proxy.reusable(server, floor, &None, ""), floor == Minimum::None);
            proxy.stop().await.unwrap();
        }
    }

    // A selected minimum must not turn a network outage into a policy verdict.
    #[test]
    fn network_failures_remain_distinct_from_incompatible_tls() {
        let reset = std::io::Error::from(std::io::ErrorKind::ConnectionReset);
        assert_eq!(handshake_error_class(&reset, Minimum::Level3), "refused");
        let incompatible = std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            rustls::Error::AlertReceived(rustls::AlertDescription::ProtocolVersion),
        );
        assert_eq!(
            handshake_error_class(&incompatible, Minimum::Level3),
            "minimum-level"
        );
        assert_eq!(handshake_error_class(&incompatible, Minimum::None), "other");
    }

    // The accepted service-identity contract separates routing from authentication.
    #[test]
    fn custom_routing_cannot_replace_the_account_identity() {
        let mut endpoints = [super::super::XmppEndpoint {
            host: "127.0.0.1".into(),
            port: 5223,
            mode: super::super::ConnectionMode::DirectTls,
            domain: Some("localhost".into()),
        }];
        bind_service_identity(&mut endpoints, Some("xmpp.fixture.test"), false).unwrap();
        assert_eq!(endpoints[0].tls_name(), "xmpp.fixture.test");
        endpoints[0].domain = Some("localhost".into());
        assert!(bind_service_identity(&mut endpoints, Some("xmpp.fixture.test"), true).is_err());
        endpoints[0].domain = Some("xn--bcher-kva.example".into());
        bind_service_identity(&mut endpoints, Some("BÜCHER.example。"), true).unwrap();
        assert_eq!(endpoints[0].tls_name(), "BÜCHER.example。");
        assert!(bind_service_identity(&mut endpoints, None, false).is_err());
    }

    // Strict starts cannot attach to a delayed IPC listener, including one
    // whose ephemeral port was reassigned after a newer start completed.
    #[tokio::test]
    async fn stale_listener_or_floor_is_refused_before_any_xmpp_frame() {
        use futures_util::StreamExt;
        use tokio_tungstenite::{connect_async, tungstenite::Message};
        for (configured, requested, stale_epoch) in [
            (Minimum::None, 3, false),
            (Minimum::Level1, 3, false),
            (Minimum::Level3, 3, true),
        ] {
            let mut proxy = super::super::XmppProxy::new();
            proxy.minimum = configured;
            let result = proxy.start("tls://127.0.0.1:9".to_owned()).await.unwrap();
            let mut endpoint = tauri::Url::parse(&result.url).unwrap();
            endpoint
                .query_pairs_mut()
                .append_pair("fluux-minimum", &requested.to_string());
            if stale_epoch {
                let epoch = endpoint
                    .query_pairs()
                    .find(|(key, _)| key == "fluux-listener")
                    .unwrap()
                    .1
                    .into_owned();
                assert!(matches_request(endpoint.query(), configured, Some(&epoch)));
                // Keep the nonce well-formed to test ownership, not syntax.
                let retired =
                    uuid::Uuid::from_u128(uuid::Uuid::parse_str(&epoch).unwrap().as_u128() ^ 1)
                        .to_string();
                endpoint
                    .query_pairs_mut()
                    .clear()
                    .append_pair("fluux-minimum", "3")
                    .append_pair("fluux-listener", &retired);
            }
            let (mut socket, _) = connect_async(endpoint.as_str()).await.unwrap();
            let closed = tokio::time::timeout(std::time::Duration::from_secs(1), async {
                while let Some(frame) = socket.next().await {
                    if let Message::Close(Some(frame)) = frame.unwrap() {
                        return frame;
                    }
                }
                panic!("the policy refusal must carry its close reason");
            })
            .await
            .unwrap();
            assert!(closed.reason.contains("minimum-level"));
            proxy.stop().await.unwrap();
        }
        assert!(matches_request(None, Minimum::None, None));
        assert!(!matches_request(
            Some("fluux-minimum=3&fluux-minimum=0"),
            Minimum::None,
            None
        ));
    }

    // The accepted pre-bridge gate must reject an unmeasured socket even if
    // configuration succeeded; no-minimum retains the existing negotiation.
    #[test]
    fn missing_handshake_evidence_cannot_open_a_numbered_bridge() {
        let connection = client(Minimum::None).unwrap();
        assert!(enforce(&connection, Minimum::None, false).is_ok());
        for floor in [Minimum::Level1, Minimum::Level2, Minimum::Level3] {
            assert!(enforce(&connection, floor, false)
                .unwrap_err()
                .contains("before sign-in"));
        }
        assert!(parse(4).is_err());
        assert!(parse(u8::MAX).is_err());
    }

    // The approved plan exposes Level 3 only where the provider can offer a hybrid group:
    // ring has none, and production AWS-LC has both approved groups.
    #[test]
    fn selector_levels_follow_provider_capability() {
        crate::tls::init_crypto_provider();
        let desktop: &[u8] = if cfg!(feature = "production-tls") {
            &[1, 2, 3]
        } else {
            &[1, 2]
        };
        assert_eq!(levels_for(false, false), desktop);
        // An unqualified mobile build offers nothing; a qualified one never lists Level 3.
        assert_eq!(levels_for(true, false), Vec::<u8>::new());
        assert_eq!(levels_for(true, true), [1, 2]);
        // The running build's answer follows its own platform.
        if !cfg!(any(target_os = "ios", target_os = "android")) {
            assert_eq!(available_levels(), desktop);
        }
    }
}
