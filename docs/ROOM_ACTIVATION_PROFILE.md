# Measuring room activation from memory

To sample real room switches, use the app's developer console in a tab where
you can reload safely. The same switch works in the demo.

```js
sessionStorage.setItem('fluux.roomActivationProfile', '1')
location.reload()
```

Open rooms normally, including quiet rooms. Read the summary before reloading
or changing accounts. To measure only subsequent switches, reset after startup.

```js
window.__roomActivationProfile.snapshot()
window.__roomActivationProfile.reset()
```

To stop and disable future collection in this tab, run both commands.

```js
window.__roomActivationProfile.stop()
sessionStorage.removeItem('fluux.roomActivationProfile')
```

Only the opt-in flag survives reload in session storage. The profile keeps
aggregate counters and a bounded sample of durations in memory. It sends
nothing and exposes no room, account, message identifiers or content.
SDK consumers can call `startRoomActivationProfile()` for the same handle.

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

Treat these waits as an upper bound on the part of activation that might be
hidden. They include queueing, reconciliation and store updates. The observer
still runs the normal path and compares rows synchronously at release.
Agreement after the fact cannot establish freshness, durable writes or
archive coverage before a read. No counter authorizes skipping hydration.

When combining sessions, sum candidates and completed opens before computing
the percentage. Keep synthetic runs separate from real usage.
