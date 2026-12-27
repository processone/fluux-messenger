import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { readFileSync, copyFileSync, rmSync, constants } from 'node:fs'
import path from 'node:path'
import { readDiscovery, discoverProjects, selectProjects, executionPlan } from './branch-pilot.mjs'
import { configurationImpact } from './branch-pilot-config.mjs'

const inventory = JSON.parse(readFileSync(new URL('./fixtures/branch-pilot-projects.json', import.meta.url), 'utf8'))
const projects = discoverProjects(inventory)
const readConfig = ref => execFileSync('git', ['show', `${ref}:e2e/playwright.e2e.config.ts`], { encoding: 'utf8' })

// A captured real inventory keeps policy exclusions strict without rejecting future valid owners.
test('changed invariant files select exactly their configured engines', async () => {
  assert.deepEqual(await selectProjects(['e2e/room-read-markers.ts'], projects), ['room-read-markers-chromium', 'room-read-markers-webkit'])
  assert.deepEqual(await selectProjects(['e2e/scroll-native-pan.ts'], projects), ['scroll-native-pan-chromium'])
})

// The approved Linux scope leaves composited-window checks on their opt-in macOS route.
test('opt-in macOS window inputs do not suppress eligible Linux owners', async () => {
  const optIn = 'e2e/scroll-header-edge-window.ts'
  const eligible = 'e2e/room-read-markers.ts'
  const owners = inventory.projects.filter(project => project.roots.includes(eligible))
  assert.deepEqual(await selectProjects([optIn], projects), [])
  const selected = await selectProjects([optIn, eligible], projects)
  assert.deepEqual(selected, owners.map(project => project.id).sort())
  for (const engine of ['chromium', 'webkit']) {
    assert.deepEqual(executionPlan(selected, projects, engine).projects,
      owners.filter(project => project.engine === engine).map(project => project.id).sort())
  }
})

test('shared browser helpers select their real importing projects', async () => {
  const selected = await selectProjects(['e2e/harness/scrollHarness.ts'], discoverProjects())
  assert.ok(selected.includes('harness-navigate-room-chromium'))
  assert.ok(selected.includes('focus-ring-webkit'))
  assert.ok(selected.includes('anomaly-chromium'))
  for (const unrelated of ['archiving-chromium', 'notification-settings-webkit', 'gpu-termination-webkit']) {
    assert.ok(!selected.includes(unrelated), unrelated)
  }
})

// settingsStore.ts imports '../platform', a directory, so browser tests reach
// platform/index.ts only through that import. Reading the directory as a file
// throws EISDIR in any selection that walks through settingsStore.ts.
test('a directory import selects the projects reaching its index module', async () => {
  const selected = await selectProjects(['e2e/scroll-header-edge-window.ts', 'apps/fluux/src/platform/index.ts'], projects)
  assert.ok(selected.includes('message-hover-chromium'))
  assert.ok(selected.includes('message-hover-webkit'))
  for (const unrelated of ['archiving-chromium', 'room-read-markers-webkit', 'modal-keyboard-chromium']) {
    assert.ok(!selected.includes(unrelated), unrelated)
  }
})

test('production composer code resolves only the explicit composer contracts', async () => {
  const selected = await selectProjects(['apps/fluux/src/components/MessageComposer.tsx'], projects)
  assert.deepEqual(selected, [
    'composer-chromium', 'composer-send-chromium', 'composer-send-webkit', 'composer-webkit',
    'file-drop-conversation-chromium', 'file-drop-conversation-webkit',
    'message-hover-chromium', 'message-hover-webkit', 'reply-quote-chromium', 'reply-quote-webkit',
  ])
})

test('known account and Escape inputs select focus owners without unrelated projects', async () => {
  const expected = ['account-row-chromium', 'account-row-webkit', 'command-palette-chromium', 'command-palette-webkit', 'focus-ring-chromium', 'focus-ring-webkit', 'modal-glass-chromium', 'modal-glass-webkit']
  for (const file of ['apps/fluux/src/components/sidebar-components/AccountMenu.tsx', 'apps/fluux/src/components/ContactSelector.tsx', 'apps/fluux/src/hooks/useCloseOnEscape.ts']) {
    assert.deepEqual(await selectProjects([file], projects), expected, file)
  }
})

test('runtime media fixtures and shared install configuration select their owners', async () => {
  assert.deepEqual(await selectProjects(['e2e/fixtures/media/landscape-1280x720.jpg'], projects), ['scroll-media-boxes-chromium', 'scroll-media-boxes-webkit'])
  for (const file of ['e2e/harness/installGuard.ts', 'scripts/check-install-lock.mjs']) {
    assert.deepEqual(await selectProjects([file], projects), [...projects.keys()].sort(), file)
  }
})

test('a real project registration change selects its owners instead of shared defaults', async () => {
  const impact = configurationImpact(readConfig('80a2b940^'), readConfig('80a2b940'))
  assert.deepEqual(impact, { allBrowsers: false, suites: ['search-filters'], projects: [] })
  assert.deepEqual(await selectProjects(['e2e/playwright.e2e.config.ts', 'e2e/search-filters.ts'], projects, impact), ['search-filters-chromium', 'search-filters-webkit'])
  const shared = configurationImpact(readConfig('254ec7b6^'), readConfig('254ec7b6'))
  assert.equal(shared.allBrowsers, true)
  const selected = await selectProjects(['e2e/playwright.e2e.config.ts'], projects, shared)
  assert.ok(selected.includes('archiving-chromium'))
  assert.ok(selected.includes('focus-ring-webkit'))
  assert.ok(!selected.includes('modal-keyboard-chromium'))
})

