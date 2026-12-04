# Native Windows GUI smoke from WSL

This opt-in smoke controls the actual unsigned **Fluux Messenger Dev GUI Test**
Windows executable through Windows-local `tauri-driver` and Edge WebDriver.
The WSL entry point starts the client on Windows, so neither driver needs a
network listener reachable from WSL. This is not a browser mock, installer,
tray qualification, window-switching test, or release qualification.

## Prerequisites

Use WSL on the same Windows computer as an unlocked interactive Windows desktop.
Windows needs Node satisfying the root `engines.node`, npm, Cargo/Rust MSVC,
Visual Studio C++ build tools with Windows SDK and CMake, and WebView2. WSL needs
Node, Git, `wslpath`, and access to Windows PowerShell. The entry point uses the
standard PowerShell location on the C drive; it does not change execution policy,
Windows permissions, firewall rules, signing settings or installed Fluux.

Use only reviewed, committed source on a trusted checkout. Dependency lifecycle
scripts run normally, including the required dependency patches. Building code
from an untrusted branch is not safe merely because its data is disposable.

## Build

Choose a **new** Windows-local workspace outside the checkout. Its final directory
name must start with `fluux-windows-gui-` and contain only letters, numbers and
hyphens. For example, from WSL:

```sh
WINDOWS_TEMP=$(powershell.exe -NoProfile -NonInteractive -Command '[IO.Path]::GetTempPath()' | tr -d '\r\n')
WORK="$(wslpath -u "$WINDOWS_TEMP")/fluux-windows-gui-$(cat /proc/sys/kernel/random/uuid)"
node scripts/native-tests/windows-gui/wsl.mjs build --workspace "$WORK"
```

If `powershell.exe` is not on WSL's PATH, use
`/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe` in the first command.
Reserve the whole build's CPU/memory through the host scheduler on a shared
computer. Cargo uses two build jobs. The native build can take substantially
longer than the smoke. The build also runs inside an owned Windows Job Object;
its one-hour deadline or a `build.cancel` file in the workspace stops its process
tree. SIGINT/SIGTERM at the WSL entry point requests that cancellation.

The build exports `git archive HEAD` into the Windows workspace, installs project
dependencies with lifecycle scripts, builds the SDK, and invokes the existing
Tauri Node entry point with `build --debug --no-bundle`. The Dev GUI override
selects `production-tls` and `windows-gui-test`, disables updater artifacts, and
retains the Dev identity family. No installer, signature or update is created.
An export has no Git metadata; the executable's embedded Git label may be
`unknown`. The sidecar records the full source commit, source archive digest,
executable digest, app version, features and identity instead.

Tools are workspace-local: Cargo installs pinned `tauri-driver` 2.0.5, and the
build downloads Edge WebDriver from Microsoft's distribution for the exact
registered WebView2 version. The launcher rejects a version mismatch after a
WebView2 update; create a new workspace rather than relabeling old tools or
executables. Keep the Windows CMake component installed with the compiler; the
build discovers its existing path without changing system settings.

## Preflight and run

```sh
node scripts/native-tests/windows-gui/wsl.mjs preflight --workspace "$WORK"
node scripts/native-tests/windows-gui/wsl.mjs run --workspace "$WORK" \
  --evidence /absolute/output/windows-smoke
```

Choose a **new** evidence directory outside both checkout and workspace. Its
parent must already exist. Windows writes directly through the WSL path; the
launcher does not copy a personal profile. Preflight requires input-desktop
access on the worker's current desktop, an active non-service session, the matching
tools and an unaltered executable whose sidecar matches the reviewed source commit.
An active remote-desktop session is supported; a disconnected session is refused.
The workspace and executable must both have been built from the current committed
checkout. Canonical parent paths are checked before any workspace/evidence write
or workspace removal; aliases cannot put evidence inside the checkout or workspace.
Missing prerequisites and failed assertions exit nonzero, never skip as a pass.

The native journey finds login, types `alex@example.org` without submitting,
sends Tab, verifies password focus, and invokes the read-only `get_tray_status`
command, asserting its two boolean fields. It saves `login.png`, `identity.json`,
`session.jsonl`, `native.log`, `anomalies.jsonl`, `worker-result.json`, `job.json`
and `cleanup.json`. The smoke reads the native default sidecar directory and requires
the frontend's startup diagnostics to appear inside an owned native profile.
The screenshot shows the test address and focused password field. Additional
`login-initial.png` and `login-address.png` frames show the preceding states; the protocol
log records the actual input, focus and native-response assertions. No password,
account sign-in, message or remote XMPP service is used.

## Journeys

