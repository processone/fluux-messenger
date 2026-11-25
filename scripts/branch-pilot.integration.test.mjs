import assert from 'node:assert/strict'
import test from 'node:test'
import { discoverProjects, selectProjects } from './branch-pilot.mjs'

const projects = discoverProjects()

// Ownership comes from the real invariant configuration, including its single-engine exceptions.
test('changed invariant files select exactly their configured engines', async () => {
  assert.deepEqual(await selectProjects(['e2e/room-read-markers.ts'], projects), ['room-read-markers-chromium', 'room-read-markers-webkit'])
  assert.deepEqual(await selectProjects(['e2e/scroll-native-pan.ts'], projects), ['scroll-native-pan-chromium'])
})

test('shared browser helpers select their real importing projects', async () => {
  const selected = await selectProjects(['e2e/harness/scrollHarness.ts'], projects)
  assert.ok(selected.includes('harness-navigate-room-chromium'))
  assert.ok(selected.includes('focus-ring-webkit'))
  assert.ok(selected.includes('anomaly-chromium'))
})

test('production composer code resolves only the explicit composer contracts', async () => {
  const selected = await selectProjects(['apps/fluux/src/components/MessageComposer.tsx'], projects)
  assert.ok(selected.includes('composer-chromium'))
  assert.ok(selected.includes('composer-webkit'))
  assert.ok(!selected.includes('scroll-reading-webkit'))
})
