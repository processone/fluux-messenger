"""Run the opt-in Conversations exchange on a disposable Android 14 ARM64 emulator."""

import argparse
import hashlib
import os
from pathlib import Path
import re
import ssl
import subprocess
import tempfile
import time
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
AVD = "fluux_interop"
PACKAGE = "eu.siacs.conversations"
# F-Droid 2.21.5+free, version code 4218804
APK_SHA256 = "a50e5c89c66311079ff2ea6ced51bebf3c6e0dc29f45d52e5c14e69ae31a213a"


def adb(*args):
    return subprocess.check_output(
        ["adb", "-s", "emulator-5580", *args], timeout=180 if args[0] == "install" else 30, text=True
    ).strip()


def check_device():
    if adb("emu", "avd", "name").splitlines()[0] != AVD:
        raise RuntimeError("Expected dedicated fluux_interop emulator on port 5580")


def screen():
    try:
        raw = adb("exec-out", "uiautomator", "dump", "/dev/tty")
    except subprocess.TimeoutExpired:
        # A cold emulator can stall a snapshot. Retry only the read, never a tap or send.
        raw = adb("exec-out", "uiautomator", "dump", "/dev/tty")
    end = "</hierarchy>"
    if end not in raw:
        return ET.Element("hierarchy")
    return ET.fromstring(raw[:raw.index(end) + len(end)])


def find(tree, name, text=None):
    for node in tree.iter("node"):
        if node.get("resource-id") == name and (text is None or node.get("text") == text):
            return node
    return None


def login_screen():
    tree = screen()
    if find(tree, "com.google.android.apps.nexuslauncher:id/launcher") is not None:
        check_device()
        adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.ui.ConversationActivity")
        return screen()
    # Android can offer to close a busy app on first boot. Give it one
    # more chance to respond without restarting it or dismissing permissions.
    wait = find(tree, "android:id/aerr_wait")
    if wait is not None:
        tap(wait)
        return screen()
    return tree


def control(name, text=None, *, during_login=False):
    for _ in range(10):
        tree = login_screen() if during_login else (chat_screen() if name == "action_security" else screen())
        wait = find(tree, "android:id/aerr_wait")
        if wait is not None and not during_login:
            check_device()
            tap(wait)
            continue
        node = find(tree, PACKAGE + ":id/" + name, text)
        if node is not None:
            return node
    shown = [n.get("resource-id") for n in tree.iter("node") if n.get("resource-id")]
    raise RuntimeError(f"Missing Conversations control {name}, visible controls {shown[:20]}")


