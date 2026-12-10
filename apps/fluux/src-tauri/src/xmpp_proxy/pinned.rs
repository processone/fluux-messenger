//! One server certificate an account trusts, by the exact fingerprint of the certificate shown to the person.
//!
//! The pinned verifier compares the exact SHA-256 of the server's own certificate,
//! then checks its name, its dates and the handshake signature. It builds no chain
//! with the pin as a root: rustls-webpki refuses a self-signed authority certificate
//! as the server's own (`CaUsedAsEndEntity`), which is exactly what a self-signed
//! server sends.

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, Error, SignatureScheme};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

/// What the person is shown and compares: the server certificate's own SHA-256.
pub(crate) fn fingerprint(der: &[u8]) -> String {
    Sha256::digest(der)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// A pasted fingerprint ignores case, colons and spaces and must be exactly 64 hex digits.
pub(crate) fn normalize_fingerprint(input: &str) -> Option<String> {
    let digits: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ':')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    (digits.len() == 64 && digits.bytes().all(|b| b.is_ascii_hexdigit())).then_some(digits)
}

/// Validity of a certificate as unix seconds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Validity {
    pub not_before: i64,
    pub not_after: i64,
}

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (length, rest) = if first < 0x80 {
        (first as usize, rest)
    } else {
        let count = (first & 0x7f) as usize;
        if count == 0 || count > 4 || rest.len() < count {
            return None;
        }
        let length = rest[..count]
            .iter()
            .fold(0usize, |acc, byte| (acc << 8) | *byte as usize);
        (length, &rest[count..])
    };
    (rest.len() >= length).then(|| (tag, &rest[..length], &rest[length..]))
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn parse_time(tag: u8, content: &[u8]) -> Option<i64> {
    let text = std::str::from_utf8(content).ok()?;
    let (year, rest) = match tag {
        // RFC 5280 4.1.2.5.1: two-digit years 50-99 are 19xx, 00-49 are 20xx.
        0x17 => {
            let two: i64 = text.get(..2)?.parse().ok()?;
            (if two >= 50 { 1900 + two } else { 2000 + two }, text.get(2..)?)
        }
        0x18 => (text.get(..4)?.parse().ok()?, text.get(4..)?),
        _ => return None,
    };
    let rest = rest.strip_suffix('Z')?;
    if rest.len() != 10 || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let field = |start: usize| rest[start..start + 2].parse::<i64>().ok();
    let (month, day, hour, minute, second) = (field(0)?, field(2)?, field(4)?, field(6)?, field(8)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

/// Reads notBefore and notAfter from an X.509 certificate, or None when it is malformed.
pub(crate) fn validity(der: &[u8]) -> Option<Validity> {
    let (_, certificate, _) = read_tlv(der)?;
    let (_, tbs, _) = read_tlv(certificate)?;
    let mut rest = tbs;
    let (tag, _, after) = read_tlv(rest)?;
    // The optional [0] version comes before the serial number.
    rest = if tag == 0xa0 { after } else { rest };
    let (_, _, rest) = read_tlv(rest)?; // serial
    let (_, _, rest) = read_tlv(rest)?; // signature algorithm
    let (_, _, rest) = read_tlv(rest)?; // issuer
    let (_, validity, _) = read_tlv(rest)?;
    let (not_before_tag, not_before, rest) = read_tlv(validity)?;
    let (not_after_tag, not_after, _) = read_tlv(rest)?;
    Some(Validity {
        not_before: parse_time(not_before_tag, not_before)?,
        not_after: parse_time(not_after_tag, not_after)?,
    })
}

/// The name and date checks every trusted certificate must still pass.
pub(crate) fn name_and_dates_ok(
    leaf: &CertificateDer<'_>,
    name: &ServerName<'_>,
    now: UnixTime,
) -> Result<Validity, Error> {
    let end_entity = webpki::EndEntityCert::try_from(leaf)
        .map_err(|_| Error::InvalidCertificate(CertificateError::BadEncoding))?;
    end_entity
        .verify_is_valid_for_subject_name(name)
        .map_err(|_| Error::InvalidCertificate(CertificateError::NotValidForName))?;
    let dates = validity(leaf).ok_or(Error::InvalidCertificate(CertificateError::BadEncoding))?;
    if now.as_secs() as i64 > dates.not_after {
        return Err(Error::InvalidCertificate(CertificateError::Expired));
    }
    if (now.as_secs() as i64) < dates.not_before {
        return Err(Error::InvalidCertificate(CertificateError::NotValidYet));
    }
    Ok(dates)
}

/// The refused certificate a person may review: an unknown issuer whose name and dates are fine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Presented {
    pub fingerprint: String,
    /// Present only when the name and the dates are fine, which is what makes it reviewable.
    pub validity: Option<Validity>,
}

pub(crate) type PresentedSlot = Arc<Mutex<Option<Presented>>>;

/// A self-signed certificate that also says it is an authority (the usual output of
/// `openssl req -x509`) reaches webpki as an authority used as the server's own, before
/// any issuer is looked up. For the person it is the same case as an unknown issuer.
fn is_unknown_issuer(error: &Error) -> bool {
    match error {
        Error::InvalidCertificate(CertificateError::UnknownIssuer) => true,
        Error::InvalidCertificate(CertificateError::Other(other)) => {
            format!("{other:?}").contains("CaUsedAsEndEntity")
        }
        _ => false,
    }
}

/// Wraps the normal verifier. The refusal is returned unchanged; only an unknown issuer
/// with a matching name and valid dates is remembered, so name mismatch, expiry and bad
/// signatures never reach a Review step.
#[derive(Debug)]
pub(crate) struct CapturingVerifier {
    inner: Arc<dyn ServerCertVerifier>,
    slot: PresentedSlot,
}

impl CapturingVerifier {
    pub(crate) fn new(inner: Arc<dyn ServerCertVerifier>, slot: PresentedSlot) -> Self {
        Self { inner, slot }
    }
}

impl ServerCertVerifier for CapturingVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let result =
            self.inner
                .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now);
        if result.as_ref().is_err_and(is_unknown_issuer) {
            if let Ok(validity) = name_and_dates_ok(end_entity, server_name, now) {
                *self.slot.lock().unwrap() = Some(Presented {
                    fingerprint: fingerprint(end_entity),
                    validity: Some(validity),
                });
            }
        }
        result
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// Marker the handshake error carries for a pinned account whose server sent another certificate.
pub(crate) const CHANGED_MARKER: &str = "certificate changed";

