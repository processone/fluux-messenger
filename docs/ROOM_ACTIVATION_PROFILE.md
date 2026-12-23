# Measuring room activation from memory

## Development builds

The web dev server, `tauri:dev` and locally packaged Fluux Messenger Dev
(`npm run tauri:build` or `npm run tauri:install`) start profiling automatically.
The local packaging script sets `FLUUX_ANOMALY=1` for the production-mode
Vite build. Rebuild and relaunch the installed app after changing commits.

Open rooms normally. The app prints `[Room Activation Profile]` in the console every 20 completed
opens. No console command is needed to start. For an immediate comparison, run

```js
window.__roomActivationProfile.snapshot()
console.table(window.__roomActivationProfile.history().map(s => ({
  build: s.build, opens: s.completed, eligiblePercent: s.candidatePercent,
  possibleMsPerOpen: s.potentialMs.perOpen, visibleSamples: s.visibleMs.samples,
  visibleP50: s.visibleMs.p50, visibleP95: s.visibleMs.p95,
})))
```

The current build comes first. The profile keeps up to five builds per shell
and origin, separating the app from the demo. Vite reads the app version and
short Git commit at startup. Restart the dev server after changing commits.
Uncommitted edits and hot reloads share the same build key. Use
`window.__roomActivationProfile.reset()` to clear just the current build.

Counters and up to 512 durations per distribution are saved locally after a
short delay and on page hide. They span accounts on this device. No account,
room or message identifiers or content are saved or sent. Use one tab for
controlled comparisons. Simultaneous local storage writes can race. With
storage blocked, measurements are available in memory only.

To stop now and opt out for this tab, run

```js
window.__roomActivationProfile.stop()
sessionStorage.setItem('fluux.roomActivationProfile', '0')
```

Remove the flag and reload to restore the build default.

## Public releases

The existing manual profile remains off by default. To enable it in this tab,
run the following when it is safe to reload.

```js
sessionStorage.setItem('fluux.roomActivationProfile', '1')
location.reload()
```

Read `window.__roomActivationProfile.snapshot()` before reloading or quitting.
Production and standalone SDK profiles keep only in-memory eligibility and
cache timing statistics. They have no automatic reports or build history.
Use `stop()` on the handle and remove the session storage flag to disable.

## Reading the summary

- `completed` counts SDK activations reaching release with a current cache
  result, including empty pages, repeat opens and waits below 100 ms. Closing,
  superseded reads and background sync do not count. This measures SDK calls,
  independently of tab visibility or when a frame is painted.
- `resident` counts nonempty windows at start. `matching` counts nonempty
  tails matching the verified latest page in order and row data, ignoring
  cache index fields. Both sides are limited to the latest 100. Short pages
  must match in full. An empty result can also indicate unavailable storage.
- `around` counts opens needing a second read around the pointer. These
  counts overlap. `reasons` records one exclusion per noncandidate, prioritizing
  repeat activations, then around reads, page differences and window guards.
- `candidates` and `candidatePercent` measure matching opens with no observed
  blocker. Guards include jumps, parked windows, gaps, pending markers or
  retractions, changed or unresolved pointers and changes to the tail.
- `latestWaitMs` sums first-page waits across all completed opens.
  `potentialMs.total` sums those waits for candidates only. Divide by
  **all** completed opens for `perOpen`. The nearest-rank p50 and p95 use
  the last 512 candidate waits at most. Missing estimates are null.
- Development-only `visibleMs` measures the time from SDK activation start
  until the first message bubble intersects the visible viewport. It uses
  the browser observer timestamp as a frame estimate. Its p50 and p95 cover
  the latest 512 observations, including fast opens. Check `samples` because
  hidden, interrupted, empty-at-release and timed-out opens (15 seconds)
  can contribute to `completed` without a visible frame.

Treat the first-page waits as an upper bound on the part of activation that might be
hidden. They include queueing, reconciliation and store updates. The observer
still runs the normal path and compares rows synchronously at release.
Agreement after the fact cannot establish freshness, durable writes or
archive coverage before a read. No counter authorizes skipping hydration.

When combining sessions, sum candidates and completed opens before computing
the percentage. Keep synthetic runs separate from real usage.
