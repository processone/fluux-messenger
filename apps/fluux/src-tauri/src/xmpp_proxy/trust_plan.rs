mod native {
    use super::super::pinned::{
        fingerprint, spki_fingerprint, CapturingVerifier, Pin, PinnedVerifier, Presented,
        PresentedSlot,
    };
    use super::super::trusted::{self, Refusal, ReviewKind, Route, TrustedCertificate};
    use super::super::ConnectionMode;
    use rustls::client::danger::ServerCertVerifier;
    use std::sync::{Arc, Mutex};
    use tracing::warn;

    /// What a proxy connection knows about whose server pin it may use.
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
        /// The account's saved key or unmigrated leaf is the only one accepted.
        Pinned(TrustedCertificate),
        /// The person approved this exact certificate; a fresh handshake must prove it.
        Enrolling(trusted::Approval),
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
            plan.kind = if let Some(approval) = &trust.enrollment {
                if !approval.current() || !approval.names_endpoint(domain, host, port, route) {
                    return Err(
                        "The endpoint does not match a current approved certificate review"
                            .to_owned(),
                    );
                }
                Kind::Enrolling(approval.clone())
            } else {
                match trusted::get(account)? {
                    Some(saved) if trusted::same_domain(&saved.domain, domain) => {
                        Kind::Pinned(saved)
                    }
                    Some(_) => {
                        return Err("The server pin belongs to a different XMPP domain".into())
                    }
                    None => Kind::Normal,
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
                Kind::Enrolling(approval) => Pin::Leaf(approval.leaf_fingerprint.clone()),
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

        /// Records a reviewable refusal and returns any transport classification override.
        pub(in crate::xmpp_proxy) fn refused(&self) -> Option<&'static str> {
            let account = self.trust.account.as_deref()?;
            let presented: Presented = self.presented.lock().unwrap().take()?;
            let saved = match &self.kind {
                Kind::Normal => None,
                Kind::Pinned(saved) => Some(saved.clone()),
                Kind::Enrolling(approval) => {
                    let saved = approval.saved.as_ref();
                    if saved.is_some_and(|record| match &record.fingerprint {
                        Pin::Leaf(digest) => *digest == presented.leaf_fingerprint,
                        Pin::Spki(digest) => *digest == presented.fingerprint,
                    }) {
                        // The saved pin still matches, but the reviewed leaf did not return.
                        trusted::withdraw(account, &approval.challenge);
                        return Some("certificate-retry-leaf");
                    }
                    saved.cloned()
                }
                Kind::Disabled => return None,
            };
            let kind = match saved.as_ref().map(|record| &record.fingerprint) {
                Some(Pin::Spki(_)) => ReviewKind::KeyChanged,
                Some(Pin::Leaf(_)) => ReviewKind::Changed,
                None => ReviewKind::UnknownIssuer,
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
                    leaf_fingerprint: presented.leaf_fingerprint,
                    saved,
                    not_before: validity.map_or(0, |v| v.not_before),
                    not_after: validity.map_or(0, |v| v.not_after),
                    reviewable: validity.is_some(),
                },
            );
            (cfg!(target_os = "ios") && missing_issuer).then_some("certificate-untrusted")
        }

        /// Enrollment and legacy promotion may write only after a fresh handshake meets the floor.
        pub(in crate::xmpp_proxy) async fn succeeded(
            &self,
            leaf: Option<&rustls::pki_types::CertificateDer<'_>>,
        ) -> Result<(), String> {
            let Some(account) = self.trust.account.as_deref() else {
                return Ok(());
            };
            let (expected, approval, exact_leaf) = match &self.kind {
                Kind::Enrolling(approval) => (
                    approval.saved.as_ref(),
                    Some(approval),
                    approval.leaf_fingerprint.as_str(),
                ),
                Kind::Pinned(saved) => match &saved.fingerprint {
                    Pin::Leaf(digest) => (Some(saved), None, digest.as_str()),
                    Pin::Spki(_) => {
                        if trusted::get(account)?.as_ref() != Some(saved) {
                            return Err("The server trust record changed during sign-in".into());
                        }
                        return Ok(());
                    }
                },
                Kind::Normal => {
                    if trusted::get(account)?.is_some() {
                        return Err("The server trust record changed during sign-in".into());
                    }
                    return Ok(());
                }
                Kind::Disabled => return Ok(()),
            };
            let leaf = leaf.ok_or("The server presented no certificate")?;
            if fingerprint(leaf) != exact_leaf {
                return Err("The exact leaf changed before the server pin could be saved".into());
            }
            let spki = spki_fingerprint(leaf).map_err(|error| error.to_string())?;
            if approval.is_some_and(|approved| approved.fingerprint != spki || !approved.current())
            {
                return Err("The server key approval is no longer current; review it again".into());
            }
            #[cfg(target_os = "ios")]
            let existing = || {
                if trusted::get(account)?.as_ref() != expected {
                    return Err("The server trust record changed during sign-in".into());
                }
                Ok(())
            };
            let certificate = TrustedCertificate {
                domain: self.domain.clone(),
                fingerprint: Pin::Spki(spki),
                host: self.host.clone(),
                port: self.port,
                route: self.route,
                saved_at: trusted::now_secs(),
            };
            let save = || {
                let replace = || trusted::replace(account, expected, certificate);
                match approval {
                    Some(approval) => trusted::finish_approval(account, approval, replace),
                    None => replace(),
                }
            };
            #[cfg(target_os = "ios")]
            let result = crate::ios_notification_previews::change_certificate(
                self.trust
                    .app
                    .as_ref()
                    .ok_or("Notification preview state unavailable")?,
                account,
                existing,
                save,
            )
            .await;
            #[cfg(not(target_os = "ios"))]
            let result = save();
            result.inspect_err(|error| warn!(error, "Could not save the trusted server key"))
        }
    }
}
pub(super) use native::{Trust, TrustPlan};
