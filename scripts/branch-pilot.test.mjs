import assert from 'node:assert/strict'
import test from 'node:test'
import { classify } from './branch-pilot.mjs'

// The pilot's package-input contract includes the plugin and dependency/build inputs (docs/BRANCH_PILOT.md).
test('OMEMO package, plugin and shared build inputs select the omitted workspace', () => {
  for (const file of ['packages/omemo/src/account/OmemoAccount.lifecycle.test.ts', 'packages/omemo-plugin/src/index.ts', 'package-lock.json', 'package.json', 'tsconfig.base.json', 'patches/@xmpp+sasl-plain+0.14.0.patch']) {
    assert.equal(classify([file]).omemo, true, file)
  }
})

test('documentation-only changes do not select either advisory family', () => {
  const scope = classify(['docs/DEVELOPER.md', 'README.md'])
  assert.equal(scope.omemo, false)
  assert.equal(scope.browser, false)
})

// These are production paths, not their unit tests: the browser contract is UI behavior.
test('shared navigation, composer and focus changes select their browser contracts', () => {
  assert.ok(classify(['apps/fluux/src/hooks/useViewNavigation.ts']).suites.includes('harness-navigate-room'))
  assert.ok(classify(['apps/fluux/src/components/MessageComposer.tsx']).suites.includes('composer'))
  for (const file of ['apps/fluux/src/hooks/useRestoreFocus.ts', 'apps/fluux/src/hooks/useCloseOnEscape.ts', 'apps/fluux/src/components/ContactSelector.tsx', 'apps/fluux/src/components/sidebar-components/AccountMenu.tsx']) {
    assert.ok(classify([file]).suites.includes('focus-ring'), file)
    assert.ok(classify([file]).suites.includes('account-row'), file)
    assert.equal(classify([file]).allBrowsers, false, file)
  }
  assert.equal(classify(['apps/fluux/src/hooks/useRestoreFocus.test.tsx']).browser, false)
})

test('changed browser files request ownership discovery instead of full shards', () => {
  const scope = classify(['e2e/room-read-markers.ts'])
  assert.equal(scope.browser, true)
  assert.equal(scope.allBrowsers, false)
  const policyFixture = classify(['scripts/fixtures/branch-pilot-projects.json'])
  assert.equal(policyFixture.browser, true)
  assert.equal(policyFixture.allBrowsers, false)
})
