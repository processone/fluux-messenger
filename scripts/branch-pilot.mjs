import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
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
  for (const file of files) {
    if (/^packages\/(omemo|omemo-plugin|fluux-sdk)\//.test(file) ||
        /^(package(-lock)?\.json|tsconfig[^/]*\.json|patches\/|scripts\/branch-pilot|\.github\/workflows\/branch-pilot)/.test(file)) omemo = true
    if (file === 'e2e/playwright.e2e.config.ts') allBrowsers = true
    if (/^(scripts\/branch-pilot|\.github\/workflows\/branch-pilot)/.test(file)) suites.add('harness-navigate-room')
    if (!file.startsWith('apps/fluux/src/') || /\.test\.[cm]?[jt]sx?$/.test(file)) continue
    if (/navigat|useKeyboardShortcuts|useListKeyboardNav|Sidebar\.|ChatLayout\./i.test(file)) navigation.forEach(suite => suites.add(suite))
    if (/focus|useModalInput|ModalOverlay\./i.test(file)) focus.forEach(suite => suites.add(suite))
    if (/composer|MessageInput|useModalInput/i.test(file)) composer.forEach(suite => suites.add(suite))
  }
  return { omemo, browser: allBrowsers || suites.size > 0 || files.some(file => file.startsWith('e2e/')), allBrowsers, suites: [...suites].sort() }
}

export function discoverProjects() {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-list-'))
  try {
    const output = path.join(dir, 'list.json')
    const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', 'e2e/playwright.e2e.config.ts', '--list', '--reporter=json'], {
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
    return projects
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function selectProjects(files, projects = discoverProjects()) {
  const scope = classify(files)
  if (!scope.browser) return []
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
    if (scope.allBrowsers || scope.suites.some(suite => name === `${suite}-chromium` || name === `${suite}-webkit`) || [...roots].some(root => affected(root))) selected.push(name)
  }
  // Standalone live/screenshot configs are outside this Linux invariant pilot.
  const missing = files.filter(file => /^e2e\/[^/]+\.ts$/.test(file) && !/playwright\.|\.live\.ts$|screenshots\.ts$/.test(file) && existsSync(file) && !covered.has(file))
  if (missing.length) throw new Error(`No invariant project owns changed browser files: ${missing.join(', ')}`)
  return selected.sort()
}

async function main() {
  const files = readFileSync(0, 'utf8').split('\0').filter(Boolean)
  if (process.argv.includes('--classify')) {
    const scope = classify(files)
    console.log(`omemo=${scope.omemo}\nbrowser=${scope.browser}`)
    return
  }
  const engine = process.argv.find(arg => arg.startsWith('--engine='))?.split('=')[1]
  if (engine && !['chromium', 'webkit'].includes(engine)) throw new Error('Expected --engine=chromium or --engine=webkit')
  const selected = await selectProjects(files)
  const projects = engine ? selected.filter(project => project.endsWith(`-${engine}`)) : selected
  console.log(JSON.stringify({ files, ...classify(files), projects }, null, 2))
  if (process.argv.includes('--run')) {
    if (!engine) throw new Error('Expected --engine=chromium or --engine=webkit')
    if (!projects.length) return
    const result = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', 'e2e/playwright.e2e.config.ts', '--retries=0', ...projects.map(project => `--project=${project}`)], { stdio: 'inherit' })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