def tap(node, long_press=False):
    if node is None:
        raise RuntimeError("Missing UI control")
    left, top, right, bottom = map(int, re.findall(r"-?\d+", node.attrib["bounds"]))
    x, y = str((left + right) // 2), str((top + bottom) // 2)
    if long_press:
        adb("shell", "input", "swipe", x, y, x, y, "850")
    else:
        adb("shell", "input", "tap", x, y)


def login(cert):
    adb("reverse", "tcp:45283", "tcp:45283")
    adb("reverse", "tcp:5222", "tcp:45282")
    adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.ui.ConversationActivity")
    tap(control("use_existing", during_login=True))
    # A slow first boot can leave the welcome screen visible after the first tap.
    for _ in range(16):
        tree = login_screen()
        field = find(tree, PACKAGE + ":id/account_jid")
        if field is not None:
            break
        welcome = find(tree, PACKAGE + ":id/use_existing")
        if welcome is not None:
            tap(welcome)
    else:
        raise RuntimeError("Conversations did not open the account form")
    def enter(name, value):
        # On busy emulators an input event can arrive before focus changes.
        # Verify the JID and only the masked length of the disposable password.
        for _ in range(4):
            node = control(name, during_login=True)
            if node.get("focused") != "true":
                tap(node)
                node = control(name, during_login=True)
                if node.get("focused") != "true":
                    continue
            adb("shell", "input", "keyevent", "KEYCODE_MOVE_END")
            adb("shell", "input", "keyevent", *(["KEYCODE_DEL"] * 32))
            adb("shell", "input", "text", value)
            shown = control(name, during_login=True).get("text", "")
            if (shown == value if name == "account_jid" else len(shown) == len(value)):
                return
            print("Retrying disposable field", name, "length", len(shown), flush=True)
        raise RuntimeError("Could not fill " + name)
    enter("account_jid", "legacy@localhost")
    enter("account_password", "pw-legacy-1")
    tap(control("save_button", during_login=True))

    # Only trust the certificate generated for this disposable server.
    digest = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert.read_text())).digest().hex(":")
    def retry_form(tree):
        save = find(tree, PACKAGE + ":id/save_button")
        account = find(tree, PACKAGE + ":id/account_jid")
        if (save is not None and save.get("enabled") == "true"
                and account is not None and account.get("text") == "legacy@localhost"
                and find(tree, PACKAGE + ":id/textinput_error") is not None):
            tap(save)
            return True
        return False

    retries = 0
    for _ in range(20):
        tree = login_screen()
        details = find(tree, "android:id/message")
        if details is not None:
            if "SHA-256: " + digest not in details.attrib["text"]:
                raise RuntimeError("Unexpected server certificate or login dialog")
            tap(find(tree, "android:id/button1", "Always"))
            break
        if retries < 4 and retry_form(tree):
            retries += 1
    else:
        error = find(tree, PACKAGE + ":id/textinput_error")
        if error is not None:
            print("Account form error:", error.get("text"), flush=True)
        controls = [n.get("resource-id") for n in tree.iter("node") if n.get("resource-id")]
        raise RuntimeError("No test certificate prompt, visible controls " + str(controls[:20]))
    # On a slow emulator the connection may time out before or during the
    # certificate prompt. Keep the same bounded retry budget across both.
    for _ in range(24):
        tree = login_screen()
        if find(tree, PACKAGE + ":id/fab") is not None:
            return
        if retries < 4 and retry_form(tree):
            retries += 1
            continue
        for name, text in [(PACKAGE + ":id/cancel_button", "Skip"),
                           ("android:id/button1", "Next"), ("android:id/button2", "Deny"),
                           ("com.android.permissioncontroller:id/permission_deny_button", None)]:
            button = find(tree, name, text)
            if button is not None:
                tap(button)
                break
    controls = [n.get("resource-id") for n in tree.iter("node") if n.get("resource-id")]
    raise RuntimeError("Conversations did not reach the chat list, visible controls " + str(controls[:20]))


def stop():
    check_device()
    previous = adb("shell", "pidof", PACKAGE)
    adb("shell", "am", "force-stop", PACKAGE)
    return previous


def start(previous=None, empty=False):
    check_device()
    adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.ui.ConversationActivity")
    for _ in range(10):
        tree = screen()
        ready = find(tree, PACKAGE + ":id/fab") if empty else find(tree, PACKAGE + ":id/conversation_name", "sender")
        if ready is not None:
            if adb("shell", "pidof", PACKAGE) == previous:
                raise RuntimeError("Conversations process did not restart")
            return
        deny = find(tree, "com.android.permissioncontroller:id/permission_deny_and_dont_ask_again_button")
        if deny is not None:
            tap(deny)
    raise RuntimeError("Stored Conversations chat missing after restart")


def chat_screen():
    tree = screen()
    # A busy emulator can return to the launcher during recovery. Reopen
    # the existing conversation without repeating a send.
    recovery = os.environ.get("OMEMO_ANDROID") in ("mixed-mam-resume", "mixed-mam-reconnect", "mixed-mam-disjoint-live", "mixed-mam-disjoint", "mixed-mam-inside", "mixed-mam-auto", "mixed-mam-pages", "mixed-mam-overlap", "mixed-mam-live", "mixed-mam", "desktop-rotation-mam", "desktop-rotation", "desktop-mam", "desktop-retry", "desktop-crash", "receipt-restart")
    if recovery and find(tree, "com.google.android.apps.nexuslauncher:id/launcher") is not None:
        check_device()
        adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.ui.ConversationActivity")
        for _ in range(10):
            tree = screen()
            if find(tree, PACKAGE + ":id/text_input") is not None:
                break
            chat = find(tree, PACKAGE + ":id/conversation_name", "sender")
            if chat is not None:
                tap(chat)
                return screen()
    return tree


def exactly_once(body):
    for _ in range(8):
        bubbles = [node.get("text", "") for node in chat_screen().iter("node")
                   if node.get("resource-id") == PACKAGE + ":id/message_body"]
        if sum(text.count(body) for text in bubbles) > 1:
            raise RuntimeError("Duplicate decrypted message in Conversations")
        if body in bubbles:
            return
    foreground = adb("shell", "dumpsys", "window")
    window = next((line for line in foreground.splitlines() if "mCurrentFocus" in line), "unknown")
    raise RuntimeError("Expected message not visible in Conversations: " + window)


