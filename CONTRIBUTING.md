# Contributing to Fluux Messenger

Thank you for your interest in contributing to Fluux Messenger!

## Development Setup

### Prerequisites

- Node.js satisfying `engines.node` in [`package.json`](package.json)
- Rust (for Tauri desktop builds)
- npm

### Getting Started

```bash
# Clone the repository
git clone https://github.com/processone/fluux-messenger.git
cd fluux-messenger

# Install dependencies
npm install

# Build the SDK (required before running the app)
npm run build:sdk

# Start development server (web)
npm run dev

# Start development server (desktop)
npm run tauri:dev
```

## Dependency patches

`npm install` and `npm ci` apply the committed `patches/*.patch` files through
`patch-package --error-on-fail`, followed by an encoding contract check. Install
with dev dependencies and lifecycle scripts enabled before building Fluux. A patch
that cannot be applied must fail the install; resolve it before building, rather
than skipping `postinstall`. Re-run `npm install` after pulling changes to
dependencies or committed patches.

The SDK also installs its own UTF-8 PLAIN mechanism because dependency patches
are not included in published packages. After building the SDK, run
`npm run test:package --workspace=@fluux/sdk` to verify a packed SDK in an isolated
consumer with unpatched dependencies, through both ESM and CommonJS. Keep this
check when retiring the repository patch or the SDK mechanism override.

Every patch must start with an `Upstream: https://...` link to the upstream issue or
pull request intended to make it unnecessary. Keep that link in the patch itself,
before its first `diff --git` line, and restore it after regenerating a patch with
`npx patch-package <package>`. Also state the patch's removal condition in its
header: an upstream merge can precede a published fix. On dependency upgrades,
verify the published package's behavior without the patch, including compatibility
regressions, and remove the patch only when its removal condition is satisfied.

`patches/@xmpp+sasl-plain+0.14.0.patch` encodes PLAIN fields as UTF-8 before the
0.14.0 SASL layers serialize the binary string as base64. It deliberately leaves
`@xmpp/base64` unchanged so binary FAST responses remain intact. Its regression
test drives the installed client through both SASL and SASL2:

```bash
cd packages/fluux-sdk
npx vitest run src/core/saslPlainUtf8.test.ts
```

