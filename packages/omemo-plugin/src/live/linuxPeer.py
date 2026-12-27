"""Linux client drivers for the isolated fluux-rotation Lima VM."""
import base64
import os
from pathlib import Path
import sqlite3
import subprocess as sp
import sys
import tempfile
import time

USER = "legacy@localhost"
CONTACT = "sender@localhost"
PASSWORD = "pw-legacy-1"
output = sys.stdout
sys.stdout = sys.stderr


def ack():
    print("ok", file=output, flush=True)


def count(path, query, *params):
    with sqlite3.connect(f"file:{path}?mode=ro", uri=True) as db:
        return db.execute(query, params).fetchone()[0]


def gajim(home, cert):
    from gajim import main
    main._check_required_deps()
    main._init_translations()
    from gajim.gtk import exception  # initialize the GTK imports before application
    from gajim.gtk.application import GajimApplication
    from gajim.common import app
    from gajim.common.structs import OutgoingMessage
    from gi.repository import GLib, Gio
    from nbxmpp.protocol import JID

    application = GajimApplication()
    account = "legacy"
    archive = home / ".local/share/gajim/logs.db"
    Gio.TlsBackend.get_default().set_default_database(Gio.TlsFileDatabase.new(str(cert)))
    pending = input().split()
    initialized = False

    def step():
        nonlocal pending, initialized
        if not initialized:
            app.settings.set("use_keyring", False)
            application.create_account(account, JID.from_string(USER), PASSWORD, None, None)
            application.enable_account(account)
            initialized = True
        client = app.get_client(account)
        if not client.state.is_available:
            return True
        omemo = client.get_module("OMEMO")
        if pending is None:
            return True
        if pending == ["ready"]:
            app.window.add_chat(account, JID.from_string(CONTACT), "chat", select=True)
            omemo.request_devicelist(CONTACT)
        else:
            if len(omemo.backend.get_devices(CONTACT)) != 4 or omemo.backend.get_devices_without_sessions(CONTACT):
                return True
            if len(pending) == 2:
                if count(archive, "SELECT count(*) FROM message WHERE text=? AND fk_encryption_pk IS NOT NULL", pending[0]) != 1:
                    return True
            contact = client.get_module("Contacts").get_contact(JID.from_string(CONTACT))
            contact.settings.set("encryption", "OMEMO")
            message = OutgoingMessage(account, contact, text=pending[-1])
            client.send_message(message)
            if not message.get_encryption():
                raise RuntimeError("Gajim failed to encrypt")
        ack()
        pending = None
        return True

    def read(*_):
        nonlocal pending
        line = sys.stdin.readline()
        if not line:
            application.quit()
            return False
        pending = line.split()
        return True

    GLib.io_add_watch(sys.stdin, GLib.IO_IN | GLib.IO_HUP, read)
    GLib.timeout_add(200, step)
    application.run(["gajim"])


def dino(home, cert):
    path = home / ".local/share/dino"
    db = path / "dino.db"
    keys = path / "omemo.db"
    def wait(check, description):
        for _ in range(160):
            if check():
                return
            time.sleep(.15)
        raise RuntimeError("Dino timed out waiting for " + description)

    # Limit the certificate override to Dino's mount namespace.
    def start():
        return sp.Popen(["bwrap", "--die-with-parent", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc",
                         "--dev", "/dev", "--bind", str(home), str(home),
                         "--ro-bind", str(cert), "/etc/ssl/certs/ca-certificates.crt", "dino"],
                        stdin=sp.DEVNULL, stdout=sys.stderr, start_new_session=True)

    def stop(process):
        if process.poll() is None:
            os.killpg(process.pid, 15)
        process.wait(timeout=5)

    def x(*args):
        return sp.check_output(["xdotool", *args], text=True).strip()

    os.environ["XDG_RUNTIME_DIR"] = str(home)
    init = start()
    try:
        wait(lambda: keys.exists() and count(db, "SELECT count(*) FROM sqlite_master WHERE name='conversation'"), "schema")
        time.sleep(.5)
    finally:
        stop(init)
    # Seed only account and chat preferences in Dino's fresh schema.
    # Dino creates its own OMEMO identity and sessions on login.
    with sqlite3.connect(db) as profile:
        profile.execute("INSERT INTO account (bare_jid, resourcepart, password, enabled) VALUES (?, 'dino', ?, 1)", (USER, PASSWORD))
        profile.execute("INSERT INTO jid (bare_jid) VALUES (?)", (CONTACT,))
        profile.execute("""INSERT INTO conversation
            (account_id,jid_id,type,encryption,active,last_active,active_last_changed)
            VALUES (1,1,0,2,1,unixepoch(),unixepoch())""")
    process = start()
    try:
        for line in sys.stdin:
            args = line.split()
            if args == ["ready"]:
                wait(lambda: count(db, "SELECT count(*) FROM roster"), "login")
            else:
                if len(args) == 2:
                    wait(lambda: count(db, "SELECT count(*) FROM message WHERE body=? AND encryption=2", args[0]) == 1, "decryption")
                windows = x("search", "--onlyvisible", "--name", ".").splitlines()
                if len(windows) != 1:
                    raise RuntimeError("Expected only the disposable Dino chat window")
                window = windows[0]
                x("windowfocus", window)
                x("type", "--delay", "8", args[-1])
                x("key", "Return")
                wait(lambda: count(db, "SELECT count(*) FROM message WHERE body=? AND encryption=2", args[-1]) == 1, "send")
            ack()
    finally:
        stop(process)


def run():
    name = sys.argv[1]
    version = sp.check_output(["dpkg-query", "-W", "dino-im" if name == "dino" else name], text=True)
    print(version.strip())
    expected = {"dino": "0.5.1-1build2", "gajim": "2.4.3-1"}
    if version.split()[-1] != expected[name]:
        raise RuntimeError("Unexpected client version, check the profile and UI selectors")
    with tempfile.TemporaryDirectory() as root:
        home = Path(root)
        os.environ.update(HOME=root, XDG_DATA_HOME=root + "/.local/share",
                          XDG_CONFIG_HOME=root + "/.config", XDG_CACHE_HOME=root + "/.cache",
                          GTK_A11Y="none", GSK_RENDERER="cairo", GSETTINGS_BACKEND="memory")
        cert = home / "cert.pem"
        cert.write_bytes(base64.b64decode(input()))
        if name == "gajim":
            gajim(home, cert)
        else:
            dino(home, cert)


run()
