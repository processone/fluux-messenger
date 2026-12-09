use serde::Serialize;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use tauri::Emitter;
use tls_trust_policy::{classify, Evidence, Identity, Level, Obsolete, Status};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Algorithm {
    id: u16,
    name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    id: u16,
    kind: &'static str,
    reason: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    status: &'static str,
    route: &'static str,
    identity: &'static str,
    version: Option<Algorithm>,
    group: Option<Algorithm>,
    suite: Option<Algorithm>,
    obsolete: Vec<Warning>,
}

impl Report {
    pub fn from_socket(
        connection: &rustls::ClientConnection,
        mode: super::ConnectionMode,
        pinned: bool,
    ) -> Self {
        let version = connection.protocol_version();
        let group = connection.negotiated_key_exchange_group().map(|g| g.name());
        let suite = connection.negotiated_cipher_suite().map(|s| s.suite());
        let identity = if super::is_insecure_tls() {
            Identity::Bypassed
        } else if pinned {
            Identity::Pinned
        } else {
            Identity::Verified
        };
        let classification = classify(Evidence {
            encrypted: true,
            identity,
            version: version.map(u16::from),
            group: group.map(u16::from),
            suite: suite.map(u16::from),
        });
        Self {
            status: match classification.status {
                Status::Ranked(Level::ClassicalTls12) => "level1",
                Status::Ranked(Level::ClassicalTls13) => "level2",
                Status::Ranked(Level::HybridTls13) => "level3",
                Status::Obsolete => "level0",
                Status::Unknown => "unknown",
                Status::OutsideDefinedLevels => "outside-defined-levels",
                Status::Plaintext => "plaintext",
                Status::IdentityUnverified => "identity-unverified",
            },
            route: match mode {
                super::ConnectionMode::Tcp => "starttls",
                super::ConnectionMode::DirectTls => "direct-tls",
            },
            identity: match identity {
                Identity::Verified => "verified",
                Identity::Pinned => "pinned",
                _ => "bypassed",
            },
            version: version.map(|v| Algorithm {
                id: v.into(),
                name: format!("{v:?}"),
            }),
            group: group.map(|g| Algorithm {
                id: g.into(),
                name: format!("{g:?}"),
            }),
            suite: suite.map(|s| Algorithm {
                id: s.into(),
                name: format!("{s:?}"),
            }),
            obsolete: classification
                .obsolete
                .into_iter()
                .map(|warning| match warning {
                    Obsolete::RetiredGroup(id) => Warning {
                        id,
                        kind: "group",
                        reason: "retired-draft",
                    },
                    Obsolete::ProhibitedRc4Suite(id) => Warning {
                        id,
                        kind: "suite",
                        reason: "prohibited-rc4",
                    },
                })
                .collect(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    attempt: String,
    connection_id: u64,
    phase: &'static str,
    report: Option<Report>,
}

static SOCKETS: LazyLock<Mutex<HashMap<String, Snapshot>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn snapshot(attempt: &str) -> Option<Snapshot> {
    SOCKETS.lock().unwrap().get(attempt).cloned()
}

pub fn attempt_from_query(query: Option<&str>) -> Option<String> {
    query?.split('&').find_map(|field| {
        let value = field.strip_prefix("fluux-attempt=")?;
        (value.len() <= 64
            && !value.is_empty()
            && value
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-'))
        .then(|| value.to_owned())
    })
}

pub struct SocketReport {
    snapshot: Snapshot,
    app: Option<tauri::AppHandle>,
}

impl SocketReport {
    pub fn new(attempt: String, connection_id: u64, app: Option<tauri::AppHandle>) -> Self {
        let report = Self {
            snapshot: Snapshot {
                attempt,
                connection_id,
                phase: "checking",
                report: None,
            },
            app,
        };
        report.publish();
        report
    }

    pub fn connected(&mut self, report: Report) {
        self.snapshot.phase = "connected";
        self.snapshot.report = Some(report);
        self.publish();
    }

    fn publish(&self) {
        let mut sockets = SOCKETS.lock().unwrap();
        if sockets
            .get(&self.snapshot.attempt)
            .is_some_and(|s| s.connection_id > self.snapshot.connection_id)
            || (self.snapshot.phase != "checking" && !sockets.contains_key(&self.snapshot.attempt))
        {
            return;
        }
        sockets.insert(self.snapshot.attempt.clone(), self.snapshot.clone());
        if let Some(app) = &self.app {
            let _ = app.emit("proxy-tls-status", &self.snapshot);
        }
    }
}

impl Drop for SocketReport {
    fn drop(&mut self) {
        let mut sockets = SOCKETS.lock().unwrap();
        // A retired socket must not clear a newer socket even if a caller reuses its token.
        if sockets
            .get(&self.snapshot.attempt)
            .is_some_and(|s| s.connection_id == self.snapshot.connection_id)
        {
            sockets.remove(&self.snapshot.attempt);
            self.snapshot.phase = "closed";
            self.snapshot.report = None;
            if let Some(app) = &self.app {
                let _ = app.emit("proxy-tls-status", &self.snapshot);
            }
        }
    }
}

pub(super) async fn retire_before_close<F: std::future::Future>(
    report: Option<SocketReport>,
    close: F,
) -> F::Output {
    drop(report);
    close.await
}

#[cfg(test)]
mod tests {
    use super::*;

    // The approved lifecycle contract clears upstream evidence before a loopback close can wait.
    #[tokio::test]
    async fn upstream_evidence_is_retired_while_loopback_close_is_pending() {
        let attempt = "pending-close-test".to_string();
        let report = SocketReport::new(attempt.clone(), 5, None);
        assert!(snapshot(&attempt).is_some());
        let (entered, entered_rx) = tokio::sync::oneshot::channel();
        let (finish, finish_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(retire_before_close(Some(report), async {
            entered.send(()).unwrap();
            finish_rx.await.unwrap();
        }));
        entered_rx.await.unwrap();
        assert!(snapshot(&attempt).is_none());
        finish.send(()).unwrap();
        task.await.unwrap();
    }

    // The accepted exact-socket contract owns retirement, including overlapping local sockets.
    #[test]
    fn retirement_cannot_clear_a_replacement_socket() {
        let attempt = "socket-retirement-check".to_owned();
        let mut old = SocketReport::new(attempt.clone(), 1, None);
        let newer = SocketReport::new(attempt.clone(), 2, None);
        old.snapshot.phase = "connected";
        old.publish();
        assert_eq!(snapshot(&attempt).unwrap().connection_id, 2);
        drop(old);
        assert_eq!(snapshot(&attempt).unwrap().connection_id, 2);
        drop(newer);
        assert!(snapshot(&attempt).is_none());

        let mut old = SocketReport::new(attempt.clone(), 3, None);
        let newer = SocketReport::new(attempt.clone(), 4, None);
        drop(newer);
        old.snapshot.phase = "connected";
        old.publish();
        assert!(snapshot(&attempt).is_none());
        drop(old);
    }

    // Only the SDK's explicit token correlates evidence, never a loopback URL or target name.
    #[test]
    fn query_requires_a_bounded_explicit_attempt() {
        assert_eq!(
            attempt_from_query(Some("other=1&fluux-attempt=abc-123")),
            Some("abc-123".to_owned())
        );
        for query in [
            None,
            Some("other=abc"),
            Some("fluux-attempt="),
            Some("fluux-attempt=a%20b"),
            Some("fluux-attempt=a/b"),
        ] {
            assert_eq!(attempt_from_query(query), None);
        }
        assert_eq!(
            attempt_from_query(Some(&format!("fluux-attempt={}", "x".repeat(65)))),
            None
        );
    }
}