The [upstream fix](https://github.com/xmppjs/xmpp.js/pull/1122) was merged on
2026-04-13, but `@xmpp/base64@0.14.0` was published before it.
When a newer release appears, verify the candidate dependency combination without
this patch: it must send PLAIN fields as UTF-8 through both SASL and SASL2 **and**
preserve binary base64 encoding and decoding for FAST responses and challenges.
Retire the patch only if both conditions hold; a version increase or upstream
merge alone is insufficient. If PLAIN is fixed but binary behavior changes,
report that incompatibility to the maintainer instead of automatically upgrading.
Once both conditions are verified, remove the patch when upgrading to avoid
encoding PLAIN fields twice.

Keep `scripts/check-xmpp-sasl-encoding.mjs` and its invocation in `postinstall`,
including its binary compatibility guard, as well as the SASL wire-encoding
regression tests after retiring the patch. The installation check enforces both
PLAIN UTF-8 and binary base64 compatibility, including when a textual patch still
applies to an incompatible dependency combination.

SASLprep and additional SCRAM mechanisms are separate changes.

The SDK checks the SCRAM server signature itself (`src/core/scramServerSignature.ts`).
In xmpp.js 0.14 a SCRAM sign-in completes on any success without comparing the
server's signature, and SASL2 acts on the success's inline Bind 2, FAST and Stream
Management results first. The check refuses a success that does not prove the
server knows the password before xmpp.js reads it, and until it accepts that proof
it passes on nothing but the sign-in exchange, so resource binding, Stream
Management and stanza handlers cannot act first. It reads the installed
`sasl-scram-sha-1` mechanism's state, so keep it, and keep its tests passing, when
upgrading xmpp.js or that mechanism and when adding a SCRAM mechanism:

```bash
cd packages/fluux-sdk
npx vitest run src/core/scramServerSignature.test.ts src/core/connectionAuthentication.test.ts
```

The packed-SDK check above also feeds a SCRAM sign-in through the packed client in each consumer.

The internal `packages/fluux-sdk/src/core/modules/xmppClientAdaptations.ts` installer
owns the order of the xmpp.js adaptations. Entry-point wrappers execute in reverse
installation order: FAST guards SCRAM, which guards address repair and Stream
Management. Keep that order when adding or upgrading an adaptation. Connection
supplies the token-storage and session callbacks; the installer does not own
account state. The authentication tests above exercise this composition with
traffic sent before the server proves itself, including unparsable addresses.


## Project Structure

```
fluux-messenger/
├── apps/fluux/          # Desktop/web application
│   ├── src/             # React components and hooks
│   ├── src-tauri/       # Rust backend for Tauri
│   └── scripts/         # App build scripts
├── packages/fluux-sdk/  # Reusable XMPP SDK
└── scripts/             # Release scripts
```

## Contribution Workflow

### 1. Create a Branch

```bash
git checkout -b feature/your-feature-name
# or
git checkout -b fix/your-bug-fix
```

### 2. Make Your Changes

- Add or correct user-facing changelog entries in `apps/fluux/src/data/changelog.ts` only. Release preparation generates `CHANGELOG.md` and `RELEASE_NOTES.md` from that source, so do not edit those outputs by hand. See the [release guide](docs/RELEASE.md#overview).
- Follow existing code style
- Add tests for new functionality
- The branch check lists rewritten test expectations, removed protection and growth of files over 2,000 lines in its job summary. The merge card names each listed item with one line of why; the report never blocks a change.
- The [advisory branch pilot](docs/BRANCH_PILOT.md) adds selected OMEMO and browser feedback without changing the light or full batch gates.
- Update documentation if needed

### 3. Test Your Changes

Use the local selector during iteration instead of running both complete workspace
suites for every small edit. Install dependencies normally first. Run commands
from the project root:

```bash
# Preview commands and reasons without building or discovering tests
npm run test:local -- --list

# Staged, unstaged and untracked changes
npm run test:local

# Include branch changes since the merge-base, plus local changes
npm run test:local -- --base origin/main

# Reproduce a particular set of paths (quote paths containing spaces)
npm run test:local -- apps/fluux/src/components/settings-components/AccessibilitySettings.tsx
```

The selector runs suites **sequentially**, preserving their worker limits and
isolation. Coordinate heavy jobs with other work on the same machine; this
command is not a global scheduler. `scripts/test-affected.sh` delegates to this
same rule, including its legacy single-reference invocation.

Ordinary application sources use related tests and explicitly changed tests.
SDK sources also select application consumers and rebuild the SDK before testing
examples that import its compiled exports. Any selection that type-checks first
builds the SDK and the OMEMO library, whose compiled declarations the plugin and
application type checks resolve, so it also runs on a fresh install. OMEMO library
and plugin changes also run their own package suites after both builds; a library
change runs the plugin suite too, because the plugin consumes the library. A root
`package-lock.json` change runs the OMEMO library, OMEMO plugin and OpenPGP package
suites as well, because the lockfile pins the dependencies they resolve.
Translation changes add the language
and native wording-generation contracts. Rust changes run the owning crate's
complete suite and platform consumers; Swift and native fixtures select explicit
iOS families. Shared SDK state, exports, authentication, connection, persistence,
security, configuration, dependency, deletion, rename and unknown changes widen
the selection conservatively. `--list` explains the exact commands and reasons;
it does not resolve the import graph. An empty production-source selection widens
to the full workspace, never silently passes as "no tests".

Targeted tests do **not** replace type checking, builds, browser journeys or native
qualification. Run type checking in each changed workspace, and its consumers
when an API changes. Build when build configuration, generated output or the
compiled package contract is involved. SDK exports/authentication changes retain
the package and Node consumer checks. Follow the path/contract table and proof
limits in [Development](docs/DEVELOPER.md#targeted-local-tests) and
[Platform regression coverage](docs/PLATFORM_REGRESSIONS.md).

Before a release, or whenever the selector cannot safely narrow the scope, keep
the complete local gate:

```bash
# SDK examples, the OMEMO plugin and type checks need compiled exports first
npm run build:sdk
npm run build --workspace=@fluux/omemo
npm test
npm run typecheck
npm run build
```

CI retains its existing changed-family detection and complete suites within each
selected job; this local command does not narrow CI. Browser/native checks remain
required when their surfaces change. A skipped native test due to missing tools
or fixtures is missing evidence, not successful validation.

The opt-in [unsigned Linux and macOS Rust intermediate-cache pilot](docs/benchmarks/rust-intermediate-pilot.md)
is a separate evaluation lane, not a replacement for these gates. It must meet
its clean-build equivalence and fresh-copy timing thresholds before rollout.

For optional offloading of heavy unit/browser sweeps, see
[Requesting heavy tests on Windows](docs/WINDOWS_HEAVY_TESTS.md). Results are
Windows evidence only and do not replace existing CI or Mac/device proof.

### 4. Commit Your Changes

Write clear commit messages:

```bash
git commit -m "feat: add new feature description"
git commit -m "fix: resolve bug description"
git commit -m "docs: update documentation"
git commit -m "test: add tests for feature"
git commit -m "chore: update dependencies"
```

**Write pull request titles, descriptions, and commit messages in English.**

**Commit messages must not reference any AI assistant or AI tool.** Do not add an AI
co-author trailer such as `Co-Authored-By:` naming an AI model, and do not add a
"Generated with ..." line or any other AI tool attribution. A commit message describes
only the change.

### 5. Create a Pull Request

- Push your branch to GitHub
- Open a Pull Request against `main`
- Fill in the PR template
- **Do not reference any AI assistant or AI tool in the PR title or description.** Leave
  out "Generated with ..." and similar attribution lines. The description covers only the
  change.
- Wait for CI checks to pass

### 6. Merge

- PRs are squash-merged to keep history clean
- Each PR becomes a single commit on main

## Code Guidelines

### TypeScript/React

- Use functional components with hooks
- Prefer named exports
- Use TypeScript strict mode
- Follow existing patterns in the codebase

### SDK Design

The SDK (`packages/fluux-sdk`) should:
- Be framework-agnostic where possible
- Expose a clean public API via `index.ts`
- Handle all XMPP protocol details internally
- Apps should never import from `@xmpp/client` directly

### Testing

- Write unit tests for new functionality
- Use Vitest for testing
- Mock external dependencies
- Test files go next to source files (`*.test.ts`)

For correctness-sensitive changes, use the
[Fluux Messenger code-review checklist](docs/2026-07-23-fluux-code-review-checklist.md).
It captures recurring regressions around store semantics, MAM/read state, E2EE,
virtualized scrolling, lifecycle, and platform boundaries.

## Branching Strategy

### Feature Development

1. Create a feature or fix branch from `main`:
   ```bash
   git checkout -b feature/your-feature
   git checkout -b fix/your-bugfix
   ```

2. Open a Pull Request against `main`

3. After review, merge to `main` (squash merge)

### Releases

- Merge the release preparation through the normal review and check process,
  then tag the reviewed release commit on protected `main`. Follow the
  [release guide](docs/RELEASE.md) for protected tags and manual dispatch.

### Hotfixes

If a critical fix is needed for a released version:

1. Create a hotfix branch from the release tag:
   ```bash
   git checkout -b hotfix/0.9.1 v0.9.0
   ```

2. Apply the fix and submit it for review and checks before merging into `main`.
3. Tag the reviewed release commit on protected `main`, not the unmerged hotfix
   branch, using the [release guide](docs/RELEASE.md).

## Getting Help

- Open an issue for bugs or feature requests
- Check existing issues before creating new ones

## Contributor License Agreement

Before we can accept your contribution, you must sign our Contributor License Agreement (CLA). It is a one-time process.

**[Sign the CLA](https://cla.process-one.net)**

The CLA ensures that:
- You have the right to contribute the code
- ProcessOne can distribute your contribution under the project license
- Your contribution can be relicensed by ProcessOne in its Business offering.

## License

By contributing, you agree that your contributions will be licensed under the AGPL-3.0 license.
