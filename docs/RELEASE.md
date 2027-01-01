# Release Process

This document describes how to prepare and publish a new release of Fluux Messenger.

For cross-platform regression qualification, follow `docs/PLATFORM_REGRESSIONS.md`
and run `npm run platform:qualify -- <evidence.json> <full-commit-sha>` against the
release candidate. Report missing platform evidence explicitly; green build jobs
alone do not establish application or physical-device behavior.

For the separate Windows MSIX distribution, see the [Microsoft Store release
brief](store/MICROSOFT_STORE.md) for listing, certification and Stable update
checks. GitHub installers retain their own update path.

## Windows production signing

Production releases with base version `0.21.0` or later require Authenticode
for both Windows installers (MSI and NSIS), including prereleases of those
versions. Production releases below `0.21.0`, including Stable `0.19.1` and
`0.20.x`, use the unsigned build without the signing overlay, Azure CLI,
credentials or Authenticode verifier. Other repositories do not get this
exception.

The signed build sets `WINDOWS_CODE_SIGNING_REQUIRED=true`. A missing or invalid
creator output selects the signed build, and a repository variable cannot turn
that gate off. Missing signing credentials, an unavailable signing service,
unsigned artifacts, invalid signatures or missing timestamps must fail the
signed job before upload.

The Windows job builds the commit resolved from the protected release tag. It
stages from the exact reviewed workflow revision, which also supplies the signing
overlay and verifier for the signed path. The Windows stager reads Git HEAD in
the tagged build checkout and refuses to stage if it differs from the creator's
verified commit. On a manual dispatch this lets the reviewed workflow repair
staging or signing without moving the tag or replacing its `sign-windows.ps1`
hook. Keep `signCommand` structured and `%1` as a bare array element: Tauri
substitutes only that exact token and passes a path with spaces as one argument.

The verifier checks both outer installers before extracting them with the
runner's 7-Zip, without running either installer. It checks the signed app in
each payload, not the loose executable that Tauri restores after bundling. It
also requires a valid, timestamped NSIS uninstaller: the compiler can continue
after that signing command fails. A failed check blocks staging.

Windows will show an unsigned-publisher warning for installers built without
Authenticode. For new unsigned builds, the publisher puts one warning last in
both the GitHub release notes and updater notes. It keeps an existing final
warning and moves a changelog warning that precedes the generated links. A
signed build omits this warning from both outputs, including on signed fallback.
The already published Beta 1 and Beta 2 notes retain their original format and
remain checked against their publication receipts.

The final writer requires a recognized signing result from the completed
Windows build before uploading or publishing a draft. It rejects an unsigned
result wherever Authenticode is required. Full-version Tauri updater signatures
remain mandatory on both installers regardless of Authenticode. Apple
notarization and separate release approval also remain required. The separate
unsigned Windows Test Build workflow is not a production release or evidence of
trusted signing.

## macOS communication profile and update check

macOS releases alone pass `src-tauri/tauri.release-macos.conf.json`, retaining
production TLS and the updater while enabling `macos-communication`. Bundled
macOS Dev helpers enable the same capability with a separate Dev profile and
explicit Developer ID signer; they do not use this production overlay or profile.
The public Developer ID profile lives at
`apps/fluux/src-tauri/macos/net.processone.fluux.provisionprofile`; it is embedded
in every released macOS app, not a private signing key. It authorizes
`8L55BDM864.net.processone.fluux`, team `8L55BDM864`, and Communication Notifications.
Its expiry is **31 October 2044, 10:03:31 Europe/Paris**. Generation and release
verification require at least five years remaining: renew before that threshold,
not just before expiry. Apple checks Developer ID profiles at launch; an expired
or mismatched profile can stop the updated app and its updater from running.

For renewal, the account owner generates/downloads a Developer ID profile for the
same explicit App ID, retaining Communication Notifications and the existing
release certificate. Replace only the public profile file, then run the macOS
native profile tests and real configuration probe. Check its new expiry and
certificate membership before release. Do not replace it with an iOS, development,
Dev-identity or communication-prototype profile; do not create a new certificate
or alter keychain sharing as part of renewal.

After the build-only signing/notarization action, each macOS job binds the full
release version into its local `.app.tar.gz` signature and runs
`scripts/verify-macos-release.mjs` before staging any upload. This verifies
strict signatures, communication/application/team entitlements covered by the
embedded profile, signing-certificate membership, the unchanged 0.18.1 designated
requirement, stapled notarization and `INSendMessageIntent`. The widget and Share
extensions and `libFluuxWidgets.dylib` must be present, built for the archive's
architecture, signed by the team's Developer ID with a timestamp and the hardened
runtime, and both extensions must be sandboxed in the host's App Group. It also requires the
main executable to survive ten seconds where the runner can execute the archive's
architecture; otherwise it explicitly reports runtime proof missing. The verifier
uses disposable extraction/home folders and never installs the app. Its `--launch`
option is enabled only in the disposable release runner. Local archive-only
verification omits that option: a scratch HOME does not isolate personal keychains. A failure
fails the macOS job; `rename-assets` cannot update `latest.json` because it needs
all build jobs to succeed. The final writer uploads assets only after every
producer passes; failures can leave only the creator's empty private draft.

The bundler notarizes the app but only signs the `.dmg` around it. Each macOS job
then notarizes its local disk image with `notarytool` using the same `APPLE_ID`,
`APPLE_PASSWORD` and `APPLE_TEAM_ID` secrets, staples the ticket, and checks it
with `stapler validate` and Gatekeeper (`spctl`). A rejected submission fails the
job before staging. The disk image is uploaded only after finalization; there is
no replace-after-upload cycle.

The feature is marked **Unreleased** until the next release is cut. Perform the
local signed test before tagging the first release that carries the communication
profile. No beta is required. Actual signed/stapled archive qualification for both
architectures remains separate from profile reading and unsigned configuration
checks. Keep `Refs #1386` until the local result is recorded. See
[macOS communication notifications](MACOS_COMMUNICATION_PROTOTYPE.md).

## Local signed macOS test before tagging

Run this test on the candidate commit before step 7 for the first release carrying
the communication profile. Once its tag is pushed, the existing workflow creates
the public release and publishes stable updater metadata automatically after its
checks pass. Do not tag until the local test succeeds; the workflow does not wait
for that test.

This is a local release-owner signing step. It requires the existing **Developer ID
Application: ProcessOne (8L55BDM864)** identity and matching private key to be
available on this Mac, plus the committed public production profile. The signing
certificate must be listed in that profile. macOS may ask you to approve use of
that key. If the identity/key is unavailable, stop: do not
substitute Fluux Dev, ad-hoc signing or a new certificate.

From the project root, build the SDK, then invoke the direct Tauri entrypoint:

```sh
npm ci
npm run build:sdk
env -u APPLE_CERTIFICATE -u APPLE_CERTIFICATE_PASSWORD \
  APPLE_TEAM_ID=8L55BDM864 \
  APPLE_SIGNING_IDENTITY='Developer ID Application: ProcessOne (8L55BDM864)' \
  npm run tauri --workspace=@xmpp/fluux -- build \
    --target aarch64-apple-darwin \
    --config src-tauri/tauri.release-macos.conf.json \
    --config '{"bundle":{"createUpdaterArtifacts":false}}' \
    --bundles app
```

This is the Apple silicon target for this Mac. On an Intel Mac, use
`x86_64-apple-darwin` instead and substitute that target in the output path below.
Do **not** use `tauri:build`, `tauri:install` or the Dev override: the local build
wrapper always adds the Dev identity. The direct entrypoint above preserves
`net.processone.fluux`, production TLS, communication support and the embedded
profile. The inline override disables **updater artifact generation only**, so
this local test does not need the separate Tauri updater-signing private key.
The app's updater plugin and Updates settings remain enabled. Removing the CI
certificate-payload variables avoids the extension's CI keychain-import path;
the build still signs with your existing Developer ID key.

The signed app is written to:

```text
apps/fluux/src-tauri/target/aarch64-apple-darwin/release/bundle/macos/Fluux Messenger.app
```

Quit the installed Fluux first, then open this app from its build folder. Do not
copy it over your everyday app or run the install helper. It uses the **normal
Fluux identity, data folder and shared keychain item**, not an isolated Dev store.
Test a direct and a room notification, avatars, click/read routing, notification
permissions, Focus, and whether a new keychain prompt appears; confirm Updates is
still available. Record the exact tested commit and macOS version. Do not publish
until you are satisfied with the local result.

A local signed `.app` is not proof of a notarized/stapled updater archive or both
architectures. Those remain the release jobs' checks and the explicit signed
release proof gap. After a successful local test, proceed with the existing tag
workflow using the same tested source. Do not claim `Closes #1386` until the local
result is recorded.

## Overview

The release process uses a single authoritative source for changelog data, which is then used to generate all other release artifacts.

```
changelog.ts (authoritative)
       │
       ▼
npm run release:prepare X.Y.Z
       │
       ├──► CHANGELOG.md (full history)
       ├──► RELEASE_NOTES.md (current version only)
       └──► Version updates in all package files
```

## Files Involved

| File                                   | Role                                         |
|----------------------------------------|----------------------------------------------|
| `apps/fluux/src/data/changelog.ts`     | **Authoritative source** - Edit this first   |
| `CHANGELOG.md`                         | Generated - Full changelog for GitHub        |
| `RELEASE_NOTES.md`                     | Generated - Current version for auto-updater |
| `package.json`                         | Version number (root)                        |
| `apps/fluux/package.json`              | Version number (app)                         |
| `packages/fluux-sdk/package.json`      | Version number (SDK)                         |
| `apps/fluux/src-tauri/tauri.conf.json` | Version + bundleVersion (semver)              |
| `apps/fluux/src-tauri/Cargo.lock`      | Regenerated by `cargo check`                 |
| `apps/fluux/src-tauri/gen/schemas/`    | Regenerated by `cargo check`                 |
| `apps/fluux/src-tauri/gen/apple/`      | Local iOS project, not committed: marketing version of the app and its extensions |

