use crate::xmpp::{self, ArchiveUnavailable};
use anyhow::{Context, Result};
use serde::Serialize;
use std::{fmt, time::Duration};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Stage {
    Complete,
    Preparation,
    Connect,
    Tls,
    Authentication,
    MamQuery,
    MamPagination,
    MamLimit,
    Deadline,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Reason {
    Finished,
    InvalidRequest,
    ConnectionFailed,
    NegotiationFailed,
    CertificateRejected,
    PolicyRefused,
    PolicyUnsupported,
    CapabilityRetired,
    ExchangeFailed,
    CredentialsRefused,
    FastUnavailable,
    ResponseFailed,
    ArchiveUnavailable,
    CursorStalled,
    PageCount,
    PageSize,
    UnhandledCount,
    StanzaCount,
    BudgetExpired,
    Cancelled,
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self, f)
    }
}

impl std::error::Error for Reason {}

impl Reason {
    fn stage(self) -> Stage {
        use Reason::*;
        match self {
            Finished => Stage::Complete,
            InvalidRequest => Stage::Preparation,
            ConnectionFailed => Stage::Connect,
            NegotiationFailed | CertificateRejected | PolicyRefused | PolicyUnsupported => {
                Stage::Tls
            }
            CapabilityRetired | ExchangeFailed | CredentialsRefused | FastUnavailable => {
                Stage::Authentication
            }
            ResponseFailed | ArchiveUnavailable => Stage::MamQuery,
            CursorStalled => Stage::MamPagination,
            PageCount | PageSize | UnhandledCount | StanzaCount => Stage::MamLimit,
            BudgetExpired | Cancelled => Stage::Deadline,
        }
    }

    pub(crate) fn tag<T>(self, result: Result<T>) -> Result<T> {
        // A phase supplies a default, not a replacement for a more specific cause.
        match result {
            Err(ref error) if error.is::<Self>() => result,
            _ => result.context(self),
        }
    }

    pub(crate) fn failure(error: &anyhow::Error, cancelled: bool) -> Self {
        if cancelled {
            Self::Cancelled
        } else if error.is::<ArchiveUnavailable>() {
            Self::ArchiveUnavailable
        } else if error.is::<xmpp::Refused>() {
            Self::CredentialsRefused
        } else if error.is::<xmpp::PolicyRefused>() {
            Self::PolicyRefused
        } else if error.is::<xmpp::PolicyUnsupported>() {
            Self::PolicyUnsupported
        } else if error.is::<xmpp::PolicyRetired>() {
            Self::CapabilityRetired
        } else if error.is::<xmpp::FastUnavailable>() {
            Self::FastUnavailable
        } else if xmpp::is_untrusted(error) {
            Self::CertificateRejected
        } else {
            error
                .downcast_ref::<Self>()
                .copied()
                .unwrap_or(Self::ConnectionFailed)
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupDiagnostic {
    stage: Stage,
    reason: Reason,
    elapsed_ms: u64,
}

impl LookupDiagnostic {
    pub(crate) fn new(reason: Reason, elapsed: Duration) -> Self {
        Self {
            stage: reason.stage(),
            reason,
            elapsed_ms: elapsed.as_millis() as u64,
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{fluux_nse_free, fluux_nse_new, preview, Request};
    use serde_json::json;

    #[test]
    fn rejected_preparation_reaches_the_preview_result_as_closed_codes() {
        // The fallback investigation needs preparation failures to survive the same FFI used by Swift.
        let mut input = json!({
            "account": "sam@example.net", "domain": "example.net", "sender": "alex@example.net",
            "opt_in": true, "peers": {"alex@example.net": []}, "endpoints": [],
            "fast_token": "cW8KrbI0b9Vt2rBG", "secret_b64": "not-a-usable-subkey"
        });
        // The laboratory build has an extra field that is not used before networking.
        input["root_b64"] = json!("");
        let request: Request = serde_json::from_value(input).unwrap();
        let input = serde_json::to_vec(&request).unwrap();
        let mut output = [0; 1024];
        let mut lookup = [0; 128];
        let elapsed = std::time::Instant::now();
        let count = unsafe {
            let handle = fluux_nse_new();
            let count = preview(
                handle,
                input.as_ptr(),
                input.len(),
                output.as_mut_ptr(),
                output.len(),
                &mut lookup,
                |_| panic!("a request without a usable subkey must not reach authentication"),
            );
            fluux_nse_free(handle);
            count
        };
        let mut wire: serde_json::Value = serde_json::from_slice(&output[..count]).unwrap();
        let end = lookup.iter().position(|byte| *byte == 0).unwrap();
        let mut diagnostic: serde_json::Value = serde_json::from_slice(&lookup[..end]).unwrap();
        let millis = diagnostic
            .as_object_mut()
            .unwrap()
            .remove("elapsedMs")
            .unwrap();
        assert!(u128::from(millis.as_u64().unwrap()) <= elapsed.elapsed().as_millis());
        assert_eq!(
            diagnostic,
            json!({"stage": "preparation", "reason": "invalidRequest"})
        );
        let original_elapsed = wire.as_object_mut().unwrap().remove("elapsed_ms").unwrap();
        assert_eq!(
            original_elapsed.as_f64().unwrap().floor() as u64,
            millis.as_u64().unwrap()
        );
        assert_eq!(
            wire,
            json!({"events": [], "complete": false, "archiveUnavailable": false})
        );
    }
}
