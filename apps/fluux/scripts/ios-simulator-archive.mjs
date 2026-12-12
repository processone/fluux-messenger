import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withExtensionsUnder } from './ios-extension-identifiers.mjs'
import { withGeneratedFilesPreserved } from './ios-generated-files.mjs'
import { ensureProjectCurrent } from './ios-project-freshness.mjs'

const appDir = fileURLToPath(new URL('../', import.meta.url))
const config = name => JSON.parse(readFileSync(join(appDir, 'src-tauri', name), 'utf8'))

export function buildIosSimulatorArchive({ demo = false, demoBuildCommand } = {}) {
  const target = { arm64: 'aarch64-sim', x64: 'x86_64' }[process.arch]
  if (process.platform !== 'darwin' || !target) throw new Error('iOS builds require macOS and Xcode on a supported Mac architecture.')
  if (demoBuildCommand && !demo) throw new Error('The build command override is only available to the isolated demo.')
  const run = (command, args) => execFileSync(command, args, { cwd: appDir, stdio: 'inherit' })
  const regular = config('tauri.ios.conf.json')
  const variant = demo ? config('tauri.ios-demo.conf.json') : regular
  if (demoBuildCommand) variant.build.beforeBuildCommand = demoBuildCommand
  const args = ['ios', 'build', '--debug', '--target', target, '--no-sign', '--archive-only', '--ci']
  if (demo) args.push('--config', JSON.stringify(variant))
  ensureProjectCurrent(appDir, run)
  const project = join(appDir, 'src-tauri/gen/apple/fluux.xcodeproj/project.pbxproj')
  withGeneratedFilesPreserved(appDir, () => withExtensionsUnder(project, regular.identifier, variant.identifier,
    () => run('npm', ['exec', '--', 'tauri', ...args])))

  const applications = join(appDir, 'src-tauri/gen/apple/build/fluux_iOS.xcarchive/Products/Applications')
  const apps = readdirSync(applications).filter(name => name.endsWith('.app'))
  if (apps.length !== 1) throw new Error(`Expected one .app in ${applications}, found ${apps.length}.`)
  return { app: join(applications, apps[0]), identifier: variant.identifier }
}
