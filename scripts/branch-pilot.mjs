import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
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
        /^(package(-lock)?\.json|tsconfig[^/]*\.json|patches\/|scripts\/branch-pilot|\.github\/workflows\/branch-pilot)/.test(file)) omemo = true
    if (file === 'e2e/playwright.e2e.config.ts') configurationChanged = true
    if (['e2e/harness/installGuard.ts', 'scripts/check-install-lock.mjs'].includes(file)) { allBrowsers = true; modal = true }
    if (['e2e/modal-keyboard.ts', 'e2e/playwright.modal-keyboard.config.ts'].includes(file)) modal = true
    if (file.startsWith('e2e/fixtures/media/')) suites.add('scroll-media-boxes')
    if (/^(scripts\/branch-pilot|\.github\/workflows\/branch-pilot)/.test(file)) suites.add('harness-navigate-room')
    if (!file.startsWith('apps/fluux/src/') || /\.test\.[cm]?[jt]sx?$/.test(file)) continue
    if (/navigat|useKeyboardShortcuts|useListKeyboardNav|Sidebar\.|ChatLayout\./i.test(file)) navigation.forEach(suite => suites.add(suite))
    if (/focus|useModalInput|ModalOverlay\.|AccountMenu\.|ContactSelector\.|useCloseOnEscape\./i.test(file)) focus.forEach(suite => suites.add(suite))
    if (/composer|MessageInput|useModalInput/i.test(file)) composer.forEach(suite => suites.add(suite))
    if (/ModalOverlay\.|useModalViewport\.|JoinRoomModal\.|RoomMembersModal\./.test(file)) modal = true
  }
  return { omemo, browser: allBrowsers || configurationChanged || modal || suites.size > 0 || files.some(file => file.startsWith('e2e/')), allBrowsers, configurationChanged, modal, suites: [...suites].sort() }
}

function discoverConfig(config, prefix = '') {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-list-'))
  try {
    const output = path.join(dir, 'list.json')
    const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', config, '--list', '--reporter=json'], {
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: output }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    })
    if (result.status !== 0) throw new Error(`Browser discovery failed: ${result.stderr}\n${result.stdout}`)
    const report = JSON.parse(readFileSync(output, 'utf8'))
    if (report.errors?.length) throw new Error(JSON.stringify(report.errors))
    const projects = new Map(report.config.projects.map(project => [project.name, new Set()]))
    function visit(suite) {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests) projects.get(test.projectName).add(`e2e/${spec.file}`)
      }
      for (const child of suite.suites ?? []) visit(child)
    }
    report.suites.forEach(visit)
    return new Map([...projects].map(([name, roots]) => [`${prefix}${name}`, roots]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function discoverProjects() {
  return new Map([
    ...discoverConfig('e2e/playwright.e2e.config.ts'),
    ...discoverConfig('e2e/playwright.modal-keyboard.config.ts', 'modal-keyboard-'),
  ])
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
      const resolved = [stem, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`].find(candidate => existsSync(candidate))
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
  for (const [name, roots] of projects) {
    for (const root of roots) covered.add(root)
    const standalone = name.startsWith('modal-keyboard-')
    const suites = [...scope.suites, ...(configuration?.suites ?? [])]
    if ((!standalone && (scope.allBrowsers || configuration?.allBrowsers || configuration?.projects.includes(name))) ||
        (standalone && scope.modal) ||
        suites.some(suite => name === `${suite}-chromium` || name === `${suite}-webkit`) ||
        [...roots].some(root => affected(root))) selected.push(name)
  }
  // Standalone live/screenshot configs are outside this Linux invariant pilot.
  const missing = files.filter(file => /^e2e\/[^/]+\.ts$/.test(file) && !/playwright\.|\.live\.ts$|screenshots\.ts$/.test(file) && existsSync(file) && !covered.has(file))
  if (missing.length) throw new Error(`No invariant project owns changed browser files: ${missing.join(', ')}`)
  return selected.sort()
}

async function main() {
  const option = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
  const saved = option('plan')
  if (process.argv.includes('--run')) {
    if (!saved) throw new Error('Expected --plan=<saved selection>')
    const plan = JSON.parse(readFileSync(saved, 'utf8'))
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
    if (head.status !== 0 || plan.head !== head.stdout.trim() || plan.status !== 'complete' ||
        !Array.isArray(plan.projects) || !plan.projects.every(project => typeof project === 'string')) throw new Error('The saved selection is incomplete or belongs to another version')
    if (!plan.projects.length) return
    const groups = [
      { config: 'e2e/playwright.e2e.config.ts', projects: plan.projects.filter(project => !project.startsWith('modal-keyboard-')), report: 'pilot-tests.json', html: 'e2e/playwright-report' },
      { config: 'e2e/playwright.modal-keyboard.config.ts', projects: plan.projects.filter(project => project.startsWith('modal-keyboard-')).map(project => project.slice('modal-keyboard-'.length)), report: 'pilot-modal-keyboard-tests.json', html: 'e2e/playwright-modal-keyboard-report' },
    ]
    if (!groups[0].projects.length && groups[1].projects.length) {
      // The standalone dev server consumes SDK exports but does not build them.
      const build = spawnSync('npm', ['run', 'build:sdk'], { stdio: 'inherit' })
      if (build.error) throw build.error
      if (build.status !== 0) { process.exitCode = build.status ?? 1; return }
    }
    for (const group of groups) {
      if (!group.projects.length) continue
      const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', group.config, '--retries=0', '--reporter=github,html,json', ...group.projects.map(project => `--project=${project}`)], {
        stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: path.resolve(group.report), PLAYWRIGHT_HTML_OUTPUT_DIR: path.resolve(group.html) },
      })
      if (result.error) throw result.error
      if (result.status !== 0) process.exitCode = result.status ?? 1
    }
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
      const selected = await selectProjects(files, undefined, plan.configuration)
      plan.projects = engine ? selected.filter(project => project.endsWith(`-${engine}`)) : selected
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
