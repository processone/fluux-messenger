import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const navigation = ['harness-navigate-room', 'harness-activate-chat', 'room-joining', 'command-palette', 'saved-messages', 'room-read-markers']
const focus = ['focus-ring', 'account-row', 'modal-glass', 'command-palette']
const composer = ['composer', 'composer-send', 'message-hover', 'reply-quote', 'file-drop-conversation']

export function classify(files) {
  const suites = new Set()
  let allBrowsers = false
  let omemo = false
  let configurationChanged = false
  let modal = false
  for (const file of files) {
    if (/^packages\/(omemo|omemo-plugin|fluux-sdk)\//.test(file) ||
        /^(package(-lock)?\.json|tsconfig[^/]*\.json|patches\/|scripts\/branch-pilot|scripts\/fixtures\/branch-pilot-projects\.json|\.github\/workflows\/branch-pilot)/.test(file)) omemo = true
    if (file === 'e2e/playwright.e2e.config.ts') configurationChanged = true
    if (['e2e/harness/installGuard.ts', 'scripts/check-install-lock.mjs'].includes(file)) { allBrowsers = true; modal = true }
    if (['e2e/modal-keyboard.ts', 'e2e/modal-opening.ts', 'e2e/playwright.modal-keyboard.config.ts'].includes(file)) modal = true
    if (/^apps\/fluux\/src\/components\/(XmppConsole|UpdateModal)\.tsx$/.test(file)) modal = true
    if (file.startsWith('e2e/fixtures/media/')) suites.add('scroll-media-boxes')
    if (/^(scripts\/branch-pilot|scripts\/fixtures\/branch-pilot-projects\.json|\.github\/workflows\/branch-pilot)/.test(file)) suites.add('harness-navigate-room')
    if (!file.startsWith('apps/fluux/src/') || /\.test\.[cm]?[jt]sx?$/.test(file)) continue
    if (/navigat|useKeyboardShortcuts|useListKeyboardNav|Sidebar\.|ChatLayout\./i.test(file)) navigation.forEach(suite => suites.add(suite))
    if (/focus|useModalInput|ModalOverlay\.|AccountMenu\.|ContactSelector\.|useCloseOnEscape\./i.test(file)) focus.forEach(suite => suites.add(suite))
    if (/composer|MessageInput|useModalInput/i.test(file)) composer.forEach(suite => suites.add(suite))
    if (/ModalOverlay\.|ModalShell\.|useModalViewport\.|JoinRoomModal\.|DialogFormActions\.|RoomMembersModal\.|ShortcutHelp\.|UpdateModal\.|AvatarCropModal\.|AvatarLightbox\.|MessageReactorsSheet\.|XmppConsole\.|ui\/BottomSheet\.|demo\/ModalOpeningFixture\.|^apps\/fluux\/src\/index\.css$/.test(file)) modal = true
  }
  return { omemo, browser: allBrowsers || configurationChanged || modal || suites.size > 0 || files.some(file => file.startsWith('e2e/')), allBrowsers, configurationChanged, modal, suites: [...suites].sort() }
}

const invariantConfig = 'e2e/playwright.e2e.config.ts'
const keyboardConfig = 'e2e/playwright.modal-keyboard.config.ts'
const checkoutHead = () => {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error('Could not identify the checkout version')
  return result.stdout.trim()
}

function discoverConfig(config, prefix = '') {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-list-'))
  try {
    const output = path.join(dir, 'list.json')
    const metadata = path.join(dir, 'projects.json')
    const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', config, '--list', '--reporter=json,./scripts/branch-pilot-reporter.mjs'], {
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: output, PILOT_PROJECT_METADATA: metadata }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    })
    if (result.status !== 0) throw new Error(`Browser discovery failed: ${result.stderr}\n${result.stdout}`)
    const listing = JSON.parse(readFileSync(output, 'utf8'))
    if (listing.errors?.length) throw new Error(JSON.stringify(listing.errors))
    const engines = JSON.parse(readFileSync(metadata, 'utf8'))
    const projects = new Map(listing.config.projects.map(project => [project.name, {
      id: `${prefix}${project.name}`, name: project.name, config,
      engine: engines.find(entry => entry.name === project.name)?.engine,
      roots: [],
    }]))
    function visit(suite) {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests) projects.get(test.projectName).roots.push(`e2e/${spec.file}`)
      }
      for (const child of suite.suites ?? []) visit(child)
    }
    listing.suites.forEach(visit)
    return { projects: [...projects.values()].map(project => ({ ...project, roots: [...new Set(project.roots)] })), listing }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function readDiscovery() {
  if (process.env.PILOT_DISCOVERY) {
    const saved = JSON.parse(readFileSync(process.env.PILOT_DISCOVERY, 'utf8'))
    if (saved.head !== checkoutHead()) throw new Error('Discovery belongs to another version')
    return saved
  }
  const groups = [discoverConfig(invariantConfig), discoverConfig(keyboardConfig, 'modal-keyboard-')]
  return { head: checkoutHead(), projects: groups.flatMap(group => group.projects), listings: groups.map(group => group.listing) }
}