The keyboard smoke proves only input, focus and a read-only native command. To
check behavior such as signing in, `run` accepts a JSON journey configuration
with the same module contract as the
[Linux harness](../linux-gui/README.md): after the smoke's assertions the worker
calls the module's `run(client, config, evidence, appPid, picture)` inside the
same owned job, profiles and cleanup.

```json
{
  "module": "scripts/native-tests/windows-gui/tls-sign-in/tls-sign-in-journey.mjs",
  "ca": "/absolute/wsl/path/disposable-ca.pem",
  "deadlineSeconds": 300,
  "paths": { "events": "/absolute/wsl/path/server.jsonl" },
  "data": { "any": "journey-specific values" }
}
```

- `module` is a repository-relative path to a regular file committed in the
  version the workspace was built from. The WSL entry point records its Git blob
  id; Windows refuses the run unless the exported file, reached without links or
  junctions, has exactly those bytes, so an edited export cannot run a journey
  under the original build identity.
- `ca` is the only trust root the app uses: the supervisor sets `SSL_CERT_FILE`
  for the app and removes every other spelling of `SSL_CERT_FILE` and
  `SSL_CERT_DIR`, since Windows names ignore case. Nothing is added to a Windows
  certificate store.
- `deadlineSeconds` (60 to 3600) replaces the smoke's 150-second supervisor
  deadline for the whole session, including the journey's own waits.
- Each `paths` entry, and `ca`, is converted to its Windows path. The translated
  configuration, with the module's blob id, is saved as `journey.json` in the
  evidence directory.

The journey receives `config.webdriver`, the shared WebDriver helper's URL,
`appPid()`, which returns the one owned Fluux process, and `picture(name)`, which
saves `name.png` in the evidence directory. A journey assertion failure fails the
run like a smoke failure; cleanup is unchanged.

### Disposable TLS sign-in

