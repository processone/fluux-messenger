import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { withExtensionsUnder } from '../../../apps/fluux/scripts/ios-extension-identifiers.mjs'
import { withGeneratedFilesPreserved } from '../../../apps/fluux/scripts/ios-generated-files.mjs'
import { ensureProjectCurrent } from '../../../apps/fluux/scripts/ios-project-freshness.mjs'

const app = fileURLToPath(new URL('../../../apps/fluux/', import.meta.url))
const regular = JSON.parse(readFileSync(`${app}src-tauri/tauri.ios.conf.json`, 'utf8'))
const demo = JSON.parse(readFileSync(`${app}src-tauri/tauri.ios-demo.conf.json`, 'utf8'))
demo.build.beforeBuildCommand = 'FLUUX_E2E_BUILD=1 npm run build && node ../../scripts/native-tests/ios-sidebar/instrument-demo.mjs'
const run = (command, args) => execFileSync(command, args, { cwd: app, stdio: 'inherit' })
const target = { arm64: 'aarch64-sim', x64: 'x86_64' }[process.arch]
if (process.platform !== 'darwin' || !target) throw new Error('An Xcode iOS Simulator host is required')
ensureProjectCurrent(app, run)
withGeneratedFilesPreserved(app, () => withExtensionsUnder(
  `${app}src-tauri/gen/apple/fluux.xcodeproj/project.pbxproj`, regular.identifier, demo.identifier, () =>
    run('npm', ['run', 'tauri', '--', 'ios', 'build', '--debug', '--target', target, '--no-sign', '--archive-only', '--ci', '--config', JSON.stringify(demo)]),
))