def send(response):
    check_device()
    if not re.fullmatch("Android[a-f0-9]{32}", response):
        raise ValueError("Invalid reply nonce")
    if control("action_security").get("content-desc") != "Encrypted with OMEMO":
        raise RuntimeError("Conversations does not show OMEMO")
    tap(control("text_input"))
    adb("shell", "input", "text", response)
    tap(control("textSendButton"))
    exactly_once(response)


def wait_text(text):
    for _ in range(6):
        for node in screen().iter("node"):
            if node.get("text") == text:
                return node
    raise RuntimeError("Missing Android menu item or document")


def save_file(caption, digest, offline):
    check_device()
    if offline:
        start()
        tap(control("conversation_name", "sender"))
    exactly_once(caption)
    # The latest file and its separate caption must be adjacent, in that order.
    for _ in range(10):
        parts = [n for n in screen().iter("node") if n.get("resource-id") in
                 (PACKAGE + ":id/download_button", PACKAGE + ":id/message_body")]
        if len(parts) < 2 or parts[-1].get("text") != caption:
            continue
        button = parts[-2]
        if button.get("resource-id") != PACKAGE + ":id/download_button":
            continue
        if button.get("text", "").startswith("Download"):
            tap(button)
            continue
        if button.get("text") == "Open file":
            break
    else:
        raise RuntimeError("Missing downloaded file followed by caption")
    tap(button, long_press=True)
    tap(wait_text("Save"))
    for _ in range(15):
        hashes = adb("shell", "sha256sum /sdcard/Download/Conversations/*.bin 2>/dev/null || true")
        if sum(line.startswith(digest + " ") for line in hashes.splitlines()) == 1:
            return
        time.sleep(1)
    raise RuntimeError("Saved file does not match the Fluux source")


def send_file(path, caption):
    check_device()
    if not re.fullmatch(r"[a-f0-9]{12}\.txt", path.name):
        raise ValueError("Invalid fixture filename")
    target = "/sdcard/Download/" + path.name
    adb("push", str(path), target)
    adb("shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
        "-d", "file://" + target)
    tap(control("attach_button"))
    for _ in range(5):
        icon = next((node for node in screen().iter("node") if node.get("content-desc") == "File"), None)
        if icon is not None:
            tap(icon)
            break
    else:
        raise RuntimeError("Missing File attachment action")
    for _ in range(8):
        tree = screen()
        document = find(tree, "android:id/title", path.name)
        if document is not None:
            tap(document)
            break
        roots = next((n for n in tree.iter("node") if n.get("content-desc") == "Show roots"), None)
        if roots is not None:
            tap(roots)
            tap(wait_text("Downloads"))
    else:
        raise RuntimeError("Document missing from picker: " + str([n.get("resource-id") for n in tree.iter("node")][:20]))
    control("media_preview")
    tap(control("textSendButton"))
    control("text_input")
    send(caption)


def reinstall():
    # Only the runner that provisioned this temporary AVD supplies the marker.
    check_device()
    state = Path(os.environ["OMEMO_LIVE_STATE"])
    apk = Path(os.environ["OMEMO_TEST_APK"])
    if os.environ.get("OMEMO_ANDROID") not in ("replacement", "retirement", "desktop") or not (state / "ready").is_file():
        raise RuntimeError("Reinstall requires an active replacement fixture")
    if hashlib.sha256(apk.read_bytes()).hexdigest() != APK_SHA256:
        raise RuntimeError("Unexpected Conversations APK")
    marker = (state / "avd-marker").read_text()
    if not re.fullmatch("[0-9a-f]{32}", marker) or adb("shell", "cat", "/data/local/tmp/fluux-avd") != marker:
        raise RuntimeError("Unexpected Android installation")
    if adb("uninstall", PACKAGE) != "Success":
        raise RuntimeError("Conversations uninstall failed")
    adb("install", str(apk))
    login(state / "cert.pem")
    start(stop(), empty=True)


