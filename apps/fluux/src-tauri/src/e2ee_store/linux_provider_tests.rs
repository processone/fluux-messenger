use super::{secret_service_absent, SECRET_SERVICE};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use zbus::blocking::{connection::Builder, Connection};

struct Bus {
    child: Child,
    address: String,
}

impl Bus {
    fn start(path: &Path) -> Self {
        let services = path.join("services");
        std::fs::create_dir_all(&services).unwrap();
        let config = path.join("bus.conf");
        // Unlike the system session configuration, this one only consults the
        // fixture's service directory and has a private endpoint.
        let service_path = services
            .display()
            .to_string()
            .replace('&', "&amp;")
            .replace('<', "&lt;");
        std::fs::write(&config, format!(r#"<busconfig>
<type>session</type>
<listen>unix:abstract=fluux-e2ee-{}</listen>
<servicedir>{service_path}</servicedir>
<policy context="default"><allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/></policy>
</busconfig>"#, uuid::Uuid::new_v4())).unwrap();
        let child = Command::new("dbus-daemon")
            .arg(format!("--config-file={}", config.display()))
            .args(["--nofork", "--print-address=1"])
            .env_remove("DBUS_SESSION_BUS_ADDRESS")
            .stdout(Stdio::piped())
            .spawn()
            .expect("Linux sealed-store tests require dbus-daemon");
        let mut bus = Self {
            child,
            address: String::new(),
        };
        let stdout = bus.child.stdout.take().unwrap();
        BufReader::new(stdout).read_line(&mut bus.address).unwrap();
        assert!(bus.address.starts_with("unix:abstract=fluux-e2ee-"));
        bus
    }

    fn connect(&self) -> zbus::Result<Connection> {
        Builder::address(self.address.trim())?.build()
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// FLM-1201 part 1: the approved Linux fallback requires positive provider absence.
#[test]
fn production_probe_requires_confirmed_provider_absence() {
    let scratch = super::Fixture::new();
    let missing = Bus::start(&scratch.root.join("missing"));
    let label = |bus: &Bus| secret_service_absent(bus.connect());
    let no_provider = label(&missing);
    assert!(no_provider);

    let owner = missing.connect().unwrap();
    owner.request_name(SECRET_SERVICE).unwrap();
    let running = label(&missing);
    assert!(!running);
    drop(owner);

    let activating_path = scratch.root.join("activatable");
    let services = activating_path.join("services");
    std::fs::create_dir_all(&services).unwrap();
    std::fs::write(
        services.join(format!("{SECRET_SERVICE}.service")),
        format!("[D-BUS Service]\nName={SECRET_SERVICE}\nExec=/bin/false\n"),
    )
    .unwrap();
    let activatable = label(&Bus::start(&activating_path));
    assert!(!activatable);

    let address = missing.address.trim().to_owned();
    drop(missing);
    let unavailable_bus = secret_service_absent(
        Builder::address(address.as_str()).and_then(|builder| builder.build()),
    );
    assert!(!unavailable_bus);
    println!("Linux fallback allowed: no provider={no_provider}; running provider={running}; activatable provider={activatable}; unreachable bus={unavailable_bus}");
}
