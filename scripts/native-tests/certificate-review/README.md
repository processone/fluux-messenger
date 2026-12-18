# Certificate review journey

Opt-in check of the desktop certificate-trust flow in the real app window. It drives the unsigned Dev
executable through the existing Linux (`tauri-driver` → WebKitWebDriver) or Windows (from WSL, Edge WebDriver)
harness, against disposable loopback servers. It is not part of the deterministic gate.

What it covers, in one session:

1. Prosody with a self-signed certificate, over direct TLS and STARTTLS, once with the fingerprint typed and once with the
   field empty: the sign-in is refused, **Review certificate** is offered, **Trust and retry** signs in, the connection
   details say *Trusted server key*, and **Forget server key** in Profile returns the account to refusal. A typed
   fingerprint one digit off keeps Trust and retry disabled.
2. Prosody with a private-authority leaf and its chain, over STARTTLS (as step 1) and direct TLS: the typed fingerprint
   signs in.
3. A second account on the same server stays refused, and trusting for it leaves the first account's saved record unchanged.
4. A valid same-key renewal signs in without a prompt over direct TLS and STARTTLS. A different key stops sign-in and reconnect with **Server key changed**, both key fingerprints and **Forget server key**.
5. A wrong-name leaf and an expired leaf: refused, and no Review offer.
6. A trusted certificate meets minimum 2 on TLS 1.3, and fails it on a TLS 1.2-only server.
7. With `SRV=1` (Linux): sign in by domain only, with a private resolver serving a direct TLS and a STARTTLS SRV record, and
   one Trust and retry completes.

`verify.mjs` then checks the servers' own logs against the window: every Prosody authentication follows its encrypted stream and
the counts match the sign-ins the window made; nothing completed a handshake or sent a byte to the wrong-name, expired or TLS 1.2
servers.

## Needs

Prosody 0.12 or newer (`PROSODY`, `PROSODYCTL` name its binaries), OpenSSL 3.4 or newer, Node, and the setup of the
[Linux](../linux-gui/README.md) or [Windows](../windows-gui/README.md) GUI harness. Commit the checkout first. The ports are
`PORT_BASE` (default 24000) plus 12, 13, 22, 23, 32, 33, 41, 42, 43, 62, 63 and, with `SRV=1`, port 53 in a private network namespace.
The page has a hard-coded English assumption: the Windows display language must be English.

## Run

Linux (build once with `node scripts/native-tests/linux-gui/build.mjs`):

```sh
scripts/native-tests/certificate-review/run.sh linux /absolute/new/work-dir /absolute/new/evidence-dir
# live DNS SRV in a private user, mount and network namespace; the distribution's resolv.conf is untouched:
SRV=1 scripts/native-tests/certificate-review/run.sh linux /absolute/new/work-dir-srv /absolute/new/evidence-dir-srv
```

Windows, from WSL, with an unlocked interactive desktop (build the workspace as the Windows README says):

```sh
scripts/native-tests/certificate-review/run.sh windows /absolute/new/work-dir /absolute/new/evidence-dir "$WORK"
```

`hold` mode keeps the servers up until `WORK_DIR/stop` exists (for a driver outside this script). `servers` mode starts the servers only, checks what each port serves and stops them:

```sh
scripts/native-tests/certificate-review/run.sh servers /absolute/new/work-dir /absolute/new/evidence-dir
```

Evidence: screenshots, `journey.jsonl` and, on Linux, the app's own logs (`app-logs/`) under `harness/`, `prosody-*.log`, `fixture-events.jsonl`, `dns-events.jsonl`,
`fingerprints.json`, `private-leaf.txt` and `verify.json`.

macOS (no WebDriver exists for the macOS web view, so the window is driven through System Events). Run the disposable lab build, never
the Dev app: the Dev app reads this account's saved Fluux items from the login keychain at launch, and Log out with "Clean local data"
deletes them; a scratch `HOME` does not isolate the keychain. The lab build keeps secrets in memory. Keep the Mac
unlocked and awake, grant the controlling process Accessibility access, and give the app an isolated home:

```sh
scripts/native-tests/certificate-review/run.sh hold /absolute/new/work-dir /absolute/new/evidence-dir &   # servers; writes evidence-dir/data.json
npm run build
TAURI_CONFIG="$(cat scripts/lab/startup-recovery/lab.conf.json)" cargo build --locked --manifest-path apps/fluux/src-tauri/Cargo.toml \
  --bin fluux --features production-tls,startup-recovery-lab,tauri/custom-protocol
osascript -l JavaScript scripts/native-tests/certificate-review/macos-window.js evidence-dir/data.json evidence-dir apps/fluux/src/i18n/locales \
  "$PWD/apps/fluux/src-tauri/target/debug/fluux" /absolute/scratch-home
touch /absolute/new/work-dir/stop    # stops the servers and copies the Prosody logs
node scripts/native-tests/certificate-review/verify.mjs evidence-dir
```

The script starts the app itself, once for every sign-in, with `HOME`, `CFFIXED_USER_HOME` and
`FLUUX_STARTUP_LAB_HOME` all set to the scratch home, which the lab build requires; if it stops early, end the app it
left running. It follows the system language (English or French labels), keeps "Remember me" off, and writes each
state's accessibility text as `.txt`, `journey.jsonl`, the app's log as `app.log` and `result.json`; it takes no
screenshots. It covers steps 1 to 6 above through the window, and reads the app's own record file for what Account
settings cannot show. The script records logged page-reload reconnect attempts in `reconnects` and adds them to the
expected `signedIn` count. `verify.mjs` compares that total with the server's actual authentication count. On builds
with the former wake detector, signing in more than three minutes after launch could cause an extra attempt. This
accounting is not a test of wake detection.

## Limits

The selectors use `data-testid` hooks added to the review panel, Forget row and connection details, and the English UI text for
the Profile button. The settings navigation reuses the connection-minimum journey's `[data-nav="settings"]` then **Profile**.