export function discoverProjects(discovery = readDiscovery()) {
  return new Map(discovery.projects.map(project => [project.id, project]))
}

export function executionPlan(selected, projects, engine) {
  const runs = []
  const ids = []
  for (const id of selected) {
    const project = projects.get(id)
    if (!project || !['chromium', 'webkit'].includes(project.engine)) throw new Error(`Unresolved or unsupported browser engine for ${id}`)
    if (engine && project.engine !== engine) continue
    ids.push(id)
    let run = runs.find(run => run.config === project.config)
    if (!run) {
      if (![invariantConfig, keyboardConfig].includes(project.config)) throw new Error('Unknown browser configuration')
      const keyboard = project.config === keyboardConfig
      run = { config: project.config, projects: [], report: keyboard ? 'pilot-modal-keyboard-tests.json' : 'pilot-tests.json', html: keyboard ? 'e2e/playwright-modal-keyboard-report' : 'e2e/playwright-report' }
      runs.push(run)
    }
    run.projects.push(project.name)
  }
  runs.sort((left, right) => Number(left.config === keyboardConfig) - Number(right.config === keyboardConfig))
  return { projects: ids, browsers: ids.map(id => {
    const { name, engine, config } = projects.get(id)
    return { id, name, engine, config }
  }), runs }
}

