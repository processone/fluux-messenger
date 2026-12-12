use super::{tests::with_minimum, *};

// FLM-1529: check the real preview connector with an independent TLS server.
// The certificate and password belong only to the loopback fixture.
#[test]
#[ignore = "requires the locally compiled OpenSSL XMPP fixture"]
fn openssl_mobile_hybrid_xmpp() {
    use std::{
        io::{BufRead, BufReader},
        process::{Child, Command, Stdio},
        sync::mpsc::{self, Receiver},
        thread::JoinHandle,
    };
    struct Fixture {
        child: Child,
        lines: Receiver<std::io::Result<String>>,
        reader: Option<JoinHandle<()>>,
    }
    impl Fixture {
        fn spawn(command: &mut Command) -> Self {
            let mut child = command.stdout(Stdio::piped()).spawn().unwrap();
            let pipe = child.stdout.take().unwrap();
            let (send, lines) = mpsc::channel();
            let reader = std::thread::spawn(move || {
                for line in BufReader::new(pipe).lines() {
                    if send.send(line).is_err() {
                        break;
                    }
                }
            });
            Self {
                child,
                lines,
                reader: Some(reader),
            }
        }
        fn event(&self, deadline: Instant, waiting_for: &str) -> serde_json::Value {
            let line = self
                .lines
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|error| panic!("fixture did not produce {waiting_for}: {error}"))
                .unwrap();
            serde_json::from_str(&line).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.reader.take().unwrap().join().unwrap();
        }
    }
    let server = std::env::var_os("FLUUX_XMPP_FIXTURE").expect("compiled fixture path");
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let hybrid = [
        (
            "direct",
            "X25519MLKEM768",
            "1.3",
            "nse.invalid",
            Some(0x11ec),
        ),
        (
            "direct",
            "SecP256r1MLKEM768",
            "1.3",
            "nse.invalid",
            Some(0x11eb),
        ),
        (
            "starttls",
            "X25519MLKEM768",
            "1.3",
            "nse.invalid",
            Some(0x11ec),
        ),
        (
            "starttls",
            "SecP256r1MLKEM768",
            "1.3",
            "nse.invalid",
            Some(0x11eb),
        ),
        ("direct", "X25519", "1.3", "nse.invalid", None),
        ("starttls", "X25519", "1.2", "nse.invalid", None),
        (
            "omit-starttls",
            "X25519MLKEM768",
            "1.3",
            "nse.invalid",
            None,
        ),
        (
            "reject-starttls",
            "X25519MLKEM768",
            "1.3",
            "nse.invalid",
            None,
        ),
        ("direct", "X25519MLKEM768", "1.3", "wrong.invalid", None),
    ];
    let lower = [
        ("direct", "X25519", "1.2", "nse.invalid", Some(0x001d)),
        ("starttls", "X25519", "1.2", "nse.invalid", Some(0x001d)),
        ("direct", "X25519", "1.3", "nse.invalid", Some(0x001d)),
        ("starttls", "X25519", "1.3", "nse.invalid", Some(0x001d)),
    ];
    let lower = lower.into_iter().zip([0, 1, 2, 2]);
    let strict = hybrid
        .into_iter()
        .map(|case| (case, 3))
        .filter(|_| cfg!(feature = "level3-qualified"));
    for ((mode, group, version, name, expected), level) in lower.chain(strict) {
        let fixture = Fixture::spawn(
            Command::new(&server)
                .arg(fixtures.join("server.pem"))
                .arg(fixtures.join("server.key"))
                .args(["nse.invalid", mode, group, version, "127.0.0.1"]),
        );
        let listener = fixture.event(
            Instant::now() + Duration::from_secs(3),
            "its listening record",
        );
        assert_eq!(listener["event"], "listening");
        let request = Request {
            account: "alex@nse.invalid".into(),
            password: "fixture-password".into(),
            ..with_minimum(level)
        };
        let endpoint = Endpoint {
            address: format!("127.0.0.1:{}", listener["port"].as_u64().unwrap()),
            tls_name: name.into(),
            direct_tls: mode == "direct",
        };
        let floor = minimum(&request).unwrap();
        let tls = Arc::new(config(&request, floor).unwrap());
        // Reuse the client config and server ticket keys for the next socket.
        let attempts = if level == 3 && expected.is_some() {
            2
        } else {
            1
        };
        let expected_version = match version {
            "1.2" => tls_trust_policy::TLS12,
            "1.3" => tls_trust_policy::TLS13,
            _ => unreachable!(),
        };
        for attempt in 1..=attempts {
            let result = on_endpoint(
                &request,
                &endpoint,
                Instant::now() + Duration::from_secs(3),
                Arc::new(AtomicBool::new(false)),
                Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                (sasl::Purpose::Session, false, &mut None),
                (floor, &tls),
                |xmpp, _| {
                    let Transport::Tls(socket) = &xmpp.transport else {
                        panic!("signed in without TLS")
                    };
                    Ok((
                        socket.conn.protocol_version().map(u16::from).unwrap(),
                        socket
                            .conn
                            .negotiated_key_exchange_group()
                            .map(|g| u16::from(g.name()))
                            .unwrap(),
                        socket
                            .conn
                            .negotiated_cipher_suite()
                            .map(|s| u16::from(s.suite()))
                            .unwrap(),
                    ))
                },
            );
            let mut events = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                let event = fixture.event(deadline, "the connection close record");
                if event["event"] == "closed" {
                    break;
                }
                events.push(event);
            }
            let event = |name| events.iter().find(|e| e["event"] == name);
            let accepted = event("accepted").expect("client opened a fixture socket");
            let ended = event("connection-ended").expect("fixture finished the same socket");
            assert_eq!(accepted["connection"], attempt);
            assert_eq!(ended["connection"], attempt);
            for entry in &events {
                println!("{entry}");
            }
            if let Some(expected) = expected {
                let (version, group_id, suite) = result.unwrap();
                assert_eq!((version, group_id), (expected_version, expected));
                let measured = event("negotiated").expect("server handshake observation");
                assert!(measured["group"]
                    .as_str()
                    .unwrap()
                    .eq_ignore_ascii_case(group));
                assert_eq!(measured["versionId"], version);
                assert_eq!(measured["suiteId"], suite);
                assert_eq!(
                    event("tls-session").expect("TLS session observation")["resumed"],
                    false
                );
                let position = |name| events.iter().position(|e| e["event"] == name).unwrap();
                assert!(position("negotiated") < position("sasl-auth"));
                assert!(position("sasl-auth") < position("authenticated"));
                if level == 3 {
                    let offered = |label| {
                        events
                            .iter()
                            .filter(move |e| e["event"] == label)
                            .map(|e| e["id"].as_u64().unwrap() as u16)
                    };
                    let shares = if expected == 0x11eb {
                        &[0x11ec, 0x11eb][..]
                    } else {
                        &[0x11ec][..]
                    };
                    assert_eq!(offered("offered-share").collect::<Vec<_>>(), shares);
                    assert_eq!(
                        offered("offered-group").collect::<Vec<_>>(),
                        tls_trust_policy::HYBRID_GROUPS.repeat(shares.len())
                    );
                    assert_eq!(
                        offered("offered-version").collect::<Vec<_>>(),
                        vec![tls_trust_policy::TLS13; shares.len()]
                    );
                    let mut suites: Vec<_> = offered("offered-suite").collect();
                    suites.sort_unstable();
                    let mut expected_suites = tls_trust_policy::TLS13_SUITES.repeat(shares.len());
                    expected_suites.sort_unstable();
                    assert_eq!(suites, expected_suites);
                }
                println!("client Level {level} {mode}, attempt {attempt}: verified fresh TLS {version:04x}, group {group_id:04x}, suite {suite:04x}; signed in");
            } else {
                let error = result.unwrap_err();
                assert!(
                    if name == "wrong.invalid" {
                        is_untrusted(&error)
                    } else {
                        error.is::<PolicyRefused>()
                    },
                    "{error:#}"
                );
                for name in [
                    "sasl-auth",
                    "sasl2-auth",
                    "authenticated",
                    "resume",
                    "message",
                ] {
                    assert!(event(name).is_none(), "refused socket sent {name}");
                }
                println!("client {mode} ({group}, TLS {version}): refused before authentication");
            }
        }
    }
}
