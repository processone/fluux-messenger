use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    boolean::CFBoolean,
    date::CFDate,
    dictionary::{CFDictionary, CFDictionaryRef},
    string::CFString,
};
use rustls::{
    pki_types::{CertificateDer, ServerName, UnixTime},
    CertificateError, Error,
};
use security_framework::{
    certificate::SecCertificate, policy::SecPolicy, secure_transport::SslProtocolSide,
    trust::SecTrust,
};
use security_framework_sys::{
    base::{errSecCreateChainFailed, errSecNotTrusted},
    trust::SecTrustRef,
};

extern "C" {
    fn SecTrustCopyResult(trust: SecTrustRef) -> CFDictionaryRef;
}

pub(super) fn missing_anchor(
    error: &Error,
    leaf: &CertificateDer<'_>,
    intermediates: &[CertificateDer<'_>],
    name: &ServerName<'_>,
    ocsp: &[u8],
    now: UnixTime,
) -> bool {
    matches!(
        error,
        Error::InvalidCertificate(CertificateError::Other(_) | CertificateError::UnknownIssuer)
    ) && diagnose(leaf, intermediates, name, ocsp, now) == Some(true)
}

fn diagnose(
    leaf: &CertificateDer<'_>,
    intermediates: &[CertificateDer<'_>],
    name: &ServerName<'_>,
    ocsp: &[u8],
    now: UnixTime,
) -> Option<bool> {
    let certificates = std::iter::once(leaf)
        .chain(intermediates)
        .map(|der| SecCertificate::from_der(der.as_ref()))
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    let policy = SecPolicy::create_ssl(SslProtocolSide::SERVER, Some(&name.to_str()));
    let mut trust = SecTrust::create_with_certificates(&certificates, &[policy]).ok()?;
    // This second evaluation diagnoses a refusal; it grants no trust and does not fetch issuers.
    trust.set_network_fetch_allowed(false).ok()?;
    const CF_EPOCH_IN_UNIX_SECONDS: u64 = 978_307_200;
    trust
        .set_trust_verify_date(&CFDate::new(
            now.as_secs().checked_sub(CF_EPOCH_IN_UNIX_SECONDS)? as f64,
        ))
        .ok()?;
    if !ocsp.is_empty() {
        trust.set_trust_ocsp_response(std::iter::once(ocsp)).ok()?;
    }
    let code = trust.evaluate_with_error().err()?.code();
    if code != errSecNotTrusted as isize && code != errSecCreateChainFailed as isize {
        return Some(false);
    }
    // The Rust platform verifier turns errSecNotTrusted into an opaque error. If Apple
    // changes or omits these diagnostic details, do not offer an exception.
    let result = unsafe {
        let ptr = SecTrustCopyResult(trust.as_concrete_TypeRef());
        if ptr.is_null() {
            return None;
        }
        CFDictionary::<CFString, CFType>::wrap_under_create_rule(ptr)
    };
    let details = result
        .find(&CFString::new("TrustResultDetails"))?
        .downcast::<CFArray>()?;
    let mut missing = false;
    for value in details.iter() {
        let detail =
            unsafe { CFType::wrap_under_get_rule(*value) }.downcast_into::<CFDictionary>()?;
        if detail.is_empty() {
            continue;
        }
        let key = CFString::new("AnchorTrusted");
        let entry = detail.find(key.as_CFTypeRef())?;
        let entry = unsafe { CFType::wrap_under_get_rule(*entry) }.downcast_into::<CFBoolean>()?;
        if missing || detail.len() != 1 || bool::from(entry) {
            return Some(false);
        }
        missing = true;
    }
    Some(missing)
}
