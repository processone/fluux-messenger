pub(super) use tls_trust_policy::certificate_pin::{
    fingerprint, normalize_fingerprint, spki_fingerprint, CapturingVerifier, Pin, PinnedVerifier,
    Presented, PresentedSlot,
};

#[cfg(all(test, not(any(target_os = "ios", target_os = "android"))))]
mod tests {
    use super::super::pinned_fixtures::{self as fx, Fixture};
    use super::*;
    use rustls::client::danger::ServerCertVerifier;
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
    use std::sync::Arc;
    use tls_trust_policy::certificate_pin::{validity, Validity, CHANGED_MARKER};
    use tokio::io::AsyncWriteExt;
    use tokio_rustls::{TlsAcceptor, TlsConnector};

    const NAME: &str = "chat.fixture.test";

    fn der(pem: &str) -> CertificateDer<'static> {
        CertificateDer::from_pem_slice(pem.as_bytes()).unwrap()
    }

    fn provider() -> Arc<rustls::crypto::CryptoProvider> {
        crate::tls::init_crypto_provider();
        rustls::crypto::CryptoProvider::get_default()
            .unwrap()
            .clone()
    }

    fn pin_of(fixture: &Fixture) -> String {
        fingerprint(&der(fixture.cert))
    }

    async fn handshake(
        verifier: Arc<dyn ServerCertVerifier>,
        chain: Vec<CertificateDer<'static>>,
        key: &Fixture,
        name: &str,
    ) -> Result<(), String> {
        handshake_version(verifier, chain, key, name, &rustls::version::TLS13).await
    }

    async fn handshake_version(
        verifier: Arc<dyn ServerCertVerifier>,
        chain: Vec<CertificateDer<'static>>,
        key: &Fixture,
        name: &str,
        version: &'static rustls::SupportedProtocolVersion,
    ) -> Result<(), String> {
        // `CertifiedKey::new` does not check that the key belongs to the certificate, which
        // lets a test present one certificate and sign with another key.
        let signing_key = provider()
            .key_provider
            .load_private_key(PrivateKeyDer::from_pem_slice(key.key.as_bytes()).unwrap())
            .unwrap();
        let server_config = rustls::ServerConfig::builder_with_provider(provider())
            .with_protocol_versions(&[version])
            .unwrap()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(rustls::sign::SingleCertAndKey::from(
                rustls::sign::CertifiedKey::new(chain, signing_key),
            )));
        let client_config = rustls::ClientConfig::builder_with_provider(provider())
            .with_protocol_versions(&[version])
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        let (client_io, server_io) = tokio::io::duplex(16 * 1024);
        let server = tokio::spawn(async move {
            if let Ok(mut stream) = TlsAcceptor::from(Arc::new(server_config))
                .accept(server_io)
                .await
            {
                let _ = stream.shutdown().await;
            }
        });
        let result = TlsConnector::from(Arc::new(client_config))
            .connect(ServerName::try_from(name.to_owned()).unwrap(), client_io)
            .await
            .map(|_| ())
            .map_err(|error| error.to_string());
        let _ = server.await;
        result
    }

    fn pinned(pin: Pin) -> (Arc<dyn ServerCertVerifier>, PresentedSlot) {
        let slot = PresentedSlot::default();
        (
            Arc::new(PinnedVerifier::new(provider(), pin, slot.clone())),
            slot,
        )
    }

    // The approved identity-line spec: a self-signed server certificate with the exact
    // fingerprint, name, dates and handshake signature signs in with no chain built.
    #[tokio::test]
    async fn the_exact_self_signed_certificate_is_accepted() {
        let (verifier, _) = pinned(Pin::Leaf(fx::SELF_LEAF.into()));
        handshake(verifier, vec![der(fx::SELF.cert)], &fx::SELF, NAME)
            .await
            .unwrap();
    }

    // The approved scope includes a private-authority leaf: the pin is the leaf's, and the
    // authority the server also sends is not what is trusted.
    #[tokio::test]
    async fn a_private_authority_leaf_is_accepted_by_its_own_fingerprint_only() {
        let chain = || vec![der(fx::LEAF.cert), der(fx::CA_CERT)];
        let (verifier, _) = pinned(Pin::Spki(fx::LEAF_SPKI.into()));
        handshake(verifier, chain(), &fx::LEAF, NAME).await.unwrap();

        // Pinning the authority's fingerprint does not trust the leaf it issued.
        let (verifier, _) = pinned(Pin::Spki(spki_fingerprint(&der(fx::CA_CERT)).unwrap()));
        let error = handshake(verifier, chain(), &fx::LEAF, NAME)
            .await
            .unwrap_err();
        assert!(error.contains(CHANGED_MARKER), "{error}");
    }

    // FLM-1853: the complete DER SPKI remains stable across reissuance, not key rotation.
    #[tokio::test]
    async fn same_key_renewal_connects_and_rotation_keeps_both_digests() {
        let (verifier, slot) = pinned(Pin::Spki(fx::SELF_SPKI.into()));
        handshake(
            verifier.clone(),
            vec![der(fx::RENEWED.cert)],
            &fx::RENEWED,
            NAME,
        )
        .await
        .unwrap();
        assert!(slot.lock().unwrap().is_none());
        let error = handshake(verifier, vec![der(fx::SECOND.cert)], &fx::SECOND, NAME)
            .await
            .unwrap_err();
        assert!(error.contains(CHANGED_MARKER), "{error}");
        let seen = slot.lock().unwrap().clone().unwrap();
        assert_eq!(seen.fingerprint, fx::SECOND_SPKI);
        assert_eq!(seen.leaf_fingerprint, fx::SECOND_LEAF);
        assert!(seen.validity.is_some());
    }

    // The approved done-when: wrong name and expired dates are refused even for the exact pin.
    #[tokio::test]
    async fn the_pin_never_overrides_the_name_or_the_dates() {
        let (verifier, _) = pinned(Pin::Spki(fx::SELF_SPKI.into()));
        let error = handshake(
            verifier,
            vec![der(fx::WRONG_NAME.cert)],
            &fx::WRONG_NAME,
            NAME,
        )
        .await
        .unwrap_err();
        assert!(
            error.to_lowercase().contains("notvalidforname") || error.contains("not valid for"),
            "{error}"
        );

        let (verifier, _) = pinned(Pin::Spki(fx::SELF_SPKI.into()));
        let error = handshake(
            verifier,
            vec![der(fx::WRONG_DATES.cert)],
            &fx::WRONG_DATES,
            NAME,
        )
        .await
        .unwrap_err();
        assert!(error.to_lowercase().contains("expired"), "{error}");
    }

    // The approved proof: the handshake signature must come from the pinned certificate's key.
    #[tokio::test]
    async fn the_handshake_signature_must_match_the_pinned_certificate() {
        for version in [&rustls::version::TLS12, &rustls::version::TLS13] {
            let (verifier, _) = pinned(Pin::Spki(fx::SELF_SPKI.into()));
            let error = handshake_version(
                verifier,
                vec![der(fx::SELF.cert)],
                &fx::SECOND,
                NAME,
                version,
            )
            .await
            .unwrap_err();
            assert!(
                error.to_lowercase().contains("signature"),
                "{version:?}: {error}"
            );
        }
    }

    /// A root unrelated to every fixture, so a verifier has an anchor and refuses as unknown issuer.
    fn webpki_anchor() -> rustls::pki_types::TrustAnchor<'static> {
        let der = Box::leak(Box::new(der(fx::OTHER.cert)));
        webpki::anchor_from_trusted_cert(der).unwrap().to_owned()
    }

    fn capturing() -> (Arc<dyn ServerCertVerifier>, PresentedSlot) {
        let slot = PresentedSlot::default();
        let inner = rustls::client::WebPkiServerVerifier::builder_with_provider(
            Arc::new(rustls::RootCertStore::from_iter([webpki_anchor()])),
            provider(),
        )
        .build()
        .unwrap();
        (Arc::new(CapturingVerifier::new(inner, slot.clone())), slot)
    }

    // Only an unknown issuer with a good name and dates earns a Review step.
    #[tokio::test]
    async fn only_an_unknown_issuer_with_a_good_name_and_dates_is_reviewable() {
        let (verifier, slot) = capturing();
        handshake(verifier, vec![der(fx::SELF.cert)], &fx::SELF, NAME)
            .await
            .unwrap_err();
        let seen = slot.lock().unwrap().clone().unwrap();
        assert_eq!(seen.fingerprint, fx::SELF_SPKI);

        let (verifier, slot) = capturing();
        handshake(
            verifier,
            vec![der(fx::LEAF.cert), der(fx::CA_CERT)],
            &fx::LEAF,
            NAME,
        )
        .await
        .unwrap_err();
        assert_eq!(
            slot.lock().unwrap().clone().unwrap().fingerprint,
            fx::LEAF_SPKI
        );

        for (fixture, name) in [(&fx::OTHER, NAME), (&fx::EXPIRED, NAME)] {
            let (verifier, slot) = capturing();
            handshake(verifier, vec![der(fixture.cert)], fixture, name)
                .await
                .unwrap_err();
            assert!(slot.lock().unwrap().is_none());
        }
    }

    // The fingerprint field's contract: case, colons and spaces never matter; all 64 digits do.
    #[test]
    fn pasted_fingerprints_normalize_to_64_lowercase_digits() {
        let digits = pin_of(&fx::SELF);
        let colons = digits
            .to_uppercase()
            .as_bytes()
            .chunks(2)
            .map(|pair| std::str::from_utf8(pair).unwrap())
            .collect::<Vec<_>>()
            .join(":");
        assert_eq!(normalize_fingerprint(&colons), Some(digits.clone()));
        assert_eq!(
            normalize_fingerprint(&format!("  {} ", digits)),
            Some(digits.clone())
        );
        assert_eq!(normalize_fingerprint(&digits[..63]), None);
        assert_eq!(normalize_fingerprint(&format!("{digits}0")), None);
        assert_eq!(normalize_fingerprint(&format!("g{}", &digits[1..])), None);
        assert_eq!(normalize_fingerprint(""), None);
    }

    // The dates are read from the DER, checked against OpenSSL's own dates for the fixtures.
    #[test]
    fn certificate_dates_are_read_from_the_certificate() {
        assert_eq!(
            validity(&der(fx::SELF.cert)),
            Some(Validity {
                not_before: 1_577_836_800,
                not_after: 4_733_510_400
            })
        );
        assert_eq!(
            validity(&der(fx::EXPIRED.cert)),
            Some(Validity {
                not_before: 946_684_800,
                not_after: 978_307_200
            })
        );
        assert_eq!(validity(b"not a certificate"), None);
    }
}