// The project list sits inside .filter(); a suite added to SUITES must still compare as that suite alone.
test('a suite added to the filtered project list compares as that suite alone', () => {
  assert.deepEqual(configurationImpact(readConfig('c96b6212b^'), readConfig('c96b6212b')),
    { allBrowsers: false, suites: ['scroll-slow-moments'], projects: [] })
})

// Every real registration edit predates the filter, so this replays one of them
// (scroll-native-pan-chromium gaining its estimates file) on the filtered list.
test('a project edited inside the filtered project list compares as that project alone', () => {
  const current = readConfig('c96b6212b')
  const earlier = current.replace("testMatch: ['scroll-native-pan.ts', 'scroll-native-pan-estimates.ts'],", "testMatch: 'scroll-native-pan.ts',")
  assert.notEqual(earlier, current)
  assert.deepEqual(configurationImpact(earlier, current), { allBrowsers: false, suites: [], projects: ['scroll-native-pan-chromium'] })
})

// docs/BRANCH_PILOT.md: shared configuration selects all invariant projects, and the
// filter condition decides which registrations run.
test('a changed project filter condition selects all invariant projects', () => {
  const current = readConfig('c96b6212b')
  const edited = current.replace("    (!excludeChromiumScrollReading || project.name !== 'scroll-reading-chromium') &&\n", '')
  assert.notEqual(edited, current)
  assert.deepEqual(configurationImpact(current, edited), { allBrowsers: true, suites: [], projects: [] })
})

// docs/BRANCH_PILOT.md requires new browser files to have a configured owner.
test('standalone keyboard inputs select their actual configured engines', async () => {
  const configured = discoverProjects()
  for (const file of [
    'e2e/modal-keyboard.ts', 'e2e/modal-opening.ts', 'e2e/playwright.modal-keyboard.config.ts',
    'apps/fluux/src/hooks/useModalViewport.ts', 'apps/fluux/src/components/ModalShell.tsx', 'apps/fluux/src/index.css',
    'apps/fluux/src/components/DialogFormActions.tsx',
    'apps/fluux/src/components/JoinRoomModal.tsx', 'apps/fluux/src/components/RoomMembersModal.tsx',
    'apps/fluux/src/components/ShortcutHelp.tsx', 'apps/fluux/src/components/UpdateModal.tsx',
    'apps/fluux/src/components/AvatarCropModal.tsx', 'apps/fluux/src/components/AvatarLightbox.tsx',
    'apps/fluux/src/components/conversation/MessageReactorsSheet.tsx', 'apps/fluux/src/components/XmppConsole.tsx',
    'apps/fluux/src/components/ui/BottomSheet.tsx', 'apps/fluux/src/demo/ModalOpeningFixture.tsx',
  ]) {
    assert.deepEqual(await selectProjects([file], configured), ['modal-keyboard-chromium', 'modal-keyboard-webkit'], file)
  }
})

test('XMPP Console production changes select both standalone keyboard projects', async () => {
  const selected = await selectProjects(['apps/fluux/src/components/XmppConsole.tsx'], discoverProjects())
  assert.deepEqual(selected, ['modal-keyboard-chromium', 'modal-keyboard-webkit'])
})

test('routing uses the configured engine of actual unsuffixed project names', () => {
  const registry = new Map([...projects.values()].map(project => [project.name, project]))
  const selected = executionPlan(['chromium'], registry, 'chromium')
  assert.deepEqual(selected.projects, ['chromium'])
  assert.deepEqual(selected.browsers, [{ id: 'chromium', name: 'chromium', engine: 'chromium', config: 'e2e/playwright.modal-keyboard.config.ts' }])
  assert.equal(selected.runs[0].config, 'e2e/playwright.modal-keyboard.config.ts')
  assert.deepEqual(selected.runs[0].projects, ['chromium'])
  assert.deepEqual(executionPlan(['chromium'], registry, 'webkit').projects, [])
})

test('live ownership includes every current owner without limiting new registrations', async () => {
  const discovery = readDiscovery()
  const live = discoverProjects(discovery)
  const specs = suites => suites.flatMap(suite => [...(suite.specs ?? []), ...specs(suite.suites ?? [])])
  const roots = [...new Set(discovery.listings.flatMap(report => specs(report.suites).map(spec => path.relative(process.cwd(), path.join(report.config.rootDir, spec.file)))))].sort()
  assert.ok(roots.length > 0)
  for (const root of roots) {
    const owners = discovery.listings.flatMap(report => specs(report.suites)
      .filter(spec => path.relative(process.cwd(), path.join(report.config.rootDir, spec.file)) === root)
      .flatMap(spec => spec.tests.map(test => ({ config: path.relative(process.cwd(), report.config.configFile), name: test.projectName }))))
    assert.ok(owners.length > 0, root)
    const selected = await selectProjects([root], live)
    const plan = executionPlan(selected, live)
    for (const owner of owners) {
      const project = [...live.values()].find(project => project.config === owner.config && project.name === owner.name)
      assert.ok(project, JSON.stringify(owner))
      assert.ok(selected.includes(project.id), project.id)
      assert.ok(plan.projects.includes(project.id), project.id)
    }
  }
})

test('the fixed policy inventory still reports an unowned new browser test', async () => {
  const live = discoverProjects()
  const source = [...live.values()].flatMap(project => project.roots)[0]
  const unowned = `e2e/pilot-unowned-${process.pid}.ts`
  copyFileSync(source, unowned, constants.COPYFILE_EXCL)
  try {
    for (const files of [[unowned], ['e2e/scroll-header-edge-window.ts', source, unowned]]) {
      await assert.rejects(selectProjects(files, projects), /No invariant project owns changed browser files/)
    }
  } finally { rmSync(unowned, { force: true }) }
})
