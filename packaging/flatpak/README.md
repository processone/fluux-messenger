# Fluux Flatpak builds

GitHub Releases still uses `net.processone.fluux.yaml` to package the Linux
executable, desktop file and icons staged by `.github/workflows/release.yml`.
That job currently uses GNOME 49. Keep its runtime install and manifest in
sync when upgrading it. The source build has no release credentials or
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
uses GNOME 51, Node 24 and Rust stable. Flatpak Builder downloads the
checksum-pinned npm tarballs and crates before the offline build. Regenerate
both source lists for every release. Unsupported registries or integrity
formats should be reviewed before adding support.

On Linux with Flathub and org.flatpak.Builder installed, follow the
[Flathub submission checks](https://docs.flathub.org/docs/for-app-authors/submission).

```sh
flatpak run --command=flathub-build org.flatpak.Builder net.processone.fluux.yaml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest net.processone.fluux.yaml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder repo repo
```

Use a disposable Linux account or VM for testing. Both builds use
`net.processone.fluux` and share the same application data. Check launch,
XMPP links, sign-in after restart, tray, notifications, uploads and downloads.
Review the permissions including legacy data migration before submission.

Only submit the generated YAML, JSON source lists and modules directory.
Keep the GitHub binary packaging path until both architectures pass and the
source bundles have been tested. After Flathub accepts the application,
stable releases can open update PRs in its packaging repository.
