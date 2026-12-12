use super::{tests::with_minimum, *};

// FLM-1529: check the real preview connector with an independent TLS server.
// The certificate and password belong only to the loopback fixture.
#[test]
#[ignore = "requires the locally compiled OpenSSL XMPP fixture"]
fn openssl_mobile_hybrid_xmpp() {
    use std::{
        io::{BufRead, BufReader},
        process::{Child, Command, Stdio},
    };
    struct Fixture(Child);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let server = std::env::var_os("FLUUX_XMPP_FIXTURE").expect("compiled fixture path");
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for (mode, group, version, name, expected) in [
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
    ] {
        let mut fixture = Fixture(
            Command::new(&server)
                .arg(fixtures.join("server.pem"))
                .arg(fixtures.join("server.key"))
                .args(["nse.invalid", mode, group, version, "127.0.0.1"])
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let mut lines = BufReader::new(fixture.0.stdout.take().unwrap()).lines();
        let listener: serde_json::Value =
            serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
        assert_eq!(listener["event"], "listening");
        let request = Request {
            account: "alex@nse.invalid".into(),
            password: "fixture-password".into(),
            ..with_minimum(3)
        };
        let endpoint = Endpoint {
            address: format!("127.0.0.1:{}", listener["port"].as_u64().unwrap()),
            tls_name: name.into(),
            direct_tls: mode == "direct",
        };
        let tls = Arc::new(config(&request, Minimum::Level3).unwrap());
        let result = on_endpoint(
            &request,
            &endpoint,
            Instant::now() + Duration::from_secs(3),
            Arc::new(AtomicBool::new(false)),
            Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            (sasl::Purpose::Session, false, &mut None),
            (Minimum::Level3, &tls),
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
        for line in &mut lines {
            let event: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
            if event["event"] == "closed" {
                break;
            }
            events.push(event);
        }
        let event = |name| events.iter().find(|e| e["event"] == name);
        for entry in &events {
            println!("{entry}");
        }
        if let Some(expected) = expected {
            let (version, group_id, suite) = result.unwrap();
            assert_eq!((version, group_id), (tls_trust_policy::TLS13, expected));
            let measured = event("negotiated").expect("server handshake observation");
            assert_eq!(measured["group"], group);
            assert_eq!(measured["versionId"], version);
            assert_eq!(measured["suiteId"], suite);
            let position = |name| events.iter().position(|e| e["event"] == name).unwrap();
            assert!(position("negotiated") < position("sasl-auth"));
            assert!(position("sasl-auth") < position("authenticated"));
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
            println!("client {mode}: verified TLS {version:04x}, group {group_id:04x}, suite {suite:04x}; signed in");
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
