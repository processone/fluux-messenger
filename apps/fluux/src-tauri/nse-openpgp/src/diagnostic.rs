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
    WireSize,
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
            PageCount | PageSize | UnhandledCount | StanzaCount | WireSize => Stage::MamLimit,
            BudgetExpired | Cancelled => Stage::Deadline,
        }
    }

    /// Whether the archive's own answer ended the lookup, whichever address led to it.
    pub(crate) fn bounds_archive(self) -> bool {
        matches!(self.stage(), Stage::MamLimit | Stage::MamPagination)
    }

    pub(crate) fn tag<T>(self, result: Result<T>) -> Result<T> {
        // A phase supplies a default, not a replacement for a more specific cause.
        match result {
            Err(ref error) if error.is::<Self>() => result,
            _ => result.context(self),
        }
    }

    pub(crate) fn failure(error: &anyhow::Error, cancelled: bool) -> Self {
        let reason = error.downcast_ref::<Self>().copied();
        if cancelled {
            Self::Cancelled
        } else if let Some(observed @ (Self::BudgetExpired | Self::FastUnavailable)) = reason {
            observed
        } else if error.is::<ArchiveUnavailable>() {
            Self::ArchiveUnavailable
        } else if error.is::<xmpp::Refused>() {
            Self::CredentialsRefused
        } else if error.is::<xmpp::PolicyRefused>() {
            Self::PolicyRefused
        } else if error.is::<xmpp::PolicyUnsupported>() || error.is::<xmpp::UnknownFloor>() {
            Self::PolicyUnsupported
        } else if error.is::<xmpp::PolicyRetired>() {
            Self::CapabilityRetired
        } else if error.is::<xmpp::FastUnavailable>() {
            Self::FastUnavailable
        } else if xmpp::is_untrusted(error) {
            Self::CertificateRejected
        } else {
            reason.unwrap_or(Self::ConnectionFailed)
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
