//! Native XMPP pins compare the leaf's DER SubjectPublicKeyInfo, or the exact leaf for legacy trust.
//!
//! The verifier still checks the certificate's name, dates and handshake signature. It builds no chain
//! with the pin as a root: rustls-webpki refuses a self-signed authority certificate
//! as the server's own (`CaUsedAsEndEntity`), which is exactly what a self-signed
//! server sends.

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, Error, SignatureScheme};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

/// Canonical TLS identity after IDNA conversion; routing hosts and JID storage are separate.
pub fn certificate_name(encoded: &str) -> Option<&str> {
    if encoded.parse::<std::net::IpAddr>().is_ok() {
        return Some(encoded);
    }
    let host = encoded.strip_suffix('.').unwrap_or(encoded);
    (!host.is_empty()
        && host.split('.').all(|label| !label.is_empty())
        && host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_')))
    .then_some(host)
}

/// SHA-256 of the complete leaf (legacy pins and exact-leaf approval retries).
pub fn fingerprint(der: &[u8]) -> String {
    Sha256::digest(der)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// A pasted fingerprint ignores case, colons and spaces and must be exactly 64 hex digits.
pub fn normalize_fingerprint(input: &str) -> Option<String> {
    let digits: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ':')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    (digits.len() == 64 && digits.bytes().all(|b| b.is_ascii_hexdigit())).then_some(digits)
}

/// Hash the complete DER SPKI, including its algorithm identifier, not just the key bits.
pub fn spki_fingerprint(leaf: &CertificateDer<'_>) -> Result<String, Error> {
    let cert = webpki::EndEntityCert::try_from(leaf)
        .map_err(|_| Error::InvalidCertificate(CertificateError::BadEncoding))?;
    Ok(fingerprint(cert.subject_public_key_info().as_ref()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Pin {
    Leaf(String),
    Spki(String),
}

impl Pin {
    pub fn parse_legacy(value: &str) -> Option<Self> {
        canonical(value).then(|| Self::Leaf(value.to_owned()))
    }

    pub fn parse_tagged(value: &str) -> Option<Self> {
        let (kind, digest) = value.split_once(':')?;
        match kind {
            "leaf-sha256" => Self::parse_legacy(digest),
            "spki-sha256" if canonical(digest) => Some(Self::Spki(digest.to_owned())),
            _ => None,
        }
    }

    pub fn parse_preview(value: &str) -> Option<Self> {
        Self::parse_legacy(value).or_else(|| match Self::parse_tagged(value)? {
            pin @ Self::Spki(_) => Some(pin),
            Self::Leaf(_) => None,
        })
    }

    pub fn digest(&self) -> &str {
        match self {
            Self::Leaf(digest) | Self::Spki(digest) => digest,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Leaf(_) => "leaf-sha256",
            Self::Spki(_) => "spki-sha256",
        }
    }

    pub fn tagged(&self) -> String {
        format!("{}:{}", self.kind(), self.digest())
    }

    pub fn preview_value(&self) -> String {
        match self {
            Self::Leaf(digest) => digest.clone(),
            Self::Spki(_) => self.tagged(),
        }
    }
}

fn canonical(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validity of a certificate as unix seconds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Validity {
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
            (
                if two >= 50 { 1900 + two } else { 2000 + two },
                text.get(2..)?,
            )
        }
        0x18 => (text.get(..4)?.parse().ok()?, text.get(4..)?),
        _ => return None,
    };
    let rest = rest.strip_suffix('Z')?;
    if rest.len() != 10 || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let field = |start: usize| rest[start..start + 2].parse::<i64>().ok();
    let (month, day, hour, minute, second) =
        (field(0)?, field(2)?, field(4)?, field(6)?, field(8)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

/// Reads notBefore and notAfter from an X.509 certificate, or None when it is malformed.
pub fn validity(der: &[u8]) -> Option<Validity> {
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
fn name_and_dates_ok(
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
pub struct Presented {
    pub fingerprint: String,
    pub leaf_fingerprint: String,
    /// Present only when the name and the dates are fine, which is what makes it reviewable.
    pub validity: Option<Validity>,
}

pub type PresentedSlot = Arc<Mutex<Option<Presented>>>;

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

type IssuerCheck = fn(
    &Error,
    &CertificateDer<'_>,
    &[CertificateDer<'_>],
    &ServerName<'_>,
    &[u8],
    UnixTime,
) -> bool;

/// Wraps the normal verifier. The refusal is returned unchanged; only an unknown issuer
/// with a matching name and valid dates is remembered, so name mismatch, expiry and bad
/// signatures never reach a Review step.
#[derive(Debug)]
pub struct CapturingVerifier {
    inner: Arc<dyn ServerCertVerifier>,
    slot: PresentedSlot,
    issuer_check: IssuerCheck,
}

impl CapturingVerifier {
    pub fn new(inner: Arc<dyn ServerCertVerifier>, slot: PresentedSlot) -> Self {
        Self {
            inner,
            slot,
            issuer_check: |error, _, _, _, _, _| is_unknown_issuer(error),
        }
    }

    pub fn with_issuer_check(mut self, check: IssuerCheck) -> Self {
        self.issuer_check = check;
        self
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
        let result = self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        );
        if result.as_ref().is_err_and(|error| {
            (self.issuer_check)(
                error,
                end_entity,
                intermediates,
                server_name,
                ocsp_response,
                now,
            )
        }) {
            if let (Ok(validity), Ok(spki)) = (
                name_and_dates_ok(end_entity, server_name, now),
                spki_fingerprint(end_entity),
            ) {
                *self.slot.lock().unwrap() = Some(Presented {
                    fingerprint: spki,
                    leaf_fingerprint: fingerprint(end_entity),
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

/// Stable error marker for native clients; presentation uses the saved pin's kind.
pub const CHANGED_MARKER: &str = "certificate changed";

/// Accepts only the saved key (or exact leaf). `changed` receives what the server sent instead.
#[derive(Debug)]
pub struct PinnedVerifier {
    provider: Arc<rustls::crypto::CryptoProvider>,
    pin: Pin,
    changed: PresentedSlot,
}

impl PinnedVerifier {
    pub fn new(
        provider: Arc<rustls::crypto::CryptoProvider>,
        pin: Pin,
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
        let spki = spki_fingerprint(end_entity)?;
        let leaf = fingerprint(end_entity);
        let presented = match &self.pin {
            Pin::Leaf(_) => &leaf,
            Pin::Spki(_) => &spki,
        };
        if presented != self.pin.digest() {
            *self.changed.lock().unwrap() = Some(Presented {
                fingerprint: spki,
                leaf_fingerprint: leaf,
                validity: name_and_dates_ok(end_entity, server_name, now).ok(),
            });
            return Err(Error::General(CHANGED_MARKER.to_owned()));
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
