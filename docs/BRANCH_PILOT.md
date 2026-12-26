# Advisory branch test pilot

The pilot must add early information, not a merge requirement. `branch-check.yml`
runs separate required build/SDK and app unit tests for JavaScript changes. It
runs desktop update contracts in the app job only for release, updater, workflow
and shared foundation changes, or when the changed-path list contains an
unrecognized path, is empty, or may be incomplete. A native-only updater change
runs the contracts without app unit tests. `ci.yml` and `platform-native.yml`
keep their existing coverage. A change sent back from a batch still needs both
full workflows at its repaired version. Do not make pilot checks required
without a separate decision.

The pilot uses GitHub's `workflow_run` event when a run of the existing
`Branch check` workflow is `requested` on an `inf/**` branch. GitHub delivers
`requested` once per new run. Do not trigger on `in_progress`: GitHub delivered
it two or three times per light run as its later jobs started, and each new
pilot cancelled the one before. GitHub associates this
workflow's checks with the default branch, not the tested candidate. Every pilot
job explicitly checks out the triggering light run's exact `head_sha`. Pending,
failed, cancelled and incomplete pilot work therefore does not add a candidate
check or become a light or batch requirement. `continue-on-error` alone would
not provide that isolation for a push-triggered workflow.

GitHub activates a `workflow_run` workflow only after its file reaches the default
branch. The introducing branch will not run this pilot; verify activation on the
first eligible ordinary light run after merge on a version containing the pilot
scripts. The evaluation owner must compare the exact upstream light run/attempt,
actual candidate checkout, pilot check association and candidate check set, then
observe actual merge readiness and batch admission with required checks enforced.
Keep unobserved pending, failed or incomplete states as gaps; ordinary checks on
this introducing branch do not demonstrate activation. If no safe pre-merge
alternative demonstrates that boundary, a recorded exception from the person
approving the merge is required; inspection or review is not that exception.
No independent test publication or manual dispatch is part of this pilot.
Find detached results on the Actions page
by the candidate version and upstream light run/attempt in the pilot's run name,
not by the pilot workflow's default-branch version. No delivery-host change or
check-filtering exemption is required.

Only same-project push runs pass the job guard. The workflow loads its trusted
controller at `github.workflow_sha` and checks out the candidate separately.
Every candidate command, including selection, install hooks, tests and recording,
runs through `branch-pilot-isolation.mjs` in a Bubblewrap filesystem, process and
network namespace. The namespace receives only the candidate tree, a read-only Git
directory, public system/toolchain files and explicit non-secret run metadata.
It has a private home, npm cache, browser directory and temporary files. Runner
credentials, environment-command files, home, other processes and services are not
available there. A dedicated Unix socket provides HTTPS dependency access through
a controller-owned proxy. Only the locked npm registry, Playwright mirrors and
observed Chrome download redirect are allowed, on port 443: `registry.npmjs.org`,
`cdn.playwright.dev`, `playwright.download.prss.microsoft.com` and
`storage.googleapis.com`. Plain HTTP forwarding, other authorities and other ports
are denied before DNS or connection. The proxy also rejects non-public IPv4 and
runner-interface addresses and connects to the checked numeric address without a
second DNS lookup. New dependency origins need an explicit policy update. Direct
outbound networking is unavailable; local application servers share only the
candidate's private loopback. Candidate stdout and stderr escape ASCII command
delimiters before reaching the Actions log interpreter. Keep `contents: read` and
non-persisted checkout credentials; these alone would not isolate cache-service
credentials or command streams.

Node setup does not save an npm cache. After the regular saved plan selects an
engine, the trusted controller restores its browser seed at the existing cache's
canonical `~/.cache/ms-playwright` path; changing that archive path would prevent
cache-version matching. The seed is mounted read-only and copied to the candidate's
private browser directory; no candidate cache is saved back. The selected engine's
trusted system dependencies come from the controller's locked Playwright version.
The browser job's trusted controller runs the shared Ubuntu APT preflight before
installing Bubblewrap, so the repair can run before candidate selection. Unselected
engines still neither restore browsers nor install Playwright dependencies.
Candidate results leave the namespace only through regular-file staging; file and parent-directory
symlinks are excluded before artifact publication. The committed controller runs
its isolation probe from the runner, not from a nested candidate sandbox, before
running the candidate's selection-policy tests privately. Probes use disposable
credential, service and cache canaries, never real shared caches.

