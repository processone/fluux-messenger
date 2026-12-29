# Checking sidebar renders in demo mode

Run `npm run dev` and open `/demo.html?perf=1&tutorial=false`. Keep the same
conversation and sidebar tab open across runs. In the browser console, run
`await __perf.baseline()` to exercise the five demo scenarios.

For a focused check, run `await __perf.scenario('toggleModal')`. Opening and
closing the command palette should leave unrelated conversation rows alone.
Use `__perf.tally()` to inspect cumulative render counts.

Compare the same browser and build mode on both revisions. Development
StrictMode can render twice, so raw counts from different modes can mislead.
See [demo mode](DEMO_MODE.md) for setup.
