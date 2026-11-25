# Advisory branch test pilot

The pilot adds early information, not a merge requirement. `branch-check.yml`,
`ci.yml` and `platform-native.yml` retain their current coverage and blocking
behavior. A change sent back from a batch still needs both full workflows at its
repaired version. Do not make pilot checks required without a separate decision.

## Selection

`branch-pilot.yml` runs alongside the light workflow on `inf/**` pushes only.
It compares the branch to its merge base with current main, retaining both sides
of renames. Fetch, diff and discovery failures are visible incomplete coverage,
not an empty passing selection.

- OMEMO: the existing complete `@fluux/omemo` workspace suite runs for library,
  plugin or SDK inputs, root dependency/lockfile/patch and TypeScript build inputs.
  SDK changes are conservative because the plugin consumes the SDK.
- Browser tests: Playwright's actual invariant-project listing supplies file and
  engine ownership. A changed test selects its whole owning projects, not shards.
  Relative imports select callers of shared browser helpers transitively.
  New top-level invariant test files without a configured owner fail discovery.
  Live-account and screenshot configurations remain outside this Linux pilot.
- Shared production code has explicit UI contracts: navigation/history, keyboard
  navigation, Sidebar and ChatLayout select room navigation/activation/joining,
  command palette, saved messages and room-read markers. Focus/modal input selects
  focus rings, account row, modal glass and command palette. Composer/message-input
  code selects composer geometry/transitions, send, hover, reply and file-drop.
  Production unit-test-only edits do not select those UI contracts.
- Invariant configuration changes select all projects it owns. Pilot infrastructure
  changes select OMEMO and the small room-navigation projects to exercise both
  engines. Ordinary unrelated changes select neither family.

The explicit production contracts are in `scripts/branch-pilot.mjs`. Keep them
current when shared code moves. This is a scoped pilot, not a complete application
impact graph. It does not promise to detect combinations that exist only in a batch.

For local inspection, from a locked install with the SDK built:

```sh
git diff --no-renames --name-only -z origin/main...HEAD | node scripts/branch-pilot.mjs --classify
git diff --no-renames --name-only -z origin/main...HEAD | node scripts/branch-pilot.mjs
node --test scripts/branch-pilot.test.mjs scripts/branch-pilot.integration.test.mjs
```

## Outcomes and time budget

Each selected job has a 15-minute backstop and runs in parallel with the light
check. Browser tests run without retries. Tests retain their existing assertions
and reports. Job summaries and seven-day artifacts distinguish passed, failed
and incomplete outcomes; setup failures, cancellations, timeouts and missing
artifacts must never be counted as passes. The workflow is advisory even on setup
or test failure. It neither weakens nor depends on the light check.

The pilot result records the exact version, run/attempt, selected projects and
job start/finish. GitHub's job timestamps are authoritative for queue and complete
job durations, including upload time; a timed-out job may have no result artifact.
Do not infer success from the workflow's tolerant overall conclusion.

The acceptance budget is at most three minutes added wait at the 95th percentile
of matching branch runs. A timeout is not a guarantee of that budget. Measure it,
including setup and queue delay, rather than comparing unrelated run medians.
For each exact branch version with selected pilot work, pair its light and pilot
runs. Compute added wait as `max(0, last pilot completion - light completion)`.
Exclude superseded/cancelled versions from completed latency statistics but list
them and incomplete selections separately. Versions with no applicable light job
form a separate cohort, not zero-delay observations. Keep all attempts and do not
silently omit failing or timed-out pilot jobs. Report sample counts and use the
nearest-rank p95 (`ceil(0.95 * n)` in the sorted added waits).

After merge, evaluate the next 20 batch pull requests, recording:

1. Matching branch run identities, selections, outcomes, complete job durations,
   queue delay, added wait, missing records and sample counts.
2. Each batch's first-version results for both full workflows, same-version
   reruns, replacement versions and documented send-back reasons.
3. Which failures the pilot actually detected, whether each also fails on its
   candidate's exact base, and whether the repair clears it. Historical replay
   is supporting evidence, not a prediction of future savings.

If the p95 exceeds three minutes, pause the rollout and recommend narrowing or
stopping it; do not expand coverage or make it blocking. A blocking recommendation
requires useful signal, no repeated unexplained failures, and the measured
latency budget. Until the evaluation finishes, latency and savings are unproven.