/// Accepts exactly one certificate. `changed` receives what the server sent instead.
#[derive(Debug)]
pub(crate) struct PinnedVerifier {
    provider: Arc<rustls::crypto::CryptoProvider>,
    pin: String,
    changed: PresentedSlot,
}

impl PinnedVerifier {
    pub(crate) fn new(
        provider: Arc<rustls::crypto::CryptoProvider>,
        pin: String,
        changed: PresentedSlot,
    ) -> Self {
        Self {
            provider,
            pin,
            changed,
        }
    }
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let presented = fingerprint(end_entity);
        if presented != self.pin {
            *self.changed.lock().unwrap() = Some(Presented {
                fingerprint: presented.clone(),
                validity: name_and_dates_ok(end_entity, server_name, now).ok(),
            });
            return Err(Error::General(format!(
                "{CHANGED_MARKER}: the server sent {presented}"
            )));
        }
        name_and_dates_ok(end_entity, server_name, now)?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::super::pinned_fixtures::{self as fx, Fixture};
    use super::*;
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::PrivateKeyDer;
    use tokio::io::AsyncWriteExt;
    use tokio_rustls::{TlsAcceptor, TlsConnector};

    const NAME: &str = "chat.fixture.test";

    fn der(pem: &str) -> CertificateDer<'static> {
        CertificateDer::from_pem_slice(pem.as_bytes()).unwrap()
    }

    fn provider() -> Arc<rustls::crypto::CryptoProvider> {
        crate::tls::init_crypto_provider();
        rustls::crypto::CryptoProvider::get_default().unwrap().clone()
    }

    fn pin_of(fixture: &Fixture) -> String {
        fingerprint(&der(fixture.cert))
    }

    /// A real handshake over an in-memory pipe, so the signature check runs too.
    async fn handshake(
        verifier: Arc<dyn ServerCertVerifier>,
        chain: Vec<CertificateDer<'static>>,
        key: &Fixture,
        name: &str,
    ) -> Result<(), String> {
        // `CertifiedKey::new` does not check that the key belongs to the certificate, which
        // lets a test present one certificate and sign with another key.
        let signing_key = provider()
            .key_provider
            .load_private_key(PrivateKeyDer::from_pem_slice(key.key.as_bytes()).unwrap())
            .unwrap();
        let server_config = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(rustls::sign::SingleCertAndKey::from(
                rustls::sign::CertifiedKey::new(chain, signing_key),
            )));
        let client_config = rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        let (client_io, server_io) = tokio::io::duplex(16 * 1024);
        let server = tokio::spawn(async move {
            if let Ok(mut stream) = TlsAcceptor::from(Arc::new(server_config)).accept(server_io).await {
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

    fn pinned(pin: &str) -> (Arc<dyn ServerCertVerifier>, PresentedSlot) {
        let slot = PresentedSlot::default();
        (
            Arc::new(PinnedVerifier::new(provider(), pin.to_owned(), slot.clone())),
            slot,
        )
    }

    // The approved identity-line spec: a self-signed server certificate with the exact
    // fingerprint, name, dates and handshake signature signs in with no chain built.
    #[tokio::test]
    async fn the_exact_self_signed_certificate_is_accepted() {
        let (verifier, _) = pinned(&pin_of(&fx::SELF));
        handshake(verifier, vec![der(fx::SELF.cert)], &fx::SELF, NAME)
            .await
            .unwrap();
    }

    // The approved scope includes a private-authority leaf: the pin is the leaf's, and the
    // authority the server also sends is not what is trusted.
    #[tokio::test]
    async fn a_private_authority_leaf_is_accepted_by_its_own_fingerprint_only() {
        let chain = || vec![der(fx::LEAF.cert), der(fx::CA_CERT)];
        let (verifier, _) = pinned(&pin_of(&fx::LEAF));
        handshake(verifier, chain(), &fx::LEAF, NAME).await.unwrap();

        // Pinning the authority's fingerprint does not trust the leaf it issued.
        let (verifier, _) = pinned(&fingerprint(&der(fx::CA_CERT)));
        let error = handshake(verifier, chain(), &fx::LEAF, NAME).await.unwrap_err();
        assert!(error.contains(CHANGED_MARKER), "{error}");
    }

    // The approved change rule: any other certificate stops sign-in as changed, and the
    // refused one is kept so the person can compare both fingerprints.
    #[tokio::test]
    async fn another_certificate_for_the_same_name_is_a_change() {
        let (verifier, slot) = pinned(&pin_of(&fx::SELF));
        let error = handshake(verifier, vec![der(fx::SECOND.cert)], &fx::SECOND, NAME)
            .await
            .unwrap_err();
        assert!(error.contains(CHANGED_MARKER), "{error}");
        let seen = slot.lock().unwrap().clone().unwrap();
        assert_eq!(seen.fingerprint, pin_of(&fx::SECOND));
        assert!(seen.validity.is_some());
    }

    // The approved done-when: wrong name and expired dates are refused even for the exact pin.
    #[tokio::test]
    async fn the_pin_never_overrides_the_name_or_the_dates() {
        let (verifier, _) = pinned(&pin_of(&fx::OTHER));
        let error = handshake(verifier, vec![der(fx::OTHER.cert)], &fx::OTHER, NAME)
            .await
            .unwrap_err();
        assert!(error.to_lowercase().contains("notvalidforname") || error.contains("not valid for"), "{error}");

        let (verifier, _) = pinned(&pin_of(&fx::EXPIRED));
        let error = handshake(verifier, vec![der(fx::EXPIRED.cert)], &fx::EXPIRED, NAME)
            .await
            .unwrap_err();
        assert!(error.to_lowercase().contains("expired"), "{error}");
    }

    // The approved proof: the handshake signature must come from the pinned certificate's key.
    #[tokio::test]
    async fn the_handshake_signature_must_match_the_pinned_certificate() {
        let (verifier, _) = pinned(&pin_of(&fx::SELF));
        let error = handshake(verifier, vec![der(fx::SELF.cert)], &fx::SECOND, NAME)
            .await
            .unwrap_err();
        assert!(error.to_lowercase().contains("signature") || error.contains("BadSignature"), "{error}");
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
        assert_eq!(seen.fingerprint, pin_of(&fx::SELF));

        let (verifier, slot) = capturing();
        handshake(verifier, vec![der(fx::LEAF.cert), der(fx::CA_CERT)], &fx::LEAF, NAME)
            .await
            .unwrap_err();
        assert_eq!(slot.lock().unwrap().clone().unwrap().fingerprint, pin_of(&fx::LEAF));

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
        assert_eq!(normalize_fingerprint(&format!("  {} ", digits)), Some(digits.clone()));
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
            Some(Validity { not_before: 1_577_836_800, not_after: 4_733_510_400 })
        );
        assert_eq!(
            validity(&der(fx::EXPIRED.cert)),
            Some(Validity { not_before: 946_684_800, not_after: 978_307_200 })
        );
        assert_eq!(validity(b"not a certificate"), None);
    }
}