This journey shows that the actual Windows app can reach a disposable XMPP
service in WSL and sign in through a disposable certificate authority. It reuses
the Linux [Cancel journey's fixture](../linux-gui/cancel/README.md), which
offers only TLS 1.3 with the `X25519MLKEM768` hybrid group and accepts one
fixture account. Build the workspace first, then run from WSL:

```sh
bash scripts/native-tests/windows-gui/tls-sign-in/run-tls-sign-in.sh \
  /absolute/temp-directory "$WORK" /absolute/output/windows-tls-sign-in
bash scripts/native-tests/windows-gui/tls-sign-in/run-tls-sign-in.sh \
  /absolute/temp-directory "$WORK" /absolute/output/windows-tls-untrusted --untrusted-ca
```

WSL needs a C compiler, OpenSSL 3.5 or later with development files, and Node.
The launcher compiles the fixture, creates a CA and server certificate for
`xmpp.fixture.test` that expire in two days, and starts the fixture on WSL's
`127.0.0.1`. With WSL's mirrored networking, Windows reaches that loopback
listener directly; no firewall rule, port proxy or Windows setting changes. Any
local process could connect to the fixture while it runs; it holds no personal
data. The app signs in through `tls://127.0.0.1:<port>`, so the certificate is
still checked against the XMPP domain.

The normal run expects the fixture's independent `negotiated` event to show
TLS 1.3 and `X25519MLKEM768`, followed by authentication, presence and the
signed-in view (`signed-in.png`). `--untrusted-ca` gives the app a valid root that
did not issue the server certificate: the attempt must end at login with every
fixture connection closed, no completed handshake and no authentication during a
five-second observation (`untrusted-refused.png`). The app's own log must also
classify every refused handshake as `certificate-untrusted`, so an unreadable CA
or another TLS failure does not pass as a certificate refusal; those log lines are
kept as `native-handshake-failures.log`.

The launcher creates the output directory itself and refuses one that exists. The
harness evidence, including `result.json` and `journey.jsonl`, goes in its
`harness` subdirectory; the fixture's `server.jsonl` and `server-errors.log` sit
beside it. If setup fails, the launcher prints its certificate and fixture logs.
Certificates, keys and the compiled fixture are deleted when the launcher exits.

This route qualifies reachability and certificate trust for a journey, not any
TLS policy. A journey for another feature supplies its own fixture and
assertions through the same configuration.

## Isolation and ownership

A fresh browser profile alone is insufficient for the ordinary Dev executable:
its native startup can read saved credentials, migrate data and register URI
schemes. The **compile-time** `windows-gui-test` mode instead:

- refuses non-Windows, non-debug or non-production-TLS builds;
- refuses any identity other than `net.processone.fluux.dev.gui-test`;
- requires exclusive native data directories with this run's ownership token;
- installs the in-memory keyring backend before startup tasks and IPC;
- skips identity migration, updater registration and system URI registration;
- puts native logs under the test identity rather than the shared log directory.

Normal app builds do not enable this feature and keep their existing behavior.
The ordinary sidecar retains its default directory even when `--log-file` redirects
native tracing. The GUI test's default sidecar directory uses its disposable identity;
no frontend filesystem permission is widened.
The launcher exclusively creates the test identity directories under Windows'
actual roaming/local application-data folders. It refuses any existing directory,
including leftovers, instead of reading or deleting it. WebView2 receives its own
fresh `WEBVIEW2_USER_DATA_FOLDER`, and the session explicitly supplies that same
path as `webviewOptions.userDataFolder`. Edge WebDriver otherwise overrides the
environment with a separate temporary folder outside the owned roots. The worker
records observed paths before checking containment and reads only its own WebView2
process command lines and rejects user-data directories outside the owned roots.
Cleanup checks ownership tokens and removes
only the directories this invocation created. The compile-time backend is a
stand-in for secrets only; this smoke does not qualify Windows Credential Manager.

A Windows Job Object owns the worker, both drivers, Fluux and their descendants.
A separate job contains the build and its compiler/install subprocesses.
The supervisor atomically assigns the worker to its job during suspended creation,
then resumes it and uses kill-on-job-close without breakaway permission. Readiness checks verify that
both ports bind only loopback addresses (`127.0.0.1` or `::1`) and belong to the owned driver subtree before
sending protocol requests. Job shutdown verifies zero active members before
profile removal. Without that confirmation the launcher retains every profile and
records its paths in `cleanup.json`. Once stopped, cleanup tries each independently
owned directory even if another marker or removal fails. It never selects processes
by executable name.

## Failure and cancellation

```sh
node scripts/native-tests/windows-gui/wsl.mjs run --workspace "$WORK" \
  --evidence /absolute/output/windows-forced-failure --fail-after-session
```

Expect nonzero after native assertions and screenshot capture. Both success and
failure must leave `job.json` with `remaining: 0` and `cleanup.json` without an
error, with every owned directory removed. A nonempty `retained` or `errors` list is a
cleanup failure, not a pass. Protocol calls have 30-second
bounds. The supervisor allows the smoke's worker 150 seconds by default; a
journey's `deadlineSeconds` replaces that limit (see [Journeys](#journeys)). Job
shutdown has ten seconds. The WSL entry point converts SIGINT/SIGTERM to a cancellation file;
writing an empty `cancel` file in the run's evidence directory requests the same
shutdown. Cancellation and the deadline produce nonzero status.

Hard-killing the supervisor still closes its job and terminates owned processes,
but file cleanup cannot be guaranteed after a power loss or forcible termination
of the outer launcher. A later run refuses leftover native directories. Inspect
the previous ownership record and confirm no owned processes remain before
manually removing only those test directories. Never delete an installed or
ordinary Dev profile to make preflight pass.

Remove the source export, installed test tools and compiled output when done:

```sh
node scripts/native-tests/windows-gui/wsl.mjs clean --workspace "$WORK"
```

Keep `build.log` from the workspace if diagnosing a failed build. The build worker
captures subprocess diagnostics there explicitly and the parent replays the file
to the WSL command's output, including when that output is redirected.

Build, preflight, run and clean share an exclusive workspace lease. The lease file
is a sibling of the workspace, so recursive removal cannot unlock it halfway through.
The launcher marks the Windows handoff before starting it and releases the lease
only after confirmed job shutdown, or when no app/build worker was started.
Prerequisite discovery happens before the protected Windows handoff. A definite
process-creation failure preserves its launch error and releases the lease; run
also removes the profiles it created when no supervisor could start. Once a
supervisor might have run, missing shutdown confirmation retains the lease and
blocks clean as well as another run. Clean verifies the workspace marker while
holding the same lease used for removal.
Do not remove that file to bypass the guard: first reconcile the job evidence and
confirm that the owned processes have exited. Workspaces from older harness versions
without the guard-version marker are refused rather than deleted blindly.
Evidence stays outside the workspace and survives cleanup. No source, dependency
or process should be left running after a completed smoke.

## Checks and proof limits

Run `node --test scripts/native-tests/windows-gui/common.test.mjs` for provenance
and argument contracts. On Windows, run
`node --test scripts/native-tests/windows-gui/job.test.mjs` for real descendant
and cancellation cleanup, and the whole native crate with
`cargo test --locked --features production-tls,windows-gui-test`. These checks do
not open Fluux and do not replace the native smoke. The existing local affected
selector and platform gates still apply; hosted Windows checks compile the
isolated feature and exercise the Job Object without needing GUI drivers.

After changes to the harness or isolated startup, repeat the actual Windows
journey and forced-failure cleanup on the target desktop. Keep the executable,
source identity, screenshot, protocol transcript and cleanup records together.
An unlocked desktop or a successful build alone is not proof of real app input.
