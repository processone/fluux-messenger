# Release Process

This document describes how to prepare and publish a new release of Fluux Messenger.

For cross-platform regression qualification, follow `docs/PLATFORM_REGRESSIONS.md`
and run `npm run platform:qualify -- <evidence.json> <full-commit-sha>` against the
release candidate. Report missing platform evidence explicitly; green build jobs
alone do not establish application or physical-device behavior.

For the separate Windows MSIX distribution, see the [Microsoft Store release
brief](store/MICROSOFT_STORE.md) for listing, certification and Stable update
checks. GitHub installers retain their own update path.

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

After the existing signing/notarization action, each macOS job downloads its exact
uploaded `.app.tar.gz` and runs `scripts/verify-macos-release.mjs`. This verifies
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
all build jobs to succeed. Uploaded downloads can already exist before this check;
this gate protects updater metadata, not release-page visibility.

The bundler notarizes the app but only signs the `.dmg` around it. Each macOS job
then downloads its uploaded disk image, notarizes it with `notarytool` using the
same `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID` secrets, staples the ticket,
checks it with `stapler validate` and Gatekeeper (`spctl`), and re-uploads it in place.
A rejected submission fails the job before the image is replaced.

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

### 7. Create and Push the Tag

For the first release carrying the communication profile, complete the
[local signed macOS test](#local-signed-macos-test-before-tagging) on its candidate
commit first. The tag workflow publishes automatically; it does
not wait for a later manual test.

Push the release branch first so the tag has somewhere to live, then the tag:

```bash
git push origin release/0.9.0
git tag -a v0.9.0 -m "Release v0.9.0"
git push origin v0.9.0
```

The tag push triggers the GitHub Actions release workflow.

### 8. Verify the Release

Wait for GitHub Actions to finish (~15-25 min), then verify:

- [ ] The workflow run for the tag is green (check https://github.com/processone/fluux-messenger/actions)
- [ ] A GitHub Release was created at `https://github.com/processone/fluux-messenger/releases/tag/vX.Y.Z`
- [ ] All platform binaries (macOS `.dmg`, Windows `.msi`/`.exe`, Linux `.AppImage`/`.deb`) are attached
- [ ] `latest.json` is attached (for stable releases only, beta/RC tags skip this)
- [ ] Release notes render correctly on the GitHub Release page
- [ ] `latest.json` version matches the tag (download it and inspect)
- [ ] Install one of the binaries and confirm it launches and connects

If the workflow failed, see the [Troubleshooting](#troubleshooting) section before retrying. Do not delete the tag without a good reason. Retag with a suffix (e.g. `v0.9.0-redo`) if you need a replacement build, or fix forward with the next patch version.

### 9. Merge the Release Branch Back to `main`

Once the release is verified, the release branch's commits (version bumps, changelog updates, regenerated screenshots, hero images) need to land on `main` so the next cycle starts from the new version.

```bash
git checkout main
git pull origin main
git merge --no-ff release/0.9.0 -m "chore: merge release/0.9.0 into main"
git push origin main
```

Then delete the release branch:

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

1. **GitHub Actions** builds the app for macOS, Windows, and Linux
2. Each build reads `RELEASE_NOTES.md` and uses it as the GitHub Release body
3. Binaries are signed with the Tauri signing key
4. `generate-update-manifest.js` creates `latest.json` with:
   - Version number
   - Release notes (from GitHub release body)
   - Download URLs and signatures for each platform
5. `latest.json` is uploaded to the GitHub Release

Release builds use the base Tauri config, whose `build.features` enables
`production-tls` (AWS-LC with hybrid post-quantum key exchange support). Do not pass
`tauri.dev.conf.json` when producing release binaries: that override selects ring
for faster local builds. A direct Cargo build for distribution must explicitly
include `--features production-tls`; `--release` alone only selects optimization.

## Auto-Updater Flow

For GitHub-distributed installations with the native updater enabled:

1. On launch, the app fetches `latest.json` from GitHub Releases
2. Compares the manifest version with the installed version
3. If newer, shows an update modal with the release notes
4. User can download and install the update
5. Tauri verifies the signature before installing

## Script Options

```bash
# Basic usage
npm run release:prepare 0.9.0

# Also create the git tag
npm run release:prepare 0.9.0 --tag
```

## Troubleshooting

### "Version X.Y.Z not found in changelog.ts"

You need to add the changelog entry before running the script. The script warns but continues if the version isn't in `changelog.ts`.

### Build fails on GitHub Actions

Check that:
- The `TAURI_SIGNING_PRIVATE_KEY` secret is set
- The `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secret is set
- All platform-specific secrets (Apple signing, etc.) are configured

### Auto-updater doesn't see the new version

- Verify `latest.json` was uploaded to the GitHub Release
- Check that the release is published (not a draft)
- The manifest URL in `tauri.conf.json` must match the release location

## Beta / Pre-release

Beta releases follow the same step-by-step flow above, with a few differences. They are published to GitHub but **do not trigger Tauri autoupdate** for existing users: tested rollouts, not forced upgrades.

### How it works

1. Tags containing `-alpha.`, `-beta.`, or `-rc.` (e.g. `v0.14.0-beta.1`) are detected as prereleases
2. The GitHub Release is marked as **prerelease**, so it doesn't appear under `/releases/latest/`
3. The `latest.json` updater manifest is **not generated**, so the Tauri autoupdater never sees it
4. All platform binaries are still built, signed, and uploaded normally

Testers download the beta from the GitHub Releases page directly.

### Differences from the stable flow

- **Version string**: use a pre-release suffix, e.g. `0.14.0-beta.1`, `0.14.0-rc.2`. The release-prepare script accepts this as-is: `npm run release:prepare 0.14.0-beta.1`.
- **Changelog entry**: the script reads the base-version entry (e.g. `0.14.0` for `0.14.0-beta.1`). Set its date by hand for the prerelease being prepared, then set the actual stable release date when promoting to stable.
- **Branch**: the release branch is typically named after the *target stable* version (`release/0.14.0`), and hosts every beta/rc leading up to it.
- **Skip Step 9** (merge back to `main`) for intermediate betas. Only merge when you cut the stable release.

### Local build verification (optional)

For a production-identity test before pushing the tag, follow
[Local signed macOS test before tagging](#local-signed-macos-test-before-tagging).
The Dev build/install helpers do not qualify a production release.

For a separate Dev-only smoke test, configure the
[Dev profile and explicit Developer ID inputs](DEVELOPER.md#bundled-dev-communication-notifications)
first, then run:

```bash
npm run tauri:build
# or for a specific architecture:
./apps/fluux/scripts/tauri-build.sh --arm
```

Launch the built Dev app and verify basic functionality (connect, send a message,
etc.). These helpers now stop if the required Dev profile or signing inputs are
missing; they do not fall back to ad-hoc or self-signed builds.

### Promoting a beta to stable

Once the beta is stable enough for general release, follow steps 1-10 of the main flow with the final version number:

1. On the same `release/0.14.0` branch, finalize the changelog entry for the stable version (`0.14.0`) and set its actual release date by hand.
2. Run `npm run release:prepare 0.14.0`.
3. Commit, tag (`v0.14.0`), push the tag.
4. Verify the release (step 8), merge back to `main` (step 9), delete the release branch.
5. Announce (step 10).

This creates a normal release with `latest.json`, and all users will be prompted to update.

## Version Numbering

We follow [Semantic Versioning](https://semver.org/):

- **MAJOR** (X.0.0): Breaking changes
- **MINOR** (0.X.0): New features, backwards compatible
- **PATCH** (0.0.X): Bug fixes, backwards compatible

Pre-release versions: `0.9.0-beta.1`, `0.9.0-rc.1`

## Related Documentation

- [Auto-Update System](../private/docs/AUTO_UPDATE.md) - Details on the update infrastructure
- [Keep a Changelog](https://keepachangelog.com/) - Changelog format we follow
