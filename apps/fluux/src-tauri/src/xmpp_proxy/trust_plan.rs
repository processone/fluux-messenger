//! How one upstream handshake treats the account's trusted certificate.
//!
//! Desktop builds ask the account's record and any approval before connecting, and report
//! afterwards. Mobile builds compile a plan that never trusts anything, so phones keep
//! today's checks.

#[cfg(any(target_os = "ios", target_os = "android"))]
mod mobile {
    pub(in crate::xmpp_proxy) struct Trust;
    pub(in crate::xmpp_proxy) struct TrustPlan;

    impl Trust {
        pub(in crate::xmpp_proxy) fn none() -> Self {
            Trust
        }
        pub(in crate::xmpp_proxy) fn new(
            _account: Option<String>,
            _window: String,
            _attempt: Option<String>,
        ) -> Self {
            Trust
        }
    }

    impl TrustPlan {
        pub(in crate::xmpp_proxy) fn disabled() -> Self {
            TrustPlan
        }
        pub(in crate::xmpp_proxy) fn for_endpoint(
            _trust: &Trust,
            _domain: &str,
            _host: &str,
            _port: u16,
            _mode: crate::xmpp_proxy::ConnectionMode,
        ) -> Result<Self, String> {
            Ok(TrustPlan)
        }
        pub(in crate::xmpp_proxy) fn pinned(&self) -> bool {
            false
        }
        pub(in crate::xmpp_proxy) fn refused(&self) {}
        pub(in crate::xmpp_proxy) fn succeeded(
            &self,
            _leaf: Option<&rustls::pki_types::CertificateDer<'_>>,
        ) -> Result<(), String> {
            Ok(())
        }
    }
}
#[cfg(any(target_os = "ios", target_os = "android"))]
pub(super) use mobile::{Trust, TrustPlan};

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod desktop {
    use super::super::pinned::{
        fingerprint, CapturingVerifier, PinnedVerifier, Presented, PresentedSlot,
    };
    use super::super::trusted::{self, Refusal, ReviewKind, Route, TrustedCertificate};
    use super::super::ConnectionMode;
    use rustls::client::danger::ServerCertVerifier;
    use std::sync::{Arc, Mutex};
    use tracing::warn;

    /// What a proxy connection knows about whose certificate it may trust.
    #[derive(Clone)]
    pub(in crate::xmpp_proxy) struct Trust {
        pub account: Option<String>,
        pub window: String,
        pub attempt: Option<String>,
    }

    impl Trust {
        pub(in crate::xmpp_proxy) fn none() -> Self {
            Trust {
                account: None,
                window: String::new(),
                attempt: None,
            }
        }

        pub(in crate::xmpp_proxy) fn new(
            account: Option<String>,
            window: String,
            attempt: Option<String>,
        ) -> Self {
            Trust {
                account,
                window,
                attempt,
            }
        }
    }

    enum Kind {
        /// No account, or the developer bypass: today's behaviour.
        Disabled,
        /// Normal checks; an unknown issuer with a good name and dates is remembered for review.
        Normal,
        /// The account's saved certificate is the only one accepted.
        Pinned(TrustedCertificate),
        /// The person approved this exact certificate; a fresh handshake must prove it.
        Enrolling(String),
    }

    pub(in crate::xmpp_proxy) struct TrustPlan {
        kind: Kind,
        trust: Trust,
        domain: String,
        host: String,
        port: u16,
        route: Route,
        presented: PresentedSlot,
    }

    impl TrustPlan {
        pub(in crate::xmpp_proxy) fn disabled() -> Self {
            TrustPlan {
                kind: Kind::Disabled,
                trust: Trust::none(),
                domain: String::new(),
                host: String::new(),
                port: 0,
                route: Route::DirectTls,
                presented: Arc::new(Mutex::new(None)),
            }
        }

        /// Decides the plan for one endpoint. An unreadable record refuses the handshake rather
        /// than silently returning the account to normal checks.
        pub(in crate::xmpp_proxy) fn for_endpoint(
            trust: &Trust,
            domain: &str,
            host: &str,
            port: u16,
            mode: ConnectionMode,
        ) -> Result<Self, String> {
            let mut plan = Self::disabled();
            let Some(account) = trust.account.as_deref() else {
                return Ok(plan);
            };
            if super::super::is_insecure_tls() {
                return Ok(plan);
            }
            let route = Route::from(mode);
            plan.trust = trust.clone();
            plan.domain = domain.to_owned();
            plan.host = host.to_owned();
            plan.port = port;
            plan.route = route;
            plan.kind = if let Some(approval) =
                trusted::consume_approval(account, &trust.window, domain, host, port, route)
            {
                Kind::Enrolling(approval.fingerprint)
            } else {
                match trusted::get(account)? {
                    Some(saved) if trusted::same_domain(&saved.domain, domain) => Kind::Pinned(saved),
                    _ => Kind::Normal,
                }
            };
            Ok(plan)
        }

        pub(in crate::xmpp_proxy) fn pinned(&self) -> bool {
            matches!(self.kind, Kind::Pinned(_) | Kind::Enrolling(_))
        }

        /// The verifier for a pinned or enrolling handshake; None means use the normal checks.
        pub(in crate::xmpp_proxy) fn pinned_verifier(
            &self,
            provider: Arc<rustls::crypto::CryptoProvider>,
        ) -> Option<Arc<dyn ServerCertVerifier>> {
            let pin = match &self.kind {
                Kind::Pinned(saved) => saved.fingerprint.clone(),
                Kind::Enrolling(fingerprint) => fingerprint.clone(),
                _ => return None,
            };
            Some(Arc::new(PinnedVerifier::new(
                provider,
                pin,
                self.presented.clone(),
            )))
        }

        /// Wraps the normal verifier so a refusal for an unknown issuer can be reviewed.
        pub(in crate::xmpp_proxy) fn capturing(
            &self,
            inner: Arc<dyn ServerCertVerifier>,
        ) -> Option<Arc<dyn ServerCertVerifier>> {
            matches!(self.kind, Kind::Normal)
                .then(|| Arc::new(CapturingVerifier::new(inner, self.presented.clone())) as _)
        }

        /// Records a reviewable refusal after a failed handshake, if this one earned it.
        pub(in crate::xmpp_proxy) fn refused(&self) {
            let Some(account) = self.trust.account.as_deref() else {
                return;
            };
            let presented: Option<Presented> = self.presented.lock().unwrap().take();
            let Some(presented) = presented else {
                return;
            };
            let (kind, saved_fingerprint) = match &self.kind {
                Kind::Normal => (ReviewKind::UnknownIssuer, None),
                Kind::Pinned(saved) => (ReviewKind::Changed, Some(saved.fingerprint.clone())),
                Kind::Enrolling(_) => (ReviewKind::UnknownIssuer, None),
                Kind::Disabled => return,
            };
            let validity = presented.validity;
            trusted::record_refusal(
                account,
                Refusal {
                    challenge: String::new(),
                    kind,
                    window: self.trust.window.clone(),
                    attempt: self.trust.attempt.clone(),
                    domain: self.domain.clone(),
                    host: self.host.clone(),
                    port: self.port,
                    route: self.route,
                    fingerprint: presented.fingerprint,
                    saved_fingerprint,
                    not_before: validity.map_or(0, |v| v.not_before),
                    not_after: validity.map_or(0, |v| v.not_after),
                    reviewable: validity.is_some(),
                },
            );
        }

        /// Saves the certificate only after a fresh handshake succeeded and the floor was met.
        pub(in crate::xmpp_proxy) fn succeeded(
            &self,
            leaf: Option<&rustls::pki_types::CertificateDer<'_>>,
        ) -> Result<(), String> {
            let (Kind::Enrolling(approved), Some(account)) = (&self.kind, self.trust.account.as_deref())
            else {
                return Ok(());
            };
            let leaf = leaf.ok_or("The server presented no certificate")?;
            // The verifier already proved this; the record must hold the very certificate it saw.
            if &fingerprint(leaf) != approved {
                return Err("The certificate changed before it could be saved".to_owned());
            }
            trusted::save(
                account,
                &TrustedCertificate {
                    domain: self.domain.clone(),
                    fingerprint: approved.clone(),
                    host: self.host.clone(),
                    port: self.port,
                    route: self.route,
                    saved_at: trusted::now_secs(),
                },
            )
            .inspect_err(|error| warn!(error, "Could not save the trusted certificate"))
        }
    }
}
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(super) use desktop::{Trust, TrustPlan};