def run(root, apk, bottles, scenario):
    sdk = Path(os.environ["ANDROID_HOME"])
    if "emulator-5580" in subprocess.check_output(["adb", "devices"], text=True):
        raise RuntimeError("Emulator port 5580 already occupied")
    avd = root / (AVD + ".avd")
    avd.mkdir()
    (root / (AVD + ".ini")).write_text(f"path={avd}\ntarget=android-34\n")
    config = """AvdId=fluux_interop
abi.type=arm64-v8a
hw.cpu.arch=arm64
hw.cpu.ncore=4
hw.keyboard=yes
hw.ramSize=2048
hw.lcd.width=720
hw.lcd.height=1280
hw.lcd.density=280
image.sysdir.1=system-images/android-34/google_apis/arm64-v8a/
tag.id=google_apis
disk.dataPartition.size=3G
"""
    if scenario in ("mixed-mam-resume", "mixed-mam-reconnect", "mixed-mam-disjoint-live", "mixed-mam-disjoint", "mixed-mam-inside", "mixed-mam-auto", "mixed-mam-pages", "mixed-mam-overlap", "mixed-mam-live", "mixed-mam", "desktop-rotation", "desktop-rotation-mam"):
        # Preserve the logical viewport with fewer pixels for software rendering.
        config = config.replace("width=720", "width=540").replace("height=1280", "height=960").replace("density=280", "density=210")
    (avd / "config.ini").write_text(config)
    state = root / "server"
    server = subprocess.Popen(["bash", HERE / "ejabberd-native.sh", "run", state,
                               "45281", bottles.resolve(), "conversations"],
                              env=dict(os.environ, OMEMO_ANDROID=scenario))
    emulator = None
    try:
        emulator = subprocess.Popen([
            sdk / "emulator/emulator", "-avd", AVD, "-port", "5580", "-no-window",
            "-no-snapshot", "-no-audio", "-no-boot-anim", "-gpu", "swiftshader_indirect",
        ], env=dict(os.environ, ANDROID_AVD_HOME=str(root)), stdout=subprocess.DEVNULL)
        boot_limit = 600 if scenario in ("mixed-mam-resume", "mixed-mam-reconnect", "mixed-mam-disjoint-live", "mixed-mam-disjoint", "mixed-mam-inside", "mixed-mam-auto", "mixed-mam-pages", "mixed-mam-overlap", "mixed-mam-live", "mixed-mam", "desktop-rotation", "desktop-rotation-mam") else 240
        deadline = time.monotonic() + boot_limit
        while time.monotonic() < deadline:
            if server.poll() is not None or emulator.poll() is not None:
                raise RuntimeError(f"Startup failed: server={server.poll()}, emulator={emulator.poll()}")
            try:
                if (state / "ready").exists() and adb("wait-for-device", "shell", "getprop", "sys.boot_completed") == "1":
                    break
            except subprocess.TimeoutExpired:
                # A cold boot can outlast one adb call. Keep the overall deadline.
                continue
            time.sleep(1)
        else:
            raise TimeoutError("Android or ejabberd boot timed out")
        check_device()
        if scenario in ("mixed-mam-resume", "mixed-mam-reconnect", "mixed-mam-disjoint-live", "mixed-mam-disjoint", "mixed-mam-inside", "mixed-mam-auto", "mixed-mam-pages", "mixed-mam-overlap", "mixed-mam-live", "mixed-mam", "desktop-rotation-mam", "desktop-rotation", "legacy-rotation", "persistence", "withdrawal", "notifications", "reconnect", "partial-sync", "keychain-unlock", "concurrent", "burst-loss", "burst-expiry", "burst-mam", "dual-recovery", "owner-crash", "owner-reconnect", "competing-takeover", "cascading-crash", "cascading-reconnect", "server-restart", "server-crash", "receipt-restart", "desktop-mam", "desktop-retry", "desktop-crash"):
            adb("shell", "settings", "put", "system", "screen_off_timeout", "900000")
        for setting in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale"):
            adb("shell", "settings", "put", "global", setting, "0")
        adb("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "0")
        print("Android and ejabberd ready, installing Conversations", flush=True)
        if scenario in ("replacement", "retirement", "desktop"):
            marker = state / "avd-marker"
            marker.write_text(os.urandom(16).hex())
            adb("push", str(marker), "/data/local/tmp/fluux-avd")
        adb("install", str(apk.resolve()))
        login(state / "cert.pem")
        # Start the file and device scenarios from a normal cold launch.
        if scenario in ("legacy-rotation", "desktop-rotation-mam"):
            stop()
        elif scenario != "1":
            start(stop(), empty=True)
        print("Conversations logged in to disposable ejabberd", flush=True)
        subprocess.run(["npm", "run", "test:run", "-w", "@fluux/omemo-plugin", "--",
                        "src/live/conversations.live.test.ts"], cwd=HERE.parents[3],
                       env=dict(os.environ, OMEMO_ANDROID=scenario, OMEMO_TEST_APK=str(apk.resolve()),
                                NODE_EXTRA_CA_CERTS=str(state / "cert.pem"), OMEMO_LIVE_STATE=str(state),
                                OMEMO_LIVE_WS="ws://127.0.0.1:45281/ws"),
                       check=True, timeout=540)
        if scenario in ("replacement", "retirement", "desktop"):
            print("Before device removal, Conversations reply addressed " + (state / "reply-recipients").read_text())
    finally:
        if state.is_dir():
            (state / "stop.request").touch()
        if emulator is not None:
            emulator.terminate()
        for process in (server, emulator):
            if process is not None:
                try:
                    process.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    live = commands.add_parser("run")
    live.add_argument("apk", type=Path)
    live.add_argument("bottles", type=Path)
    scenarios = live.add_mutually_exclusive_group()
    scenarios.add_argument("--mixed-mam-resume", dest="scenario", action="store_const", const="mixed-mam-resume")
    scenarios.add_argument("--mixed-mam-reconnect", dest="scenario", action="store_const", const="mixed-mam-reconnect")
    scenarios.add_argument("--mixed-mam-disjoint-live", dest="scenario", action="store_const", const="mixed-mam-disjoint-live")
    scenarios.add_argument("--mixed-mam-disjoint", dest="scenario", action="store_const", const="mixed-mam-disjoint")
    scenarios.add_argument("--mixed-mam-inside", dest="scenario", action="store_const", const="mixed-mam-inside")
    scenarios.add_argument("--mixed-mam-auto", dest="scenario", action="store_const", const="mixed-mam-auto")
    scenarios.add_argument("--mixed-mam-pages", dest="scenario", action="store_const", const="mixed-mam-pages")
    scenarios.add_argument("--mixed-mam-overlap", dest="scenario", action="store_const", const="mixed-mam-overlap")
    scenarios.add_argument("--mixed-mam-live", dest="scenario", action="store_const", const="mixed-mam-live")
    scenarios.add_argument("--mixed-mam", dest="scenario", action="store_const", const="mixed-mam")
    scenarios.add_argument("--desktop-rotation-mam", dest="scenario", action="store_const", const="desktop-rotation-mam")
    scenarios.add_argument("--desktop-rotation", dest="scenario", action="store_const", const="desktop-rotation")
    scenarios.add_argument("--legacy-rotation", dest="scenario", action="store_const", const="legacy-rotation")
    scenarios.add_argument("--attachments", dest="scenario", action="store_const", const="files")
    scenarios.add_argument("--desktop-retry", dest="scenario", action="store_const", const="desktop-retry")
    scenarios.add_argument("--desktop-crash", dest="scenario", action="store_const", const="desktop-crash")
    scenarios.add_argument("--desktop-mam", dest="scenario", action="store_const", const="desktop-mam")
    scenarios.add_argument("--owner-crash", dest="scenario", action="store_const", const="owner-crash")
    scenarios.add_argument("--owner-reconnect", dest="scenario", action="store_const", const="owner-reconnect")
    scenarios.add_argument("--competing-takeover", dest="scenario", action="store_const", const="competing-takeover")
    scenarios.add_argument("--cascading-crash", dest="scenario", action="store_const", const="cascading-crash")
    scenarios.add_argument("--cascading-reconnect", dest="scenario", action="store_const", const="cascading-reconnect")
    scenarios.add_argument("--server-restart", dest="scenario", action="store_const", const="server-restart")
    scenarios.add_argument("--server-crash", dest="scenario", action="store_const", const="server-crash")
    scenarios.add_argument("--receipt-restart", dest="scenario", action="store_const", const="receipt-restart")
    scenarios.add_argument("--dual-recovery", dest="scenario", action="store_const", const="dual-recovery")
    scenarios.add_argument("--burst-mam", dest="scenario", action="store_const", const="burst-mam")
    scenarios.add_argument("--burst-expiry", dest="scenario", action="store_const", const="burst-expiry")
    scenarios.add_argument("--burst-loss", dest="scenario", action="store_const", const="burst-loss")
    scenarios.add_argument("--keychain-unlock", dest="scenario", action="store_const", const="keychain-unlock")
    scenarios.add_argument("--concurrent", dest="scenario", action="store_const", const="concurrent")
    scenarios.add_argument("--partial-sync", dest="scenario", action="store_const", const="partial-sync")
    scenarios.add_argument("--reconnect", dest="scenario", action="store_const", const="reconnect")
    scenarios.add_argument("--multi-device", dest="scenario", action="store_const", const="devices")
    scenarios.add_argument("--replacement", dest="scenario", action="store_const", const="replacement")
    scenarios.add_argument("--retirement", dest="scenario", action="store_const", const="retirement")
    scenarios.add_argument("--desktop", dest="scenario", action="store_const", const="desktop")
    scenarios.add_argument("--reuse", dest="scenario", action="store_const", const="reuse")
    scenarios.add_argument("--approval", dest="scenario", action="store_const", const="approval")
    scenarios.add_argument("--persistence", dest="scenario", action="store_const", const="persistence")
    scenarios.add_argument("--withdrawal", dest="scenario", action="store_const", const="withdrawal")
    scenarios.add_argument("--notifications", dest="scenario", action="store_const", const="notifications")
    live.set_defaults(scenario="1")
    commands.add_parser("reinstall")
    save = commands.add_parser("save-file")
    save.add_argument("caption")
    save.add_argument("digest")
    save.add_argument("--offline", action="store_true")
    upload = commands.add_parser("send-file")
    upload.add_argument("path", type=Path)
    upload.add_argument("caption")
    burst = commands.add_parser("check-burst")
    burst.add_argument("prefix")
    burst.add_argument("count", type=int)
    check = commands.add_parser("check-message")
    check.add_argument("body")
    check.add_argument("--open", action="store_true")
    unreadable = commands.add_parser("check-unreadable")
    unreadable.add_argument("original")
    unreadable.add_argument("body")
    commands.add_parser("restart")
    commands.add_parser("stop")
    commands.add_parser("recover").add_argument("body")
    commands.add_parser("send").add_argument("response")
    commands.add_parser("send-first").add_argument("response")
    android = commands.add_parser("reply")
    android.add_argument("body")
    android.add_argument("response")
    android.add_argument("--archived")
    android.add_argument("--in-chat", action="store_true")
    args = parser.parse_args()
    if args.command == "reinstall":
        reinstall()
    elif args.command == "save-file":
        save_file(args.caption, args.digest, args.offline)
    elif args.command == "send-file":
        send_file(args.path, args.caption)
    elif args.command == "check-burst":
        check_device()
        # Conversations can merge adjacent messages into one visible bubble.
        pattern = re.compile(re.escape(args.prefix) + r"(\d+)")
        for _ in range(12):
            seen = [int(index) for node in chat_screen().iter("node")
                    if node.get("resource-id") == PACKAGE + ":id/message_body"
                    for index in pattern.findall(node.get("text", ""))]
            if len(seen) >= args.count:
                break
        if seen != list(range(args.count)):
            raise RuntimeError(f"Unexpected Conversations delivery order or count: {seen}")
    elif args.command == "check-message":
        check_device()
        if args.open:
            tap(control("conversation_name", "sender"))
        exactly_once(args.body)
    elif args.command == "send-first":
        check_device()
        # Launch directly into the roster chat. An empty chat list may never
        # appear on cold start. send() checks the OMEMO indicator before typing.
        adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW",
            "-d", "xmpp:sender@localhost?message", "-p", PACKAGE)
        send(args.response)
    elif args.command == "reply":
        check_device()
        if not args.archived and not args.in_chat:
            tap(control("conversation_name", "sender"))
        exactly_once(args.body)
        send(args.response)
        if args.archived:
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
            exactly_once(args.archived)
    elif args.command == "send":
        send(args.response)
    elif args.command == "stop":
        stop()
        # Allow the one-second stream resumption window to expire.
        time.sleep(2)
    elif args.command == "recover":
        start()
        tap(control("conversation_name", "sender"))
        exactly_once(args.body)
    elif args.command == "check-unreadable":
        check_device()
        # The server has already handed this exact message to the phone.
        # Require a live chat with a readable control, even if unreadable
        # messages are silently discarded by this Conversations version.
        for _ in range(3):
            bubbles = [node.get("text", "") for node in screen().iter("node")
                       if node.get("resource-id") == PACKAGE + ":id/message_body"]
            if any(args.body in text for text in bubbles):
                raise RuntimeError("Original phone displayed the replacement message")
            if args.original not in bubbles:
                raise RuntimeError("Original phone lost the readable control message")
    elif args.command == "restart":
        start(stop())
    else:
        if hashlib.sha256(args.apk.read_bytes()).hexdigest() != APK_SHA256:
            parser.error("Expected Conversations 2.21.5+free from F-Droid")
        with tempfile.TemporaryDirectory(prefix="fluux-android-", dir="/private/tmp") as tmp:
            run(Path(tmp), args.apk, args.bottles, args.scenario)