Downstream jobs allocate fresh runner-owned input directories before artifact
download; extraction never targets a candidate checkout. Only regular
`pilot-files.bin` and `pilot-scope.json` inputs enter the sandbox as read-only files
under `/pilot-inputs`. The selector and recorder read that immutable scope through
`PILOT_SCOPE_FILE`, not a candidate-owned substitute. Both hosted downstream job
families set `PILOT_REQUIRE_INPUTS=true` for execution and publication; a missing
environment handoff fails closed instead of using local candidate files. Local
recorder calls without protected inputs retain their separate fallback. Browser plans must match
the protected comparison base before any coverage receives credit. Downstream
receipts take their base and file list from those upstream inputs. Downstream
publication also uses those protected upstream bytes, not candidate replacements.
Publication rejects
dynamic path components outside ASCII letters, digits, dot, underscore and hyphen,
components longer than 128 bytes and relative paths longer than 1024 bytes. Host projections
accept only regular JSON files up to one MiB. The collector and both host projections
use fixed failure diagnostics so parser or filesystem errors cannot become Actions
commands.

Cancellation is keyed by branch and candidate version. A new light run of the
same version supersedes its earlier pilot; a light run of another version cannot
enter the current candidate's cancellation group. Different versions can finish
independently and remain separate observations.

## Selection

`branch-pilot.yml` starts once alongside each eligible light run, without adding
work to the light workflow itself. GitHub does not deliver `requested` when a
run is re-run, so re-running a light run starts no new pilot and does not cancel
the version's first pilot, which stays its advisory record. It compares the
exact triggering candidate to its merge base with main as fetched by the
full-history checkout, retaining both sides of renames. Fetch, diff and
discovery failures are visible incomplete coverage, not an empty passing
selection.

- OMEMO: the existing complete `@fluux/omemo` workspace suite runs for library,
  plugin or SDK inputs, root dependency/lockfile/patch and TypeScript build inputs.
  SDK changes are conservative because the plugin consumes the SDK.
- Browser tests: Playwright's actual invariant-project listing supplies file and
  engine ownership. A changed test selects its whole owning projects, not shards.
  Relative imports select callers of shared browser helpers transitively.
  Media fixtures select scroll-media-boxes. The install guard and its lock-check
  dependency select all invariant projects as shared configuration inputs.
  New top-level test files without a configured invariant or standalone keyboard
  owner fail discovery. Live-account and screenshot configurations, plus the
  opt-in macOS window test `e2e/scroll-header-edge-window.ts`, remain outside
  this Linux pilot. That window test keeps its dedicated Mac route and does not
  suppress eligible owners when both appear in a change.
- Shared production code has explicit UI contracts: navigation/history, keyboard
  navigation, Sidebar and ChatLayout select room navigation/activation/joining,
  command palette, saved messages and room-read markers. Focus/modal input selects
  focus rings, account row, modal glass and command palette, including AccountMenu,
  ContactSelector and useCloseOnEscape. Composer/message-input
  code selects composer geometry/transitions, send, hover, reply and file-drop.
  Production unit-test-only edits do not select those UI contracts.
- Invariant configuration changes compare old and new registration lists at the
  exact comparison base. Project additions or edits select their current owners;
  shared defaults, engine mapping or unrecognized configuration shapes select all
  invariant projects. A `.filter(...)` around the project list keeps its
  registrations comparable one by one; its condition is shared configuration, so
  changing it selects all invariant projects. The record retains that distinction and changed old/new
  suite and project names. Pilot infrastructure
  changes select OMEMO and the small room-navigation projects to exercise both
  engines. Ordinary unrelated changes select neither family.
- The existing standalone modal-keyboard configuration runs its Chromium and
  WebKit projects for edits to its tests/configuration, ModalOverlay,
  useModalViewport, ModalShell, the shared application stylesheet (including its
  keyboard panel bounds/scrolling rules), JoinRoomModal, DialogFormActions, RoomMembersModal,
  ShortcutHelp, UpdateModal, AvatarCropModal, AvatarLightbox, MessageReactorsSheet,
  XmppConsole, ui/BottomSheet or demo/ModalOpeningFixture. The opening-focus cases
  load components dynamically, so these explicit production contracts keep their
  keyboard coverage selected when a dialog changes. Its dev-server path and
  simulated VisualViewport events do not qualify a real phone keyboard. Shared
  install-guard changes select these projects too. Each engine runs any selected
  invariant and standalone groups sequentially, retaining both reports.