async function readConfigurationImpact() {
  const base = process.env.PILOT_BASE || spawnSync('git', ['merge-base', 'origin/main', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
  if (!base) throw new Error('Missing configuration comparison base')
  const old = spawnSync('git', ['show', `${base}:e2e/playwright.e2e.config.ts`], { encoding: 'utf8' })
  if (old.status !== 0) throw new Error(`Could not read base browser configuration: ${old.stderr}`)
  const { configurationImpact } = await import('./branch-pilot-config.mjs')
  return configurationImpact(old.stdout, readFileSync('e2e/playwright.e2e.config.ts', 'utf8'))
}

export async function selectProjects(files, projects = discoverProjects(), configuration) {
  const scope = classify(files)
  if (!scope.browser) return []
  if (scope.configurationChanged) configuration ??= await readConfigurationImpact()
  const ts = await import('typescript')
  const changed = new Set(files)
  const dependencies = new Map()
  function imports(file) {
    if (dependencies.has(file)) return dependencies.get(file)
    const found = []
    dependencies.set(file, found)
    if (!existsSync(file)) return found
    for (const entry of ts.preProcessFile(readFileSync(file, 'utf8')).importedFiles) {
      if (!entry.fileName.startsWith('.')) continue
      const stem = path.posix.normalize(path.posix.join(path.posix.dirname(file), entry.fileName))
      // existsSync is true for a directory such as '../platform'; only a file resolves, so a directory import reaches its index.
      const resolved = [stem, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`].find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      if (resolved) found.push(resolved)
    }
    return found
  }
  function affected(file, seen = new Set()) {
    if (changed.has(file)) return true
    if (seen.has(file)) return false
    seen.add(file)
    return imports(file).some(dependency => affected(dependency, seen))
  }
  const selected = []
  const covered = new Set()
  for (const [name, project] of projects) {
    const roots = project.roots
    for (const root of roots) covered.add(root)
    const standalone = project.config === keyboardConfig
    const suites = [...scope.suites, ...(configuration?.suites ?? [])]
    if ((!standalone && (scope.allBrowsers || configuration?.allBrowsers || configuration?.projects.includes(name))) ||
        (standalone && scope.modal) ||
        suites.some(suite => name === `${suite}-chromium` || name === `${suite}-webkit`) ||
        [...roots].some(root => affected(root))) selected.push(name)
  }
  // Live/screenshot configs and the opt-in macOS window check have separate execution routes.
  const missing = files.filter(file => /^e2e\/[^/]+\.ts$/.test(file) &&
    file !== 'e2e/scroll-header-edge-window.ts' &&
    !/playwright\.|\.live\.ts$|screenshots\.ts$/.test(file) && existsSync(file) && !covered.has(file))
  if (missing.length) throw new Error(`No invariant project owns changed browser files: ${missing.join(', ')}`)
  return selected.sort()
}

function clearBrowserReports(groups) {
  for (const group of groups) {
    rmSync(group.report, { force: true })
    rmSync(`${group.report}.completion.json`, { force: true })
  }
}

// The deadline counts queueing and setup from the light run's start. It does not
// guarantee the feedback budget, which is measured from the last required light job.
// Keep below the browser job's timeout, which kills the run without a test report.
const FEEDBACK_DEADLINE_MS = 13 * 60_000

function runOptions(shard, lightStarted) {
  const options = {}
  if (shard !== undefined) {
    const [, current, total] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard) ?? []
    if (!current || Number(current) > Number(total)) throw new Error('Expected --shard=<current>/<total>')
    if (Number(total) > 1) options.shard = shard
  }
  if (lightStarted !== undefined) {
    options.deadline = Date.parse(lightStarted) + FEEDBACK_DEADLINE_MS
    if (!Number.isFinite(options.deadline)) throw new Error('Expected --light-started=<time>')
  }
  return options
}

export function runBrowserGroup(group, { stdio = 'inherit', env = process.env, timeout, shard, deadline } = {}) {
  clearBrowserReports([group])
  const complete = (result, deadlineReached) => writeFileSync(`${group.report}.completion.json`, `${JSON.stringify({ head: checkoutHead(), exitCode: result.status, signal: result.signal ?? null, error: result.error?.message ?? null, shard: shard ?? null, deadlineReached })}\n`)
  const remaining = deadline === undefined ? undefined : deadline - Date.now()
  if (remaining <= 0) {
    complete({ status: null }, true)
    return { status: 1 }
  }
  const limits = [...(shard ? [`--shard=${shard}`] : []), ...(remaining ? [`--global-timeout=${remaining}`] : [])]
  const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', group.config, '--retries=0', '--reporter=github,html,json', ...limits, ...group.projects.map(project => `--project=${project}`)], {
    stdio, timeout, encoding: 'utf8', env: { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: path.resolve(group.report), PLAYWRIGHT_HTML_OUTPUT_DIR: path.resolve(group.html), PLAYWRIGHT_HTML_OPEN: 'never' },
  })
  complete(result, result.status !== 0 && deadline !== undefined && Date.now() >= deadline)
  return result
}

export function runBrowserGroups(groups, options = {}) {
  clearBrowserReports(groups)
  if (!groups.some(group => group.config === invariantConfig) && groups.some(group => group.config === keyboardConfig)) {
    // The standalone dev server consumes SDK exports but does not build them.
    const build = spawnSync('npm', ['run', 'build:sdk'], { stdio: 'inherit', ...options })
    if (build.error) throw build.error
    if (build.status !== 0) return build.status ?? 1
  }
  let exitCode = 0
  for (const group of groups) {
    const result = runBrowserGroup(group, options)
    if (result.error) throw result.error
    if (result.status !== 0) exitCode = result.status ?? 1
  }
  return exitCode
}

async function main() {
  const option = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
  if (process.argv.includes('--discover')) {
    if (!option('output')) throw new Error('Expected --output=<discovery file>')
    writeFileSync(option('output'), `${JSON.stringify(readDiscovery())}\n`)
    return
  }
  const saved = option('plan')
  if (process.argv.includes('--run')) {
    if (!saved) throw new Error('Expected --plan=<saved selection>')
    const plan = JSON.parse(readFileSync(saved, 'utf8'))
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
    if (head.status !== 0 || plan.head !== head.stdout.trim() || plan.status !== 'complete' ||
        !Array.isArray(plan.projects) || !plan.projects.every(project => typeof project === 'string')) throw new Error('The saved selection is incomplete or belongs to another version')
    if (!plan.projects.length) return
    const groups = plan.runs
    if (!Array.isArray(groups) || groups.some(group => ![invariantConfig, keyboardConfig].includes(group.config) || !Array.isArray(group.projects) || !group.projects.length)) throw new Error('Missing saved execution metadata')
    process.exitCode = runBrowserGroups(groups, runOptions(option('shard'), option('light-started')))
    return
  }
  const files = readFileSync(0, 'utf8').split('\0').filter(Boolean)
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
  const plan = { status: 'incomplete', head: head.status === 0 ? head.stdout.trim() : null, mergeBase: process.env.PILOT_BASE ?? null, files, ...classify(files) }
  try {
    if (!plan.head) throw new Error('Could not identify the checkout version')
    if (process.argv.includes('--classify')) {
      plan.status = 'complete'
      console.log(`omemo=${plan.omemo}\nbrowser=${plan.browser}`)
    } else {
      const engine = option('engine')
      if (engine && !['chromium', 'webkit'].includes(engine)) throw new Error('Expected --engine=chromium or --engine=webkit')
      if (plan.configurationChanged) plan.configuration = await readConfigurationImpact()
      const projects = discoverProjects()
      const selected = await selectProjects(files, projects, plan.configuration)
      Object.assign(plan, executionPlan(selected, projects, engine))
      plan.status = 'complete'
      console.log(JSON.stringify(plan, null, 2))
    }
  } catch (error) {
    plan.error = error.message
    throw error
  } finally {
    if (option('output')) writeFileSync(option('output'), `${JSON.stringify(plan, null, 2)}\n`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