## Step-by-Step Release

Every GitHub release (stable or beta, minor or patch) follows these steps in order. Do not create or push a GitHub release tag solely to submit a Store update. Unless otherwise noted, work happens on a **release branch** (`release/X.Y.Z`), not directly on `main`. This keeps `main` clean during the stabilization window and lets us cherry-pick late fixes without disrupting other work.

### 0. Set Up the Release Branch

1. Ensure `main` is up to date locally:
   ```bash
   git checkout main
   git pull origin main
   ```
2. Create a release branch named after the target version:
   ```bash
   git checkout -b release/0.9.0
   ```
   If the branch already exists (e.g. a beta was cut previously and you're now preparing the stable), check it out instead and rebase or merge `main` into it.
3. Cherry-pick any additional fixes that should land in this release but aren't yet on `main`:
   ```bash
   git fetch origin pull/<PR_NUMBER>/head:pr-<PR_NUMBER>
   git cherry-pick <commit-sha>
   git branch -D pr-<PR_NUMBER>
   ```
   When cherry-picking a user-visible fix, remember to add it to the changelog entry in step 1.

### 1. Draft the Changelog Entry

Before anything else, prepare a draft entry for `apps/fluux/src/data/changelog.ts` based on the changes since the last release.

1. Identify commits since the previous release tag:
   ```bash
   git log --oneline vX.Y.Z..HEAD
   ```
   (where `vX.Y.Z` is the most recent release tag, `git describe --tags --abbrev=0` finds it).
2. Group them into `added` / `changed` / `fixed` / `removed` sections, rewriting terse commit subjects into user-facing language. Skip noise (merge commits, internal refactors with no user impact, CI-only changes).
3. Insert the draft entry at the top of the `changelog` array in `apps/fluux/src/data/changelog.ts`:

   ```typescript
   export const changelog: ChangelogEntry[] = [
     {
       version: '0.9.0',
       date: 'Unreleased',
       sections: [
         {
           type: 'added',
           items: [
             'New feature description',
             'Another new feature',
           ],
         },
         {
           type: 'fixed',
           items: [
             'Bug fix description',
           ],
         },
       ],
     },
     // ... previous versions
   ]
   ```

   Available section types: `added`, `changed`, `fixed`, `removed`.

   Keep `date: 'Unreleased'` while the notes are a draft. Before running release preparation, set the real date (`YYYY-MM-DD`) by hand for the release being prepared. The script stops if the selected entry is still marked `Unreleased`; it does not assign its date.

4. **Stop and hand off to the developer.** The developer must review and modify the draft before the release script runs: they decide what's worth highlighting, what wording resonates with users, and what to omit. Do not proceed to step 2 until the developer has confirmed the entry is ready.

### 2. Refresh Release Assets

If the release includes UI or layout changes, regenerate the visual assets before running the release script. **Do these in order**: the blog hero may incorporate fresh screenshots, so screenshots must be up-to-date first.

1. **Agree on the release highlights** with the developer. Pick the 1-3 changes to emphasize. They'll drive both the screenshot set and the hero image. The hero should tell the release's headline story, not summarize every changelog entry.

2. **Extend the screenshot script if new highlights call for new captures.** Edit `e2e/screenshots.ts` to add captures that showcase the headline features. For example, adding Arabic and Hebrew translations with RTL support should add new captures like `chat-ar` and `chat-he` alongside the existing `19-chat-fr` / `20-chat-el`.

3. **Regenerate the auto-generated screenshots** (from demo mode) so they reflect the new layout and include any newly-added captures:
   ```bash
   npm run screenshots
   ```
   The screenshots end up in `screenshots/` and are committed alongside the release. Review the diff to confirm nothing unexpected changed.

4. **Build the blog hero** in `scripts/blog-hero/`. Each release gets its own self-contained 1200×675 HTML layout there, next to the shared `shared.css`, rendered at 2x by Playwright. (Heroes up to 0.16.1 were composited on a canvas inside `e2e/screenshots.ts`; those tests have been removed, so `npm run screenshots` can no longer rewrite a past hero.)
   - Copy the previous release's file, e.g. `cp scripts/blog-hero/blog-hero-0.17.1.html scripts/blog-hero/blog-hero-0.17.2.html`. The "night stage" ground is the house style: dark field with aurora glows, and lockup + headline + version pill + feature chips in a 460px left column. **Published heroes are frozen**: once a version is tagged, its `blog-hero-X.Y.Z.html`/`.png` is a release archive and must never be re-rendered against a newer UI. Only ever render the version being prepared.
   - Rewrite the headline, version pill, date, and chips for the agreed highlights, and repoint the `<img>` tags at the screenshots that carry the story. Verify any number in the headline against the changelog (`awk '/^## \[X.Y.Z\]/{f=1;next} /^## \[/{f=0} f' CHANGELOG.md | grep -c '^- '`).
   - **How many objects go on the stage is a per-release call, not a template.** 0.17.0 and 0.17.1 used a tilted app window plus a second cropped card overlapping it; 0.17.2 dropped the card, because a chip of one screen floating over an unrelated screen left three subjects competing and the underlying message text poking out around the card as fragments. Prefer one window carrying the whole story when a single capture can.
   - Whatever is on the stage is a fixed-pixel crop: the element's `width`/`height` set the visible window, and the inner `img` `width`/`left`/`top` pan the source screenshot behind it. Two traps: crop flush to the UI element's own edges (a few pixels of slack lets the surrounding app leak in as a stray strip), and give the crop element `position: relative`, because without a transform or explicit positioning it is not a containing block, so the `img` escapes `overflow: hidden` entirely.
   - Watch what the source screenshot drags in. Sidebar captures carry a bright green Join button that becomes the highest-saturation thing in the frame, and Emma Wilson's thread ends with an image attachment that renders as a grey screenshot-inside-a-screenshot. Crop them out, or capture a different conversation.
   - Render it:
     ```bash
     node scripts/blog-hero/render.mjs <new version>
     ```
     This writes a 1200×675 PNG into `screenshots/`. The version argument filters by filename, so past heroes are left untouched. Then **look at the PNG** and iterate. It is the one asset with no test to catch a bad crop.

5. **Create the marketing blog post / release announcement image** based on the agreed highlights. This lives outside the repo, follow the marketing workflow. It complements (not replaces) the auto-generated hero from step 4.

6. **Update references to renumbered or renamed screenshots.** If renumbering captures (e.g. inserting `21-chat-ar` pushes the existing `21-chat-light-dark` to `23-chat-light-dark`), grep the repo for the old filenames and update them:
   ```bash
   grep -rn "21-chat-light-dark" README.md screenshots/OVERVIEW.md docs/
   ```
   Also `git rm` any old-numbered PNGs that are no longer generated.

Skip any asset that isn't affected by the changes in this release.

### 3. Pre-flight Checks

Before running the release preparation script, confirm the branch is healthy.
Run these checks in the order of the
[complete local gate](../CONTRIBUTING.md#3-test-your-changes), which builds the
SDK and the OMEMO library before `npm test` and `npm run typecheck`:

- [ ] SDK builds cleanly: `npm run build:sdk`
- [ ] Tests pass: `npm test`
- [ ] Typecheck passes: `npm run typecheck`
- [ ] Changelog entry is finalized in `apps/fluux/src/data/changelog.ts`, with the real release date set by hand
- [ ] Check the [Windows signing policy](#windows-production-signing) for the
  candidate's base version. For production releases below `0.21.0`, expect a
  final warning in the published notes only if the Windows build completes
  without Authenticode. From `0.21.0`, confirm Authenticode readiness for both
  installers.
- [ ] `git log main..HEAD` shows all intended commits (and nothing unintended)
- [ ] No uncommitted or untracked files remain beyond what this release will commit
- [ ] Screenshots and the auto-generated hero are up to date (if applicable)

Fix any failures before proceeding. Running `release:prepare` on a broken branch wastes time, since the version bump and generated files will need to be rolled back.

### 4. Run the Release Preparation Script

```bash
npm run release:prepare 0.9.0
```

This will:
- Update version in all `package.json` files
- Update version and `bundleVersion` (semver) in `tauri.conf.json`
- Regenerate `Cargo.lock` and Tauri permission schemas via `cargo check`
- Set the marketing version of the iOS app and its extensions in the local `gen/apple` project, when it exists
- Generate `CHANGELOG.md` from `changelog.ts`, linking each version to its GitHub comparison with the previous release
- Generate `RELEASE_NOTES.md` for the auto-updater, with a link to the same comparison

Comparison links need the release tags locally (`git fetch --tags`). The script leaves out a link when a tag is missing, and the link for the new version works once its tag is pushed.

### 5. Review the Changes

```bash
git diff
```

Verify that:
- All version numbers are correct
- `CHANGELOG.md` looks correct
- `RELEASE_NOTES.md` contains only the new version's notes

### 6. Commit the Release

```bash
git add -A
git commit -m "chore: release v0.9.0"
```

### 7. Merge the Release Branch, Then Push the Protected Tag

Open and merge the release branch through the normal review and check process.
Use the exact reviewed release commit on protected `main` for the tag. A release
branch that is only pushed, not merged, is not an eligible workflow source for
an automatic tag release.

For the first release carrying the communication profile, complete the
[local signed macOS test](#local-signed-macos-test-before-tagging) on the tagged
candidate before pushing the tag. The tag workflow publishes automatically; it
does not wait for a later manual test.

For `v0.19.1-beta.2`, meet the [Beta 2 pre-trigger requirements](#beta-2-candidate-and-field-checks)
and obtain separate release approval before pushing the tag or dispatching
**Release**. A tag push starts the release workflow immediately.

For the separately approved Stable bridge only, verify that
`DESKTOP_UPDATE_CHANNELS_ENABLED` is `true` before creating or pushing the tag.
Run the `gh variable` commands printed by release preparation to set
`DESKTOP_UPDATE_BRIDGE_VERSION` to the full Stable version without `v` and, when
leaving the Beta-first rollout, delete `DESKTOP_UPDATE_BETA_FIRST_TAG`. See
[the bridge activation procedure](#activation-is-a-separate-release-operation).

Set `RELEASE_COMMIT` to the exact reviewed release commit on `main`:

```bash
git fetch origin main
git tag -a v0.9.0 "${RELEASE_COMMIT:?Set the reviewed release commit}" -m "Release v0.9.0"
git push origin refs/tags/v0.9.0
```

The tag push triggers GitHub Actions. If you need to run the reviewed workflow
for an existing eligible protected tag, dispatch **Release** from protected
`main` and enter the tag explicitly. With GitHub CLI, replace `vX.Y.Z` with the
existing eligible protected tag, including for a maintenance release:

```bash
gh workflow run release.yml --repo processone/fluux-messenger --ref main -f tag=vX.Y.Z
```

`main` supplies the reviewed workflow; the selected tag supplies the build
commit. Normal dispatch uses `resume_metadata: false`; metadata-only continuation
is not a new release. Beta 1 is already published. Do not use a normal dispatch
or the historical retained archive recovery; follow
[the metadata-only continuation](#published-beta-1-metadata-only-continuation).
Stable `v0.19.1` is already published. Do not dispatch it again or reuse its
[historical retained-only recovery](#one-time-publisher-only-recovery-of-stable-0191).

### 8. Verify the Release

Wait for GitHub Actions to finish (~15-25 min), then verify:

- [ ] The workflow run for the tag is green (check https://github.com/processone/fluux-messenger/actions)
- [ ] A GitHub Release was created at `https://github.com/processone/fluux-messenger/releases/tag/vX.Y.Z`
- [ ] All platform binaries (macOS `.dmg`, Windows `.msi`/`.exe`, Linux `.deb` and other packages) are attached
- [ ] Verify Tauri updater signatures for both Windows installers against the
  full release version. For new unsigned production releases below `0.21.0`,
  verify one final warning in both the release and updater notes. From `0.21.0`,
  verify Authenticode signatures and timestamps for both installers and their
  payloads.
- [ ] For `v0.19.1-beta.1` in the production repository only, no APK or APK checksum entry is present. For every other new release, the one signed `Fluux-Messenger_<full-version>_Android_arm64.apk` is attached and its downloaded bytes match its single `SHA512SUMS` entry.
- [ ] For `v0.19.1-beta.2`, complete the [production APK readback](#beta-2-apk-qualification-and-readback) on the published prerelease.
- [ ] `latest.json` is attached for Stable only; Alpha, Beta and RC tags skip it
- [ ] Release notes render correctly on the GitHub Release page
- [ ] `latest.json` version matches the tag (download it and inspect)
- [ ] Install one of the binaries and confirm it launches and connects

If the workflow failed, see the [Troubleshooting](#troubleshooting) section before retrying. Do not delete the tag without a good reason. Fix forward with the next patch version; nonstandard tag suffixes are rejected.

### 9. Clean Up the Release Branch

Once the release is verified and its branch is already merged into `main`, delete
the release branch:

```bash
git branch -d release/0.9.0
git push origin --delete release/0.9.0
```

### 10. Announce the Release

- Publish the marketing blog post with the hero image from step 2 (sub-step 5)
- Post the announcement to the `@fluux` XMPP MUC, relevant Mastodon/social accounts, and any release channels the team uses
- Link to the GitHub Release for the changelog
- If the release has a headline feature (e.g. RTL + new languages), call it out specifically, don't just dump the full changelog

## What Happens After Tagging

1. The receipted draft creator reads `RELEASE_NOTES.md` as the GitHub Release body
2. GitHub Actions builds macOS, Windows, Linux, web and, except for `v0.19.1-beta.1` in the production repository, a non-debug ARM64 Android APK
3. Desktop updater assets and any required APK use separate signing identities while the release remains a draft
4. `rename-release-assets.js` verifies all updater pairs and creates Stable `latest.json` with:
   - Version number
   - The same final release notes as GitHub, with one final Windows warning
     only when the completed build was unsigned
   - Download URLs and signatures for each platform
5. Complete metadata and checksums are uploaded to the draft before publication; enabled Beta metadata advances atomically afterward

Release builds use the base Tauri config, whose `build.features` enables
`production-tls` (AWS-LC with hybrid post-quantum key exchange support). Do not pass
`tauri.dev.conf.json` when producing release binaries: that override selects ring
for faster local builds. A direct Cargo build for distribution must explicitly
include `--features production-tls`; `--release` alone only selects optimization.

## Auto-Updater Flow

For GitHub-distributed installations with the native updater enabled:

1. On launch, native code checks the saved channel (Stable by default)
2. Compares the manifest with the full installed semantic version, not its numeric package version
3. If newer, shows an update modal with the release notes
4. User can download and install the update
5. Tauri verifies the signature before installing

## Script Options

```bash
# Basic usage
npm run release:prepare 0.9.0

# Also create a local git tag at the current commit
npm run release:prepare 0.9.0 --tag
```

Before pushing a local tag created with `--tag`, verify that it points to the
reviewed release commit on `main`.

## Troubleshooting

### "Version X.Y.Z not found in changelog.ts"

You need to add the changelog entry before running the script. The script warns but continues if the version isn't in `changelog.ts`.

### Build fails on GitHub Actions

Check that:
- The `TAURI_SIGNING_PRIVATE_KEY` secret is set
- The `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secret is set
- All platform-specific secrets (Apple signing, etc.) are configured

### Auto-updater doesn't see the new version

- In Settings → Updates, check the selected channel and full installed version.
- Stable uses the fixed native source `https://github.com/processone/fluux-messenger/releases/latest/download/latest.json`; verify that the complete Stable release is published and contains `latest.json`.
- Beta uses the fixed native source `https://raw.githubusercontent.com/processone/fluux-messenger/desktop-update-metadata/beta.json`; check activation, pause state and the eligible version in that feed.
- Both channels require a newer eligible version and verified artifact pairs. Native code selects these sources, not the updater URL in `tauri.conf.json`.

## Desktop update channels

macOS and Windows share one local Stable/Beta preference in `update-channel.json`
in the existing app configuration directory. Stable is the default. A channel-aware
Beta or release-candidate installer seeds Beta only when no preference file exists;
corrupt preferences resolve to Stable. Settings → Updates shows the full installed
version, asks before selecting Beta, and immediately checks after saving a choice.
Beta also receives newer Stable releases without changing the saved preference.
Switching back is forward-only: an older Stable never replaces a newer preview.
Linux, web and mobile do not expose this control.

Rust selects fixed HTTPS endpoints and owns the candidate. A channel switch
invalidates old checks and offers across Settings, startup, modal and sidebar.
Installation checks the same channel again, requires the same version, signature
and artifact URL, and retains Tauri package verification and the existing key. Updater signatures bind
the full semantic version in their authenticated trusted comment; release jobs
re-sign updater artifacts with `--app-version` after numeric packaging. The native
updater requires this binding, preventing an older signed package from being
paired with a newer version in metadata.
Switching is locked during installation and until restart. A failed or empty check
clears the previous offer rather than leaving an installable stale handle.

### Version identity and installer ordering

Only `vX.Y.Z`, `vX.Y.Z-beta.N`, `vX.Y.Z-rc.N` and `vX.Y.Z-alpha.N`
are valid release tags, with no leading zeroes, build suffix or extra components.
`desktop-release.json` carries the full desktop semantic version for Updates,
About and native comparisons. Release preparation writes it alongside the numeric
marketing version. The desktop release jobs run
`node scripts/desktop-release-identity.mjs "$RELEASE_TAG"` before packaging.

macOS keeps numeric `X.Y.Z` marketing and bundle versions. Both Windows installer
types use `X.Y.(64*Z + slot)` for channel-aware releases: Beta slots 1–31,
release-candidate slots 32–62, final slot 63. The pre-bridge pilot already uses
this mapping: `0.19.1-beta.1` uses `0.19.65`, `0.19.1-beta.2` uses `0.19.66`,
and the Stable bridge uses `0.19.127`. Overflow is rejected. The metadata
ledger rejects assigning an already used package number to another eligible
version. Alpha stays manual and retains legacy base-version packaging; it is not
an updater candidate. App identifiers, Windows upgrade code and data paths do not
change. Never remove the Windows mapping when pausing Beta.

### Draft-first publication

The release workflow serializes publishers. It validates the tag before creating
a draft, then builds and verifies all existing platform outputs while the release
remains a draft. The final job uploads assets under their final names for slim
drafts and renames only legacy assets. It verifies the updater signatures
against the configured public key for both Mac archives and both Windows
installers, creates tag-specific metadata and checksums, and only then publishes.
It includes `windows-x86_64-msi`, `windows-x86_64-nsis` and the legacy
`windows-x86_64` alias. Existing Mac and Windows platform verification still gates
this job. For exactly `v0.19.1-beta.1` in the production repository, the Android jobs must be skipped and no
Android artifact enters its inventory, checksums or ledger receipts. Every other
new release still requires a verified signed APK, which never enters desktop
updater metadata. A failed required platform cannot publish the draft.

Stable keeps `releases/latest/download/latest.json`. Only a newer complete Stable
can become GitHub's latest release. Beta and RC never become latest; Alpha is a
manual prerelease only. An ordinary rerun does not rebuild, overwrite or mutate a
published release: it re-verifies the immutable artifacts without writing metadata.
Only explicit continuation can finish the metadata plan recorded at publication.
A changed published asset or same-version feed is refused; fix forward instead.

### Activation is a separate release operation

Merging this implementation does not activate Beta. Do not initialize the metadata
branch, change release variables, publish tags or use signing material without
separate release approval. The normal activation path below requires native
qualification. A limited opt-in evaluation may explicitly defer missing evidence
under the policy described below; it does not bypass the signing policy above
or release approval.

1. With approval, initialize `desktop-update-metadata` in the same project with
   `state.json` containing `{"paused":false,"beta":null,"packages":{}}` and
   `beta.json` containing `{"version":"0.0.0","platforms":{}}`.
   The empty sentinel is not an installable release.
2. Select the next normal Stable as the bridge. Set
   `DESKTOP_UPDATE_BRIDGE_VERSION` to its full version without `v` and
   `DESKTOP_UPDATE_CHANNELS_ENABLED` to `true` for that separately approved
   release. Publish the verified Stable bridge through the existing Stable URL.
   Do not backfill historical previews. Older installations first receive this
   bridge; a legacy manual Beta may need a clearly labeled current installer.
3. Publish the first qualified Beta only after the bridge is recorded. Beta
   metadata advances to the greatest verified Stable/Beta/RC version. An older
   parallel maintenance release cannot replace a newer preview.

The publisher writes the ledger, bridge, Beta watermark and
public `beta.json` in one non-forced metadata-branch commit. A competing writer
fails rather than overwriting a newer head. Installers always come from
version-specific GitHub Release URLs; clients never query the release-list API.

An authorized pause is one atomic commit on the metadata branch setting
`state.json.paused` to `true`, `state.json.beta` to `null` and `beta.json` to the
empty sentinel above, preserving the watermark, package ledger and bridge.
This changes no installed version or saved channel. A cached feed may outlive the
pause; fix forward for already installed candidates, never force a downgrade.
Resumption must retain the watermark and publish a newer verified eligible release.

### Limited opt-in Beta evaluation

A separately approved, small opt-in Beta evaluation may defer the complete native
update/preference matrix, exhaustive timing/interruption cases, the independent
hosted failure/recovery rehearsal, and additional platform sweeps beyond normal
CI. Record each accepted evidence gap and its residual risk; deferred evidence is
not a passing qualification. Testers may encounter failed updates, lost local
state or publisher recovery problems. Use backed-up or disposable test profiles;
ordinary Beta use cannot prove continuous draft privacy or exactly-once writes.
Known failures and unsafe write retries are not accepted evidence gaps.

Keep independent code review, the changed-code local gate, renderer journeys and
normal branch/full-batch CI. Before the first Beta offer, verify feed isolation
(Beta must not become the latest Stable release or enter the legacy Stable feed)
and a reachable repair path for testers. Also verify each shipping package's
identity, ordering, updater signature, launch and applicable operating-system
signing/trust requirements. Shared checks and signing still need their own approval.

Beta `0.19.1-beta.1` and `0.19.1-beta.2` must precede Stable `0.19.1` to exercise
forward updates. The publisher has a default-off exception restricted to those
exact tags in the production repository. For each separately approved release,
set `DESKTOP_UPDATE_BETA_FIRST_TAG` to its exact `v`-prefixed tag and enable
`DESKTOP_UPDATE_CHANNELS_ENABLED`. Leave `DESKTOP_UPDATE_BRIDGE_VERSION` unset.
Do not set the next tag until the first release and its metadata are verified.

The first tag requires the empty initialized metadata and Stable `0.19.0` as
GitHub latest. The second requires the first Beta offer, its watermark and its
sole Windows package ledger entry. The protected beta.1 publication and ref
receipts must match the current metadata commit and both file digests.
The pilot refuses paused or unexpected state, a wrong repository or tag
selection, and any recorded bridge. Other releases ignore the pilot selection.
Both releases use the normal verified draft publisher,
never become GitHub latest, and never write a Stable manifest or bridge record.

If publication succeeded but the metadata ref did not advance, reconcile the
release and receipts before using explicit metadata continuation. It uses the
reviewed scope and the original parent and file digests, not the current
configuration; never
rewind the metadata branch or retry an uncertain write. Clear
`DESKTOP_UPDATE_BETA_FIRST_TAG` before the separately approved Stable bridge and
use the normal bridge procedure above. Once the bridge is recorded, pilot
activation is refused even if the variable is later set again. A further Beta
before the bridge needs separate review and is not covered by this exception.

Fix problems by publishing corrected or known-good code as a higher signed Beta,
not by overwriting assets or lowering the feed. A feed pause does not undo an
installed update and cached offers may persist. If the updater cannot run, supply
a verified newer installer for manual repair; that is not an in-app update pass.
Before widening Beta or proposing Stable, observe the actual beta.1-to-beta.2
installation/relaunch on Apple Silicon, Windows MSI and Windows NSIS, preserving
account/data and the saved Beta choice. A failed repair path stops that rollout.
Fix and retest Beta-discovered issues before proposing Stable, including the
Beta-to-newer-Stable transition that must retain the saved Beta choice.

#### Beta 2 candidate and field checks

Use the reviewed, checked commit on protected `main` for `v0.19.1-beta.2`.
The candidate keeps macOS marketing and bundle versions at `0.19.1` and
reports `0.19.1-beta.2` in Updates and About. Both Windows installer families
advance from `0.19.65` to `0.19.66`; the later Stable bridge uses `0.19.127`.
Keep the existing application identifiers, installer upgrade identity and data
paths.

1. **Before requesting release approval:** Record a first-launch, account sign-in
   or reconnect, and local data smoke result from each verified Beta 1 installer:
   Apple Silicon, Windows x64 MSI and Windows x64 NSIS. Attribute reported
   installer success to its tester; it does not fill unreported account or data
   checks. Complete the applicable release suite, the
   [local signed macOS launch check](#local-signed-macos-test-before-tagging),
   the [disposable Android smoke test](#beta-2-apk-qualification-and-readback)
   on the selected candidate, and verify production signing readiness for macOS,
   Android and the Tauri updater. Obtain separate approval for the exact tag and
   Beta feed advance before either trigger.
2. **Before the workflow publishes the draft:** Verify all four Tauri signatures
   against the full Beta 2 version and existing public key. Follow the
   [Windows signing policy](#windows-production-signing) for both MSI and NSIS.
   For the unsigned Beta 2 build, the historical pilot publisher adds the
   unsigned-publisher warning to the release and Beta update notes. Verify
   notarized Mac packages, the production-signed ARM64 APK, and the complete
   draft and checksums.
3. **After publication:** Verify receipt-matched assets and checksums, including
   the [production APK readback](#beta-2-apk-qualification-and-readback).
   Compare GitHub latest and the Stable manifest to the Stable 0.19.0 baseline,
   and verify the live Beta feed before beginning the in-app journeys.

| Profile | Action and result |
| --- | --- |
| Apple Silicon, Windows x64 MSI, Windows x64 NSIS | Run each separately from its verified Beta 1 installer in an isolated profile. On a clean profile confirm Beta is seeded and survives restart. With Beta selected, use Settings → Updates to accept the exact Beta 2 offer, install and restart. Confirm Beta 2 in Updates and About, saved Beta, account reconnect and retained local settings and data. A manual Beta 2 install does not count. |
| Channel-aware Stable controls | Confirm a preconfigured Stable choice is preserved. On a separate Beta 1 profile, first observe an actionable Beta 2 offer. Switch that same profile to Stable without installing. Verify the offer and install action disappear and Beta 1 stays installed. |
| Legacy Stable 0.19.0 | Run the updater on the actual Stable 0.19.0 client. Verify it offers no Beta and leaves 0.19.0 installed. Test the positive Stable upgrade separately, only after the bridge is authorized. |

For each journey record installer family, OS version, exact starting and ending
versions, artifact digest, and the before and after preference and data checks.
Keep accounts and chat content out of the evidence. Report untested profiles
separately rather than counting them as passes.

On an unexpected offer, signature, install, startup or data failure, stop
invitations and hold Stable. With separate approval, pause only Beta as described
above, then verify the shipped feed URL and a fresh app check. If publication
succeeded without the feed write, reconcile the tag, release bytes and signed
receipts before any further action. For users with a broken updater, rehearse a
higher signed in-place install over the affected build, using the same installer
family and proving data retention before sharing a direct link and checksum.
Never advise uninstalling or downgrading, and never replace a published asset or
tag. A separately approved manual rescue does not extend the two-tag Beta
activation pilot or count toward the in-app update proof.

### Qualification before activation

The complete qualification below is the normal release path. A limited evaluation
must name its accepted missing-evidence exceptions explicitly; it cannot silently
omit these checks or relabel historical failures as passes.

Run `node --test scripts/update-channel-contract.test.mjs` for tag classification,
Windows ordering, artifact/signature completeness, bridge/monotonic advancement,
reruns and publisher protocol integration. The publisher integration uses an
isolated API stand-in and disposable Ed25519 keys; it is not GitHub or OS signing
qualification. Run `npm run test:updates` for the renderer-only Chromium/WebKit journey
(native IPC and preference persistence are stand-ins there). Run the local selector, platform contracts, workspace type/build
checks and the branch light check; the approved batch still runs the full checks.

After independent code/scenario review, qualify exact disposable candidates on
Apple Silicon and Intel Macs plus Windows x64 MSI and NSIS: existing Stable →
bridge → two Betas → final, returning to Stable before the final is available.
Check replacement, relaunch, local preference and fixture-account continuity,
late checks, withdrawn handles, malformed feeds and rejected signatures. Record
binary provenance and application evidence under
[Platform regression coverage](PLATFORM_REGRESSIONS.md). Disposable keys and
ad-hoc/unsigned packages cannot establish production signing, Gatekeeper or
Authenticode qualification. Shared/manual workflows require their own approval;
no workflow is dispatched by release-plan acceptance.

A separate required native journey keeps the saved channel on Beta while installing
an eligible newer Stable. On Apple Silicon macOS and Windows MSI and NSIS,
confirm the Stable offer explicitly, install and relaunch. Verify the installed
Stable full version, the still-saved Beta choice and unchanged fixture account/data.
This does not replace the switch-back journey above or authorize any native run.

Fresh Beta seeding is a separate required native control: install a channel-aware
Beta in a clean disposable profile and verify Beta after restart. Repeat with a
saved Stable choice, which must remain Stable, and a corrupt choice, which must
resolve to Stable. Run these controls on both Mac architectures and Windows
MSI/NSIS; an existing-Stable upgrade journey does not cover initial seeding.

Hosted draft lifecycle is also required, after exact-effect review and consent
for an isolated destination. Exercise the actual upload jobs with disposable
artifacts and keys, fail one platform, verify every intermediate upload remains
private and final publication is blocked, then rerun the same draft. Check
ID-based recovery, interrupted names, rejected writes and complete final metadata.
The publisher binds API calls and artifact URLs to the workflow repository.
A disposable workflow must run in its approved isolated repository; mismatched
asset or upload destinations are rejected before writes. The production client
still uses its fixed production feeds.
Only the verified final publisher may publish. Local API stand-ins and YAML checks
do not qualify real hosting or upload-action behavior. No production release or
signing material is part of this disposable check.

The existing manual `platform-native.yml` workflow, with
`desktop_update_candidates=true`, builds and exercises bridge/two-Beta/RC/final
packages on Intel macOS (`macos-15-intel`), Apple Silicon macOS (`macos-15`)
and Windows (`windows-latest`) hosted runners by default, using a disposable updater
key and ad-hoc macOS or unsigned Windows packages. Set `desktop_update_platform`
to `macos-15` to run only the Apple Silicon journey; this does not prove the
other platforms. It accepts a JSON array with
a Stable bridge, two Betas, optional RCs and a final release. Disposable journeys
require `expected_commit`, the full reviewed source commit. Before checkout or
setup, every job refuses a different selected workflow commit; checkout pins that
commit and the proof controller checks it again before claiming resources.
Build every candidate for one journey in the same invocation: all share one throwaway updater key.
The builder refuses an existing output directory rather than mix keys across runs.
Mac fixtures share an explicit identifier-only ad-hoc signing requirement, so
upgrades retain access to their disposable keychain without authorizing every
new binary. This permissive fixture identity is not production signing or
Gatekeeper qualification and does not change release-signing requirements.
The disposable build overlay disables hardened runtime so the owned Mac renderer
can receive its debugger-driven endpoint probe; production configuration and
release hardening remain unchanged.

The workflow also rebuilds the pinned existing Stable source with that same
throwaway key before preparing the bridge. The legacy fixture installs its own
locked dependencies and keeps its original numeric package version. Its Cargo
compilation directory is isolated from the new candidates and discarded after
package and provenance collection, before the bridge build starts. Its provenance
labels it as recompiled legacy source, not the publicly signed production binary;
no historical release is published. An optional `CANDIDATE_BASELINE_COMMIT` selects
this exact-source control when invoking the builder directly.

The builder synchronizes Cargo's numeric package version for each new candidate
and restores the source configuration after building. Packages, the disposable public key and
source/version/hash provenance remain available for seven days.
The workflow then runs `scripts/run-desktop-update-proof.mjs` against the real
installed app for channel selection, native authority, replacement/account
continuity and fresh Beta preference seeding. Windows repeats the journeys with
MSI and NSIS packages. Each native format runs three consecutive rounds without
retries. Candidate-build success alone is never a journey pass.
The macOS driver receives its disposable configuration through the private XCTest
run description rather than opening a separate configuration file. The run
description and driver output remain private and are not uploaded as proof.
The Apple Silicon journey leaves updater unit and publication protocol checks to
the ordinary CI gate. Its proof job does not save a Rust cache, so a cold or
incompatible cache still requires compilation.
The workflow publishes no release or feed and uses no production signing inputs.
Obtain separate consent before dispatching it. Each selected job has a
90-minute cancellation trigger, not an all-in elapsed-time bound. The always-run
proof and candidate uploads and job finalization can continue after cancellation.
Any future reviewed runner limit must account for setup, builds, native journeys,
restoration, artifact uploads and job finalization across all selected jobs. Do not
use the sum of job timeouts as a guaranteed combined runner-use cap, or dispatch
until the reviewed execution and finalization allowance fits the approved limit.
Provider job elapsed time and reported billable usage are separate observations;
a zero billable-duration response does not establish that the run was free.

For first-failure diagnosis only, the same dispatch workflow accepts exactly one
`desktop_update_diagnostic`: `arm64-bootstrap` or `windows-pre-services`.
Do not combine it with `desktop_update_candidates`. Both the workflow source and
checkout must match `expected_commit` on a temporary diagnostic branch. All other
jobs are skipped; no candidate rebuild, full journey or Intel diagnostic starts.
The arm64 check builds only the tiny owned XCTest driver and compares its
bootstrap with an unresolved application-identifier proxy. File-open failures
retain only bounded error codes, fixed domain and metadata/ownership flags, and
agreement with the stage path the host actually created. The test still opens
the historical configuration-derived path; the extra injection never redirects an
open. This diagnostic replays the earlier file-based hand-off, not the current
macOS journey's environment-based configuration. Agreement compares path values,
not file identity, permissions or effective entitlements. A non-reproduction with the new throwing open describes the
instrumented run, not the cause of the earlier failure.

Access evidence requires exactly one complete record from the expected failed
bootstrap XCTest case, with a matching failure token and operation. Every token
bound to that case must agree, regardless of order; the legacy first-token
classification does not authorize an access observation. Missing, clipped,
contradictory or duplicate markers (even malformed duplicates) retain no access
fact and never change the existing failure classification.

The controller keeps the supervisor's overflow flag and phase progress facts.
It suppresses access events on overflow, timeout, missing/zero/signalled exit,
explicit before-case runner signals, unreadable or invalid stages,
authenticated-connection contradictions, or progress beyond the claimed failed
operation. Suppression keeps the existing runner signal and legacy classification. A stage-open failure requires no recorded progress;
a configuration-read failure requires only the preceding test-entry stage.
Suppression does not erase the retained case/token/stage facts or make the
phase successful. The selected
journal boundary requires every access field; unknown numeric codes are explicit
`unknown` values, never zero or an inferred success. Raw paths, account identifiers,
error descriptions and configuration contents stay private.

A process sweep trusts a `ps` listing only when it shows the listing's own
`/bin/ps` process, under the process number it started with. The diagnostic's own
Node process cannot vouch for the listing: macOS `ps` shows a program's first
argument, and the workflow starts Node by name. Owned processes are still only
those whose listed path lies inside the private derived-data folder.
Process-clearance failures retain fixed reason codes. Pending or failed phase
clearance is latched before journal writes can reject, independently of whether
the phase reaches its summary. A later zero process count cannot permit staging
deletion after unverified clearance. Direct-child exit and owned-process-sweep
requirements remain unchanged; the launcher's receipt separately accounts for
outer cleanup. Missing details remain unknown, never successful access or cleanup.

The shared Swift file-access implementation also has a separately invoked,
non-root Apple Silicon regression fixture. It uses disposable missing, denied,
successful and mismatched paths, without AppKit, XCTest, an app launch, saved
signing material or a Keychain command. Its controller compiles once, runs ten
fresh file-fixture rounds without retries, and checks safe journal projections.
Those projections use protocol scaffolding; they do not prove that XCTest ran.
Unavailable Swift/native prerequisites or a denied open that cannot be reproduced
leave the check incomplete. This local fixture is not a hosted diagnostic,
product qualification or authorization to execute it.

The Windows check
hashes the pinned retained archive, verifies its twelve packages, observes inspect
through actual child exit, and adds/removes only its own disposable CurrentUser
Root authority. It does not claim, install, reset or uninstall anything, map hosts,
start services, access credentials or use production signing material.

These diagnostics require independent source review and separate consent per
check. Read the selected attempt's exact-head provider job start before native
setup; checkout and tool setup do not reset its clock. Active work stops by job
minute 10, with five seconds inside that cutoff reserved for child termination.
Generator preparation and archive retrieval use that same cutoff, including a
watchdog for setup that never settles.
Only explicit process reads, authority reads and untrust may use the restoration
window ending at minute 13. A new Mac phase or Windows trust operation must fit
its remaining active time, and trust must also leave room for verified removal.
Inspection must complete cleanly before trust. A process sweep cannot extend
later active work. The monitor uses the supervisor's effective cutoff, not an
unclipped nominal timeout.

The launcher watchdog starts final shutdown at minute 13:25, targeting exit by
minute 13:30. This reserves one upload minute and thirty seconds for in-job
finalization before the 15-minute cancellation trigger. Missing or
failed setup stays incomplete even if scratch cleanup succeeds. An unverified
runner sweep holds private staging at both cleanup layers, without uploading it.
An unreported direct-child exit also stops later Mac phases and holds staging,
even when the derived-directory sweep is clear. A clean Windows inspection with
trust never attempted retains its finding but reports partial execution.
The 15-minute trigger is still not an all-in spending cap: account separately for
provider provisioning and post-cancellation finalization in each approved figure.
An extra provider reserve is an estimate, not a demonstrated guaranteed ceiling.
The diagnostic lane has no cancellation-immune jobs;
its one-minute selected-facts upload is skipped after cancellation. A cancellation
may therefore leave no retained diagnostic evidence, which remains incomplete,
not a reason to retry without approval. Only allowlisted facts and a receipt are
retained for seven days; raw native output, private configuration, keys and
xcresult are excluded. Neither a clean diagnostic nor VM disposal establishes
installer qualification, historical root cause or the earlier runs' resource
restoration. A Windows result may establish removal of its own disposable
certificate only when the exact-thumbprint check confirms absence.

Publish diagnostic source only with an atomic expected-absent lease on the exact
temporary ref. A successful read does not reserve the name. Require a successful
porcelain new-ref creation receipt before claiming ownership; an up-to-date ref
grants none. Delete only a ref this process recorded as newly created, with an
expected-head lease. Refuse an occupied or unknown ref and reconcile unknown
writes without replaying them. Neither diagnostic nor ref operation starts
without its separately reviewed effect and consent.

The hosted-only lifecycle claims previously absent application profiles and
Windows credential namespaces. Mac launches use a private persistent default
keychain and search list, including LaunchServices relaunches. The lifecycle
restores both settings before deleting its keychain. It temporarily trusts a
new local HTTPS authority (Mac system trust or Windows current-user trust) and
maps the two fixed feed hosts to loopback; product endpoints remain unchanged.
Owned installers, credentials, trust entries, host mappings and temporary files
must be removed or restored before a run can finish successfully. Windows refuses
pre-existing related MSI or NSIS registrations before claiming resources. Cleanup
accepts only candidate MSI product codes whose registered executable component
resolves to the fixture, or NSIS registrations with the exact fixture installation
and uninstaller paths; an ownership mismatch stops cleanup without uninstalling.

The real renderer receives an adversarial endpoint through its native command
bridge: Windows uses loopback WebView2 debugging; Mac uses a debugger attached
only to the fixture process. Native recordings encode window-only native captures
without audio. Mac captures select the verified fixture window ID; Windows
renders the verified fixture HWND with PrintWindow. Captures keep their observed
timestamps, including native capture latency, rather than claiming a fixed capture rate. Capture overlaps the
controlled download advance: the fixture withholds bytes at one quarter, then at
three quarters (one half for an interrupted transfer), until the recording ends.
The recorder matches both holds to the same live package request. Only HTTPS
advancement runs concurrently; native progress observations and captures are
serialized through the single-command driver. Held phase starts are paced for
the unchanged renderer throttle, and the recorder accepts an actual rendered
increase instead of requiring a percentage calculated from server bytes.
A later frame must follow that observation. The recorder revalidates the live
hold and rendered progress before encoding; unverified frames stay private.
Only then may final delivery, rejection or Windows installer replacement begin.
Relaunch and installed-version observations follow that boundary; the recorder
does not require an app window while the installer replaces it. Raw frames,
incomplete movies and posters stay in private staging. Only completed,
dimension-checked and media-validated movies and posters enter the artifact folder. Screenshots use the
same window-only sources; no desktop-wide recording input is retained.
Unavailable debugging, recording or UI capabilities fail qualification rather
than becoming skipped passes. Windows also checks both channel directions and
rejects a foreign-process foreground window, even when that popup names the
fixture as its owner.

Selected screenshots, recordings, redacted event journals and result summaries
are retained for seven days with the candidate artifacts. Private configurations,
passwords, CA keys, raw driver/debugger logs and test result bundles are excluded
from uploads. Windows resource failures retain their action, available native
exception chain and numeric error codes in the result; missing or invalid
diagnostics are explicit. A candidate MSI claim rejection also retains its exact
signed 32-bit product-state result and canonical product GUID. An invalid or
absent product identity is recorded as null, never arbitrary package text; the
numeric state remains available to distinguish a query failure from a registration.
Only script-owned error messages
are public; arbitrary native exception text remains in private logs. The
controller uses one safe failure projection for its result, reason and journal.
Fixed reason codes distinguish driver exit, driver timeout and account readiness
even after successful cleanup removes the private log. Early driver exits retain
available process status and signals and an allowlisted startup diagnostic, or
`unclassified` when the private log does not establish one. Native diagnostic journal entries retain only
selected booleans and nonnegative whole numbers. Returned labels, values and native
error text stay out of those entries.
An account deadline requests one read-only state snapshot; Mac accessibility
counts are read only for that diagnostic request after checking fixture ownership.
A failed snapshot stays a cause of the original deadline, not a successful check.
The controller atomically writes a non-passing checkpoint before restoration and staging
deletion, then publishes completion only after deletion succeeds. Before each restoration
action, the controller attempts to persist its zero-based index as `cleanupAction`: stop the
installed app, close the driver, close services, restore profiles, restore credentials/trust,
remove the owned installation, then restore host mappings. The field is the last successfully
persisted restoration attempt marker, not proof of the active action or its restoration.
Restoration continues after a failed checkpoint write, which can leave the preceding
marker on disk; the failed write makes cleanup fail. Before each instrumented cleanup command
starts, the controller also atomically records its fixed, non-private label and UTC start time as `cleanupCommand` and
`cleanupCommandStartedAt`; the journal retains the same markers. These are attempted-start
markers, not proof that the command actually started or completed. The markers themselves
do not impose a deadline. Mac trust removal and certificate deletion each have a 20-second
command deadline; on timeout the controller attempts to terminate the owned process group
with noninteractive privilege and records failure even if subsequent restoration continues.
Certificate lookup has its own 20-second timeout. These bounds do not limit all restoration
operations or guarantee that a privileged child has stopped. The loop removes these fields
and the index after all restoration attempts. Interrupted or failed
writes leave the previous checkpoint intact. An unresolved setup rollback
remains failed even without a returned resource handle and preserves private
staging; a pending or failed restoration never qualifies as complete proof.
These disposable fixtures do not qualify production Gatekeeper,
notarization, Authenticode or the separate hosted draft-publication lifecycle.

## Version Numbering

We follow [Semantic Versioning](https://semver.org/):

- **MAJOR** (X.0.0): Breaking changes
- **MINOR** (0.X.0): New features, backwards compatible
- **PATCH** (0.0.X): Bug fixes, backwards compatible

Pre-release versions: `0.9.0-beta.1`, `0.9.0-rc.1`

## Release write ownership and recovery

The release workflow uses the project-owned `release-production.mjs` client and
`release-write-transport.mjs` writer for release creation, asset uploads and
renames, publication, and update-metadata writes. Build-only Tauri invocations
receive no release ID or tag input. Platform jobs have read-only repository
contents permission; only the creator and final publisher can write contents.
There is no Softprops upload, `gh --clobber`, or asset-replacement path.
Write-enabled jobs check out and verify `github.workflow_sha` before executing
the writer. They check out the release source separately as data in
`release-source`; no token-bearing step executes its scripts. The source archive
and regular-file release notes come from that selected checkout.

Before publication, the writer requires every declared producer artifact, its
exact asset ID and digest, not only the updater pairs. New drafts upload under
final names and check delivered bytes against the files verified by the same
publisher process. Existing drafts keep their per-asset receipt checks and
legacy renames. Checksums and the updater manifest derive from the same verified
byte view; only updater pairs remain in memory for signature verification.
The final gate checks the complete canonical inventory and every delivered digest.
Linux prerelease tarball and Flatpak names retain their previous download URLs.

Each producer stages finalized files and a SHA-256 manifest identifying the
repository, checked-out source, workflow, run, attempt and producer partition.
The GitHub Actions artifacts contain only those files and manifests, with
seven-day retention. The final job validates every partition against successful
producer-job evidence before sequential release uploads. A failed producer
blocks all asset uploads and publication; it may leave the creator's empty draft.
On a publisher-only rerun, GitHub can assign new job IDs and the current attempt
number to successful producers without executing them again. The publisher uses
their job and upload-step times to identify each original execution and checks
that execution in its own attempt. A genuinely rerun producer must succeed in
its new execution; missing evidence never falls back to an older archive.
A newer archive that contradicts a carried-over job also stops the publisher.
The publisher downloads only the exact archive IDs from the same run, rebinds
the evidence, and checks each raw ZIP against the bound digest before extracting
and verifying its manifest and staged bytes. Missing, ambiguous, changed or
expired inputs stop it.
Artifact manifests are provenance checks within the reviewed workflow, not an
independent attestation of the build or signing environment.

### Slim ledger for new drafts

The new creator signs the draft's journal mode. New drafts journal only creation,
publication and any non-forced feed advance: six signed entries with no feed
change, nine with a feed change. The publisher does not journal asset uploads,
rename assets, or journal preparation of unreferenced feed trees and commits.
The signed publication intent seals the final asset names, IDs, sizes and digests.

The publisher starts only with an empty, receipt-owned draft in the same
workflow run. Before sending, the job verifies the bound archives and manifests,
checks the signed Android APK against the unsigned build, checks tagged draft
notes, and requires room in the ledger for the publication transition. It then
checks delivered updater signatures before publication. A later attempt is
eligible only if GitHub records that every preceding publisher job or send step
was skipped. Once an upload might have started, do not rerun or try to adopt a partial draft, even if its listing is
empty or its bytes seem to match. Record the protected tag and source, release
ID, original workflow run and attempt, last provider response and current ledger
head. Compare the authenticated draft inventory, IDs and downloaded bytes with
the original bound Actions artifact IDs, ZIP digests and manifests. Keep the
draft and its evidence for a separately reviewed recovery; if ownership cannot
be established, fix forward with a separately approved release. Do not delete the
draft or its assets, change the tag, or publish based on a matching listing alone.

### Published slim readback

The publisher checks the receipt-owned live release before looking for producer
archives. The published path downloads the complete release inventory, compares
canonical names, IDs, lengths and SHA-256 digests with the signed publication
seal, and verifies all updater signatures without producer ZIPs or uploads. A
partial download cannot verify that seal.

An explicit metadata-only continuation still requires the recorded parent and
exact state and feed bytes. It verifies the prepared Git commit, tree and contents
against that plan before claiming a ref update. A full journal leaves the plan
pending without preparing a tree or commit.

### Legacy release lineages

Drafts already in the journal keep their full receipt-backed writer. Before
uploading, it checks that staged files agree with verified upload receipts. It
reuses receipt-owned IDs only after byte readback. A published retry verifies
its bytes without writing. A reservation or claim without a receipt stops the
writer even if its effect is visible; do not retry, delete or rebuild around it.
Do not start a later release while a separately pinned recovery still needs its
exact ledger head. Pinned old writers do not understand new slim journal entries.

A rerun still executes the workflow and writer from the original run's SHA.
Merging a publisher fix does not change an existing run. Recovery of a run
created before the fix needs its own reviewed and separately approved path.

### One-time publisher-only recovery of Stable 0.19.1

The one-time recovery completed and published Stable `v0.19.1`. Do not dispatch
its pinned writer or rerun Release `50100589781` or `50144699462`. The recovery
used attempt 1's ten producer ZIPs and unsigned Android ZIP to finish draft
`486673056` without a new draft, build, signature, deletion, or replacement asset.

The approved dispatch used protected `main` and the exact reviewed workflow
commit as `recovery_writer`, with `tag: v0.19.1`, no `metadata_writer`, and both
`resume_metadata` and `replace_deleted_beta_draft` false. It enabled channels,
recorded the `0.19.1` bridge and left the Beta-first selector unset. A nonempty `recovery_writer`
skips the creator and producers. The Stable publisher refuses reruns, changed
settings, a different protected tag, or a writer that is not the protected main tip.

The recovery checks the hosted attempt, pinned archive IDs and ZIP digests,
original staged file digests, Android input and certificate, and four updater
signature pairs against the tagged key. It starts only at signed receipt 256
(`cb9d38331ea4e550ea06ef298e445b26c9e6f03e`) with no open operation. It checks the
original creator and three original uploads separately from the five recovery
uploads, verifies all eight existing asset bodies, and sends only missing files
through the journal-backed writer.

Only after a validated conditional append can the Stable fence retry a read.
Both REST and GraphQL must reach its exact acknowledged commit, including after
the late metadata and draft checks before a send. Only the exact predecessor
allows a retry: at most three read-only retries (0.5, 1.5 and 3 seconds), within
15 elapsed seconds including read I/O. Archive expiry, a changed baseline, an
unexpected head or an uncertain write stops recovery. Never retry a mutation.
If anything was written before a later failure, reconcile the journal and draft
before proposing another operation. If GitHub
publication succeeded but Beta metadata did not advance, reconcile the
publication receipt and metadata state; never rerun the draft writer. After a
successful run, verify the public release, Stable and Beta feeds, bridge, and
final Windows warning.

### One-time publisher-only recovery of Beta 1

GitHub's publisher rerun for `v0.19.1-beta.1` reported the copied successful jobs
as attempt 2, although the nine retained ZIPs belong to attempt 1 of run
`49551049691`. The next publisher-only run, `49575439842`, completed the 20-file
producer inventory and three renames before the ledger read stopped it. The log
does not show which comparison failed. Do not rerun either writer or start an
ordinary build. The original signed inputs, draft `483272609` and completed
receipts are not interchangeable with newly built or uploaded files.

This procedure applied only before Beta 1 was published. For the published
release, use [the metadata-only continuation](#published-beta-1-metadata-only-continuation).

The retained-archive recovery required separate approval for **one** Release
workflow dispatch from protected `main`, naming the exact current writer SHA
in `recovery_writer`, `tag: v0.19.1-beta.1`, `resume_metadata: false`, and
`replace_deleted_beta_draft: false`. A nonempty `recovery_writer` disables the
creator, producers and ordinary publisher even when the input is invalid. The
recovery job accepts only attempt 1 of a fresh dispatch and starts only from
signed receipt 76 at `3ad5e351e484302cb3e8f5984dbb4dfce7fc8022`. It cannot resume
from a later or incomplete journal state.

Before approval, recheck the annotated tag and peeled source, nine archive IDs,
expiry and digests, all 20 draft assets and three rename receipts, the protected
ledger head, Beta metadata and Stable latest/feed. The publisher checks the ZIP
bytes before extraction, revalidates the staged files and all four Tauri updater
signatures using the tagged key, then byte-compares every receipted asset with
the archived file. It cannot upload a producer asset or repeat a completed
rename. The ordinary final publisher verifies the full inventory again, performs
only the remaining renames, reads back `SHA512SUMS` and publishes the owned
draft as a non-latest prerelease with Beta-only metadata.

The continuation requires both API views to show the expected ledger head. It
allows up to three read-only retries (after 0.5, 1.5 and 3 seconds) only when a
view reports that head's known immediate predecessor. Identity, branch
protection, or any other head mismatch stops the job; neither a stale view nor
an unverified append can authorize another write. The writer never retries a
mutation. If an archive expires or the tag, receipts, draft, metadata or feed
changes, stop and reconcile. After a successful run, verify Beta publication and
metadata and compare the Stable feed byte for byte with its baseline.

### Android release APK

The Android package checks do not apply to `v0.19.1-beta.1` in the production
repository. Protected release tags and reviewed workflow source remain mandatory
for every new release, including that Beta. Before creating a draft and before
uploading assets, the writer checks the reviewed repository-local tag ruleset
(`tagRulesetId` in `scripts/android-release-policy.json`), exact live tag and
protected workflow ancestry.

New releases require one `Fluux-Messenger_<full-version>_Android_arm64.apk`,
including the suffix on Alpha, Beta and RC tags. The publisher independently
verifies the APK certificate, alignment, package and payload against the exact
unsigned build before sending any assets. After upload, it reads back both that
APK and `SHA512SUMS` against the same publisher's verified bytes. A published slim
release uses the signed inventory seal for readback; legacy releases use asset
receipt IDs and digests. The sums
must contain exactly one line for the APK, with its SHA-512 hash, two spaces and
the canonical filename. No unsigned APK, APK signature sidecar or signing
artifact belongs in the release downloads. There is no Android updater feed or
backfill of previously published releases.

#### Beta 2 APK qualification and readback

For `v0.19.1-beta.2`, first [build and verify a release candidate with a disposable key](ANDROID_DEVELOPMENT.md#build-and-verify-a-release-candidate).
Use a private tag in an isolated checkout of the candidate commit. Install and
launch the signed release APK on clean ARM64 Android, and record the commit,
APK digest, device type and installed package version. Repeat on the selected
candidate if the release inputs change. This proves local packaging and
installation, not production signing, an upgrade, or physical sideload if an
emulator was used. Never upload the disposable-signed APK.

For the separately approved production release, record these checks against
one receipt-owned release and its verified assets before marking Android readback complete:

1. Resolve the protected `refs/tags/v0.19.1-beta.2` to the approved candidate
   commit. Confirm that the journal-owned release is a published prerelease
   (`draft: false`, `prerelease: true`) with that `tag_name` and that the
   publisher's producer binding names the same tag and commit.
2. Download `Fluux-Messenger_0.19.1-beta.2_Android_arm64.apk` and `SHA512SUMS`
   by their verified asset IDs. Require exactly one APK, with that name.
   For a slim release, verify the seal with the [complete published readback](#published-slim-readback),
   not these two downloads alone. For a legacy release, match each download's
   SHA-256 to its upload receipt. Inspect the
   downloaded APK with `aapt2 dump badging`: require package
   `net.processone.fluux`, `versionName` `0.19.1-beta.2`, `versionCode`
   `1900134`, `arm64-v8a` only, and no `application-debuggable`.
3. Run `apksigner verify --verbose --print-certs -Werr` on that APK. Require
   one signer whose certificate SHA-256 equals `certificateSha256` in
   `scripts/android-release-policy.json` at the reviewed workflow commit.
   A missing pin or the disposable fingerprint cannot satisfy this check.
4. Compute SHA-512 from the downloaded APK bytes. Require exactly one entry
   for its filename in the downloaded `SHA512SUMS`, with that digest followed
   by two spaces and the exact filename. Record the release and asset IDs,
   peeled commit, APK metadata, signer fingerprint and computed digest.

If the production run has not been approved, the release is still a draft, or
any required receipt or asset is missing, record production readback as pending.
Stop on any mismatch; do not publish or replace assets to make the readback pass.

The tag push uses the protected release tag. Manual dispatch uses the reviewed
workflow on protected `main` and an explicit, independently protected tag. The
writer verifies the live peeled tag before using it; every platform's artifact
must belong to that same source commit. The workflow run and the selected tag
can refer to different commits on manual dispatch. The tag must satisfy
desktop packaging limits and, when an APK is required, the
[Android version limits](ANDROID_DEVELOPMENT.md).

GitHub signing is the default (`ANDROID_RELEASE_SIGNING_MODE` unset or `github`).
The build job has no signing credentials or release-write access. The signer
uses the separately protected `android-release` environment and a short-lived
unsigned artifact identified by run, build attempt, artifact ID and digests.
Only the signing step receives `ANDROID_RELEASE_KEYSTORE_BASE64`,
`ANDROID_RELEASE_KEYSTORE_PASSWORD` and `ANDROID_RELEASE_KEY_PASSWORD`; configure
`ANDROID_RELEASE_KEY_ALIAS` as a variable. The signer does not build the app or
write assets to GitHub Releases. It decodes the keystore into a restricted runner
file and removes it when the signing step exits.

Before enabling the workflow for a new release, enroll the repository-local
tag ruleset ID in `scripts/android-release-policy.json` through review. The
workflow requires an active ruleset covering `refs/tags/v*` or the exact tag,
without exclusions and with creation, update and deletion rules. Independently
confirm its effective bypass actors; the read-only workflow token does not
establish who can bypass the rules. Where the APK is required, also enroll the
public certificate SHA-256 through review, confirm the established signing
identity, and verify the signing environment's allowed deployment refs and
reviewers. Keep an
encrypted, recoverable backup under project custody outside GitHub, and verify
that it can be restored. Do not generate a replacement identity to work around an
unavailable key: Android will reject updates signed with a different certificate.
Leave the enrollment empty until the protected setup is separately authorized.

For custodian-only signing, set `ANDROID_RELEASE_SIGNING_MODE` to `offline`
before starting the release. Provision an approved private HTTPS handoff store
and review its base URL into `offlineHandoffBaseUrl`. Give the
`android-offline-release` environment only the scoped read credential
`ANDROID_OFFLINE_HANDOFF_READ_TOKEN`, not the signing key. The handoff URL does
not follow redirects and is limited to the reviewed origin. For each run:

1. Download `android-unsigned-<run-id>-<build-attempt>` by its recorded artifact
   ID and confirm the build attempt and APK SHA-256. Do not rebuild it locally.
2. Sign that exact `unsigned.apk` with the established key using the
   [offline signing procedure](ANDROID_DEVELOPMENT.md). Stage only the signed
   APK in the private handoff at
   `<repository-id>/<run-id>/<artifact-id>/<unsigned-sha256>/signed.apk`.
3. If the signer reports that it is waiting, rerun the **Sign Android ARM64
   release** job in the same workflow run after the signed APK is ready. This
   reuses the successful unsigned build rather than holding a runner open.
   Remove the private handoff copy under the store's retention procedure.

If a known-safe step failed before uploads, reuse the same draft ID, tag and
source. Rerun the failed job with eligible retained artifacts. A slim draft must
meet the [no-earlier-upload checks](#slim-ledger-for-new-drafts). For a legacy
draft, a receipted APK is read back and reused without another upload. If newly staged
bytes differ from the APK the draft already owns, stop; use the retained verified
inputs instead of assuming rebuilt packages are reproducible. A fresh dispatch
cannot borrow a prior run's APK outside the approved
[one-time Stable 0.19.1 retained recovery](#one-time-publisher-only-recovery-of-stable-0191).
That path verifies the retained signed APK against the original unsigned input
without signing again. If a send has no verified completion, follow the journal hold below. Do not delete the draft, replace an asset or move a tag to
force a retry. `resume_metadata: true` cannot recover a draft or an APK upload.

### Pre-existing protected GitHub record

The reviewed workflow source pins enrollment in `scripts/release-ledger-enrollment.json`.
It must name the repository (`repository`, `repositoryId`), `branch` (`desktop-release-ledger`),
`actorNodeId`, `capacity`, `nonce`, `rootOid` and `checkpointHeadOid`. It contains no token.
`null` means no writer is enrolled and release writes stop. A variable cannot override the
reviewed root or checkpoint. The writer neither creates nor resets the ledger branch.

Under separately authorized setup, configure an active repository branch ruleset for
exactly `refs/heads/desktop-release-ledger`, without exclusions or bypass actors.
Require deletion prevention, non-fast-forward prevention and linear history in that one
ruleset. The writer checks those active rules on the exact branch through REST. It does
not require GitHub to restrict ordinary fast-forward appends to the release token. Other
repository writers may append invalid records and halt publication; they do not get a
receipt for their changes. The effective rules endpoint does not expose bypass actors.
Setup review must inspect the full ruleset, including the bypass list, and separately
qualify the actual workflow token. A missing bypass list does not prove there is no bypass.

Verify the reviewed, parentless schema-2 root and its canonical manifest, then pin it
and the reviewed checkpoint. For a genuinely fresh ledger, the checkpoint is the root.
Do not infer enrollment from the live head or reset existing history. The writer stops if
it cannot read the rules or history, establish the enrolled repository and viewer, or verify
the root and checkpoint. Runtime GraphQL still reads signatures and performs conditional
appends; it no longer reads or hashes classic branch protection. A ledger entry must have
the enrolled viewer as author and a valid GitHub signature. Its committer must match the
viewer or GitHub’s exact `web-flow` node ID; a display name is not an identity.
For the enrolled production ledger, if an entry fails that GraphQL check, the
writer reads the exact commit by REST. It requires the enrolled mapped identities,
verifies the detached signature with `gpgv` and the checked-in GitHub `web-flow`
public key, and binds the signed message, parent and tree to that commit ID.
The full signer fingerprint is pinned; REST’s `verified` flag alone is insufficient.
Missing tooling or changed identity, signature or object data holds the write.

The writer validates the protected append-only history and conditionally appends
using the expected head. Each journaled transition or legacy write reserves capacity for three records:
a reservation, a claim, and its completion receipt. Only verified claim readback
issues an in-process, exact-request, single-use transmission grant. The sender
and journal share the same credential binding. A successful response must supply
an identity-checked result and provider request ID before completion is recorded.

An unknown reservation, claim, transmission or completion stops that invocation.
A visible incomplete reservation or claim holds later operations, including in
new processes. A slim upload has no claim; the workflow holds subsequent upload
attempts unless the earlier send step was proven skipped. The hold names the
canonical asset, draft, run, attempt and any available HTTP status and request
ID. Do not replay an unknown write, delete a claim, recreate the root, or infer ownership from matching names, bytes, object IDs, listings or a 404.
Recovery requires reconciliation and separately reviewed authority, not a retry.
The first `v0.19.1-beta.1` reservation is a reviewed historical exception: the
failed run committed it before acquiring a send claim. Its exact row must remain
in the verified history and cannot be claimed. The approved draft attempt kept
the same request digest. Before reserving it, the writer checked the exact
ledger head, failed run, other Release runs and paginated release list. The new
reservation still required its own verified claim and completion receipt. In
ordinary operation, a later approved dispatch reuses a receipted draft by ID;
a missing receipt-owned draft stops the writer.

The deleted first Beta draft `482345344` was a one-time exception, already used.
The maintainer confirmed deleting the verified empty, unpublished draft. The
reviewed `replace_deleted_beta_draft` dispatch checked the original receipt,
protected tag, ledger and Stable baselines, and authenticated draft absence
before creating the receipted replacement `483272609`. A missing read does not
authorize replacement on its own. The original full build has already run; do
not use replacement again or create a release manually. Beta 1 is now
published; follow [the metadata-only continuation](#published-beta-1-metadata-only-continuation).
The replacement appended a separately keyed reservation, claim and verified
receipt without modifying the old records. It reused the private draft payload
with `make_latest: false`; the creator did not write the source tag or update
refs. Merging workflow code does not dispatch the workflow or create a draft.

A fresh reader uses the replacement only when its completion receipt is verified.
A lost acknowledgement after a committed receipt is reconciled by reading that
receipt, not resending. If a replacement send has no receipt, stop and inspect
its claim, exact provider identity and run history; do not adopt a matching
release, replay the send, or try a second replacement. A missing receipted
replacement also remains held.

On legacy releases, acknowledged assets and Git objects can be reused only
through verified completion receipts and readback. On new slim releases, the
publication receipt binds the entire inventory, not individual upload effects.
Asset-name conflicts stop without deletion. Published releases cannot receive
replacement assets.

Publication records a metadata disposition in its journal intent. Ordinary
published reruns perform no writes, even if activation or bridge variables have
changed. A metadata interruption after acknowledged publication remains pending.
Only an explicit `workflow_dispatch` from protected `main` with
`resume_metadata: true` may continue the recorded parent, bridge and state/feed
digests. The creator and publisher reject this mode for absent or draft
releases before writing; producers skip a published
release, and the uploader refuses metadata-only mode. A receipt-owned
publication that recorded only desktop and web assets keeps its original inventory
and metadata recovery path; it does not gain an APK. A missing APK from an
Android publication is not a desktop-only release. Continuation cannot adopt a
new activation plan, silently rebase a changed parent or replay an unknown write.
The flag is an execution mechanism, not permission to publish or use credentials.

#### Published Beta 1 metadata-only continuation

Obtain separate approval for one Release dispatch at the exact reviewed
workflow commit on protected `main`. Set `tag: v0.19.1-beta.1`,
`resume_metadata: true`, `metadata_writer` to that full commit SHA,
`recovery_writer` to empty, and `replace_deleted_beta_draft: false`. Recheck the
signed tree receipt, publication and unchanged metadata parent before dispatch.
The Beta 1 writer rejects a missing or mismatched SHA before opening the journal.
This path does not use retained producer archives or change the release.

The writer reuses the completed tree receipt without a new create-tree request.
It reads the receipted object and verifies that it
contains exactly the two planned regular blobs and hashes to the recorded tree
ID. The commit must use that tree and the recorded parent; the ref update is
non-forced. After a validated first-Beta metadata ledger append, REST and GraphQL
may briefly return its immediate predecessor. The writer polls read-only at
most four times for both views to report the exact appended head and then
verifies the ledger entry. Unrelated heads, identity changes and unverified
receipts are not retried. No append or metadata write is resent.

#### Journal readback and limits

Inside one command, verified ledger prefixes are reused across producer clients.
Fresh identity, protection and head checks plus conditional appends verify new
rows without rereading the prefix at every operation. A new process still
validates its whole prefix and checkpoint. Populated-history request counts and
actual token/rate-limit qualification remain part of the separately approved
hosted rehearsal; local counts do not establish the provider's allowance.

### GitHub-only limits

This provides at-most-once transmission under intact effectively protected
history and use of the reviewed writer, not exactly-once publication. There is
no independent freshness authority. A fresh process cannot detect every rollback
to an older valid prefix beyond its configured checkpoint. If an initial
reservation never becomes visible, a fresh reader cannot infer the attempt.
GitHub administrators or authorized direct writers can also bypass this
application protocol. Do not describe the record as unconditional cross-run
no-replay protection after history loss, rollback or bypass.

Real workflow-token reads, disposable conditional appends, protection/root setup,
and the actual-writer publishing rehearsal require their own reviewed execution
scope. Local tests are not substitutes for hosted privacy, recovery, signing,
platform, exact-candidate or publication gates.

## Related Documentation

- [Auto-Update System](../private/docs/AUTO_UPDATE.md) - Details on the update infrastructure
- [Keep a Changelog](https://keepachangelog.com/) - Changelog format we follow