The explicit production contracts are in `scripts/branch-pilot.mjs`. Keep them
current when shared code moves. Strict policy exclusions use a captured real
inventory in `scripts/fixtures/branch-pilot-projects.json`, identified by the
configuration's source commit on main. A separate live-ownership check accepts
every current owner, including new projects, and samples current registered test
paths rather than historical filenames. Valid additions and renames do not require
rewriting the policy fixture. Recorder lifecycle tests use fixture-owned test files
and captured project metadata, independently of current application-test filenames.
The shared-helper check reads current registrations and imports. This is a scoped
pilot, not a complete application impact graph. It does not promise to detect combinations that exist only in a batch.

For local inspection, from a locked install with the SDK built:

```sh
git diff --no-renames --name-only -z origin/main...HEAD | node scripts/branch-pilot.mjs --classify
git diff --no-renames --name-only -z origin/main...HEAD | node scripts/branch-pilot.mjs
node --test scripts/branch-pilot.test.mjs scripts/branch-pilot.integration.test.mjs scripts/branch-pilot-record.test.mjs scripts/branch-pilot-isolation.test.mjs
# Use actionlint's context checker, not only a YAML or shell parser, for workflow edits.
actionlint -shellcheck= -pyflakes= .github/workflows/branch-pilot.yml
```

The isolation tests require Bubblewrap on Linux. For the isolated command runner,
use a normal disposable clone with its own Git directory, not a linked worktree
whose Git state points outside the candidate namespace.

## Outcomes and time budget

Selected jobs run in parallel with the light check. The OMEMO job has a 15-minute
backstop, each browser job a 14-minute one. Browser tests run without retries.
Tests retain their existing assertions and reports.

Chromium runs in one job. WebKit takes about twice Chromium's time or more, so its
selection runs as two Playwright shards in two jobs, with artifacts
`pilot-webkit-1` and `pilot-webkit-2`. Browser tests stop 13 minutes after the
triggering light run attempt started, which leaves queueing and setup inside the
same allowance. A stopped run keeps its report with the tests that did run,
records `deadlineReached` in its completion record and stays incomplete; with no
time left, no browser starts. Keep this deadline during measurement; reassess it
against the faster light gate and the three-minute feedback budget below. Very
large selections, such as every invariant project, do not fit and end this way.

Each shard's record names its `shard` and covers only the tests it ran. A project
with no test in a shard is `other-shard`, and a shard with no test at all is
`not-applicable`. Credit a WebKit project with a pass only when both shards ran,
at least one passed it and the other passed it or reports `other-shard`. A
candidate whose pilot scripts predate sharding runs the whole WebKit selection in
both jobs without the deadline; its records name no shard.

One actual discovery reading per configuration supplies both the
focused policy checks and selection in each engine job. The saved plan carries
browser identity from the configured browser options, not project-name spelling;
unresolved or unsupported engines stop selection as incomplete.
Execution reuses the saved project plan at its exact version and the
existing invariant server's SDK build, rather than discovering or building twice.
The standalone keyboard configuration retains its own existing dev-server setup.
Standalone-only runs build the SDK once because that dev server consumes compiled
SDK exports; combined runs reuse the invariant server's build.
Job summaries and seven-day artifacts distinguish executed passes, test failures,
all-skipped successful runs, not-applicable engines or shards and incomplete selection/setup.
Fatal worker startup and confirmed browser-launch failures remain incomplete, not
assertion failures, even when Playwright has already assigned a worker index.
Selection records have a different filename from downstream
test results, so an interrupted recorder cannot upload the upstream selection as
coverage. Structured browser and OMEMO reports supply actual test counts, not just
command exits. Browser records and summaries also retain each selected project's
identity, outcome and counts. An aggregate job pass does not credit an all-skipped
or missing project with executed coverage. Each browser invocation writes its own
completion record (version, exit code, signal and spawn error) beside its report.
Per-project results use that invocation's completion, not a sibling invocation's
failure; the combined job still fails if either invocation fails. Missing or
version-mismatched completion records leave project coverage incomplete. Before
setup or execution begins, a rerun clears reports and completion records for every
selected group, including groups that a setup or earlier spawn failure leaves
unstarted.
Setup failures, cancellations, timeouts and missing artifacts never count as passes.
The separate jobs start from the light run's event, not its success, and neither
extend nor weaken its required jobs. Both full batch workflows stay unchanged.

