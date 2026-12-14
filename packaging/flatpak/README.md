# Fluux Flatpak builds

GitHub Releases still uses `net.process_one.fluux.yaml` to package the Linux
executable, desktop file and icons staged by `.github/workflows/release.yml`.
Flatpak Builder installs the runtime and SDK specified in the manifest.
Both builds inherit that version. The source build has no release credentials or
publication step and does not gate GitHub releases.

## Build a Flathub candidate

Run **Flatpak source build** from GitHub Actions on a branch or stable tag
available in processone/fluux-messenger. The manual run uploads the recipe
as `flatpak-submission`, builds on x86_64 and ARM64, runs the Flathub
linters and uploads test bundles. Relevant pull requests only check the
recipe. A PR merge commit may be unavailable to a separate Git clone.

To generate the same files locally, start at the repository root with a
clean checkout of the desired revision and the workspace dependencies
installed (`npm ci`). Choose an output directory that does not exist.

```sh
node --test scripts/flatpak.test.mjs
node scripts/flatpak-source.mjs flatpak-candidate
cd flatpak-candidate
```

The generator reads the packaging files from the checkout. It pins the
application to HEAD and reads both lockfiles from that commit. It reuses the
release permissions, tray modules and install commands. The generated recipe
adds Node 24 and Rust stable. Flatpak Builder downloads the
checksum-pinned npm tarballs and crates before the offline build. Regenerate
both source lists for every release. Unsupported registries or integrity
formats should be reviewed before adding support.

On Linux with Flathub and org.flatpak.Builder installed, follow the
[Flathub submission checks](https://docs.flathub.org/docs/for-app-authors/submission).

```sh
flatpak run --command=flathub-build org.flatpak.Builder net.process_one.fluux.yaml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest net.process_one.fluux.yaml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder repo repo
```

Use a disposable Linux account or VM for testing. Both builds use
`net.process_one.fluux` and share the same application data. Check launch,
XMPP links, sign-in after restart, tray, notifications, uploads and downloads.
Review the permission notes below before submission.

Only submit the generated YAML, JSON source lists and modules directory.
Keep the GitHub binary packaging path until both architectures pass and the
source bundles have been tested. After Flathub accepts the application,
stable releases can open update PRs in its packaging repository.

## Test an installed bundle on Linux or WSL2

The smoke job uses the same script on both Ubuntu architectures and locally.
Use a normal user in Ubuntu 24.04 on Linux or WSL2, with a checkout on the
Linux filesystem. No running desktop or WSLg display is required. Install
the test tools once:

```sh
sudo apt-get update
sudo apt-get install -y flatpak dbus-daemon xvfb xauth xdotool imagemagick tesseract-ocr tesseract-ocr-eng python3
```

Download the matching `fluux-source-X64` or `fluux-source-ARM64` artifact
from a trusted Flatpak source build. Extract it into `candidate/` and run
from the repository root with a new output directory:

```sh
scripts/native-tests/flatpak/run.sh candidate/fluux-source.flatpak evidence
```

Allow space and network access to install the GNOME runtime from Flathub.
Each run creates a temporary user installation and home, a private D-Bus
session and an Xvfb display. The test checks a visible Fluux window and
reads the English login form from its pixels with Tesseract. It stops that
Flatpak instance, starts the installed app again with the same profile and
repeats the check. It requires no account. This covers X11 startup and
restart. It does not exercise sign-in, graceful quit, Wayland or the tray.

Inspect `startup.png`, `restart.png`, the recognized text and the application,
session and Xvfb logs in the output directory. GitHub Actions uploads these
as `flatpak-smoke-X64` and `flatpak-smoke-ARM64` even on test failure.

## Permission notes for the Flathub submission

Both packages use `net.process_one.fluux`. The internal Tauri identifier
remains `net.processone.fluux` on all desktop platforms.

- `--filesystem=~/.var/app/net.processone.fluux:ro` allows a first-launch
  copy of data and configuration from the preceding GitHub Flatpak. The
  old files remain untouched. Review this permission with Flathub before
  submission. The older `com.processone.fluux` sandbox is not requested.
- `--share=network` connects to XMPP servers and transfers attachments over HTTP.
- `--socket=wayland` and `--socket=fallback-x11` support Wayland and X11
  desktops. `--share=ipc` supports X11 shared memory and `--device=dri`
  allows accelerated WebKitGTK rendering.
- `--socket=pulseaudio` plays notification sounds and audio attachments.
- `--talk-name=org.freedesktop.secrets` lets the Linux keyring backend
  store and retrieve credentials when the user chooses to remember them.
- `--talk-name=org.freedesktop.Notifications` lets the current Linux backend
  open the relevant conversation on a notification click, including while
  hidden in the tray, and dismiss notifications when messages are read.
- `--talk-name=org.kde.StatusNotifierWatcher` lets Fluux check for a tray
  host before hiding the window. `--filesystem=xdg-run/tray-icon:create`
  lets AppIndicator share icon files with that host.

Attachment downloads use a Save dialog. Keep `--filesystem=xdg-download`
disabled unless direct saving requires directory access. Before submission,
verify that the installed Flatpak can save an attachment through the file
chooser and that cancelling leaves no file.

### Notification portal review

[Flathub requires portals where suitable](https://docs.flathub.org/docs/for-app-authors/requirements#permissions).
The [notification portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Notification.html)
supports default actions, action targets and removal by ID. Switching requires
adapting the Linux notification backend and testing click routing while hidden
and dismissal per conversation. Removing the D-Bus permission alone would
break the current backend.
