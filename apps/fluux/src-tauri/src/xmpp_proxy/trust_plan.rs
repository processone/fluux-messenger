mod native {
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
        enrollment: Option<trusted::Approval>,
        #[cfg(target_os = "ios")]
        app: Option<tauri::AppHandle>,
    }

    impl Trust {
        pub(in crate::xmpp_proxy) fn none() -> Self {
            Trust {
                account: None,
                window: String::new(),
                enrollment: None,
                #[cfg(target_os = "ios")]
                app: None,
            }
        }

        pub(in crate::xmpp_proxy) fn with_approval(
            account: Option<String>,
            window: String,
            enrollment: Option<trusted::Approval>,
        ) -> Self {
            Trust {
                account,
                window,
                enrollment,
                #[cfg(target_os = "ios")]
                app: None,
            }
        }
        #[cfg(any(target_os = "ios", target_os = "android"))]
        pub(in crate::xmpp_proxy) fn requires_service_identity(&self) -> Result<bool, String> {
            match self.account.as_deref() {
                Some(account) => Ok(self.enrollment.is_some() || trusted::get(account)?.is_some()),
                None => Ok(false),
            }
        }
        #[cfg(target_os = "ios")]
        pub(in crate::xmpp_proxy) fn with_app(mut self, app: Option<tauri::AppHandle>) -> Self {
            self.app = app;
            self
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
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let desktop_approval =
                trusted::consume_approval(account, &trust.window, domain, host, port, route);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let enrollment = trust.enrollment.as_ref().or(desktop_approval.as_ref());
            #[cfg(any(target_os = "ios", target_os = "android"))]
            let enrollment = trust.enrollment.as_ref();
            plan.kind = if let Some(approval) = enrollment {
                if !approval.current() || !approval.names_endpoint(domain, host, port, route) {
                    return Err(
                        "The endpoint does not match a current approved certificate review"
                            .to_owned(),
                    );
                }
                Kind::Enrolling(approval.fingerprint.clone())
            } else {
                match trusted::get(account)? {
                    Some(saved) if trusted::same_domain(&saved.domain, domain) => {
                        Kind::Pinned(saved)
                    }
                    #[cfg(any(target_os = "ios", target_os = "android"))]
                    Some(_) => {
                        return Err(
                            "The trusted certificate belongs to a different XMPP domain".into()
                        )
                    }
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
            #[cfg(any(target_os = "ios", target_os = "android"))]
            if !self
                .trust
                .account
                .as_deref()
                .and_then(|jid| jid.rsplit_once('@'))
                .is_some_and(|(_, domain)| trusted::same_domain(domain, &self.domain))
            {
                return None;
            }
            matches!(self.kind, Kind::Normal).then(|| {
                let verifier = CapturingVerifier::new(inner, self.presented.clone());
                #[cfg(target_os = "ios")]
                let verifier =
                    verifier.with_issuer_check(super::super::apple_trust_refusal::missing_anchor);
                Arc::new(verifier) as _
            })
        }

        /// Records the refusal and reports whether the verifier diagnosed a missing issuer.
        pub(in crate::xmpp_proxy) fn refused(&self) -> bool {
            let Some(account) = self.trust.account.as_deref() else {
                return false;
            };
            let presented: Option<Presented> = self.presented.lock().unwrap().take();
            let Some(presented) = presented else {
                return false;
            };
            let (kind, saved_fingerprint) = match &self.kind {
                Kind::Normal => (ReviewKind::UnknownIssuer, None),
                Kind::Pinned(saved) => (ReviewKind::Changed, Some(saved.fingerprint.clone())),
                Kind::Enrolling(_) => (ReviewKind::UnknownIssuer, None),
                Kind::Disabled => return false,
            };
            let missing_issuer = matches!(self.kind, Kind::Normal);
            let validity = presented.validity;
            trusted::record_refusal(
                account,
                Refusal {
                    challenge: String::new(),
                    kind,
                    window: self.trust.window.clone(),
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
            missing_issuer
        }

        /// Saves the certificate only after a fresh handshake succeeded and the floor was met.
        pub(in crate::xmpp_proxy) async fn succeeded(
            &self,
            leaf: Option<&rustls::pki_types::CertificateDer<'_>>,
        ) -> Result<(), String> {
            let (Kind::Enrolling(approved), Some(account)) =
                (&self.kind, self.trust.account.as_deref())
            else {
                return Ok(());
            };
            if self
                .trust
                .enrollment
                .as_ref()
                .is_some_and(|approval| !approval.current())
            {
                return Err("Certificate approval expired during the TLS handshake".into());
            }
            let leaf = leaf.ok_or("The server presented no certificate")?;
            // The verifier already proved this; the record must hold the very certificate it saw.
            if &fingerprint(leaf) != approved {
                return Err("The certificate changed before it could be saved".to_owned());
            }
            let certificate = TrustedCertificate {
                domain: self.domain.clone(),
                fingerprint: approved.clone(),
                host: self.host.clone(),
                port: self.port,
                route: self.route,
                saved_at: trusted::now_secs(),
            };
            let save = || {
                #[cfg(any(target_os = "ios", target_os = "android"))]
                if let Some(approval) = self.trust.enrollment.as_ref() {
                    return trusted::finish_approval(account, approval, || trusted::save(account, &certificate));
                }
                trusted::save(account, &certificate)
            };
            #[cfg(target_os = "ios")]
            let result = crate::ios_notification_previews::change_certificate(
                self.trust
                    .app
                    .as_ref()
                    .ok_or("Notification preview state unavailable")?,
                account,
                save,
            )
            .await;
            #[cfg(not(target_os = "ios"))]
            let result = save();
            result.inspect_err(|error| warn!(error, "Could not save the trusted certificate"))
        }
    }
}
pub(super) use native::{Trust, TrustPlan};