Each artifact includes `pilot-upstream.json` with the triggering light run's id,
attempt, candidate version, branch, event, start time and link. The pilot result
retains the expected candidate even when checkout or artifact download failed;
`checkoutVersion` is null until checkout was verified. A mismatched or unverified
checkout cannot receive passing coverage, and a mismatched selection supplies no
comparison base. The trusted controller stages an incomplete receipt before any
checkout so failure cannot substitute its default-branch version. A completed run
records the checked-out candidate version and comparison merge-base,
pilot run/attempt, selected projects, test counts and job start/finish. Match the
candidate and light attempt using the upstream record, never the pilot workflow's
own default-branch `head_sha`. Classification retains its comparison base before
testing, so a moving main cannot change what
was compared. GitHub's job timestamps are authoritative for queue and complete
job durations, including upload time; a timed-out job may have no result artifact.
Do not infer success from the workflow's tolerant overall conclusion.

The evaluation owner must collect each completed matching run and every attempt,
including its upstream light run, job/check timestamps, scope/selection records,
test reports, invocation completions and incomplete outcomes, at least daily and
before seven-day artifact expiry. Keep those observations in the evaluation's
retained evidence, outside the working copy. Do not wait for all 20 batches before collecting them. Preserve a
missing-artifact record when collection is late; never reconstruct it as a pass.

The acceptance budget is at most three minutes added wait at the 95th percentile
of matching branch runs. A timeout is not a guarantee of that budget. Measure it,
including setup and queue delay, rather than comparing unrelated run medians.
For each exact branch version with selected pilot work, pair its light and pilot
runs and attempts. A re-run light attempt has no pilot of its own; pair it with
that version's pilot rather than recording a missing pilot. Light completion is
the latest completion of every applicable blocking light job:

| Job | When required |
| --- | --- |
| TLS trust policy | Every run |
| Detect changed scopes | Every run |
| Light check (build, typecheck, lint, SDK tests) | JavaScript selected |
| Light check (app and updater tests) | JavaScript or desktop updates selected; runs only the selected test steps |
| Light check (JavaScript result) | Every run; requires the selected build/SDK and app/updater jobs to succeed |
| Light check (Rust) | Rust selected |

For pre-split runs, use the single `Light check (build, typecheck, lint, unit tests)`
in place of the two JavaScript peers and their result job. Exclude the informational
test-change report. Legitimately skipped jobs do not add a completion endpoint;
a required job that is missing, skipped, failed or incomplete never supplies a
passing baseline. Use the classifier output to distinguish those cases, not the
presence of a job alone. Keep this inventory current as blocking jobs change.
Mixed-scope branches use whichever blocking job finishes last.

Compute added feedback wait as `max(0, last pilot completion - light completion)`.
This measures when all advisory results become available, not actual merge delay.
Record observed merge readiness and batch admission separately: the detached
pilot must add no candidate check and no gate delay, even while pending, failed
or incomplete. On first activation, verify the upstream/candidate identities and
that the pilot's workflow checks belong to the default branch; pause the pilot
if it attaches to a candidate instead.
Keep the three-minute p95 budget on feedback wait visible when recommending any
future blocking transition; do not claim an unmeasured merge saving.
Exclude superseded/cancelled versions from completed latency statistics but list
them and incomplete selections separately. Versions with no applicable light job
form a separate cohort, not zero-delay observations. Keep all attempts and do not
silently omit failing or timed-out pilot jobs. Report sample counts and use the
nearest-rank p95 (`ceil(0.95 * n)` in the sorted added feedback waits).

After the light split rolls out, compare workflow start-to-completion times for
20 consecutive representative passing branch runs with JavaScript selected against
the pre-split 18m 10s median and 22m 18s p95. Use nearest-rank p95 and check the
16-minute target. Record the corresponding blocking completion times for paired
pilot feedback, but do not use workflow completion for that comparison. Report
JavaScript-only, mixed, Rust-only and npm cache-miss timings separately. Treat a
miss in either JavaScript job as a cache-miss run, and keep unread cache status
separate. List failed, cancelled and superseded attempts outside the passing-time
statistics. Repeated attempts of one commit do not replace distinct ordinary changes.

For the separate pilot evaluation, evaluate the next 20 batch pull requests, recording:

1. Matching branch run identities, selections, outcomes, complete job durations,
   queue delay, added feedback wait, observed gate delay, missing records and
   sample counts.
2. Each batch's first-version results for both full workflows, same-version
   reruns, replacement versions and documented send-back reasons.
3. Which failures the pilot actually detected, whether each also fails on its
   candidate's exact base, and whether the repair clears it. Historical replay
   is supporting evidence, not a prediction of future savings.

If the p95 exceeds three minutes, pause the rollout and recommend narrowing or
stopping it; do not expand coverage or make it blocking. A blocking recommendation
requires useful signal, no repeated unexplained failures, and the measured
latency budget. Until the evaluation finishes, latency and savings are unproven.
