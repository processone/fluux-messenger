import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseIdentity } from './update-channel-contract.mjs'

export function configureDesktopRelease(root, tag, platform) {
  const identity = releaseIdentity(tag)
  const file = resolve(root, 'apps/fluux/src-tauri/tauri.conf.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  config.version = platform === 'win32' ? identity.windows : identity.base
  config.bundle.macOS.bundleVersion = identity.base
  if (platform === 'win32') config.bundle.windows.wix.version = identity.windows
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
  writeFileSync(resolve(root, 'apps/fluux/desktop-release.json'), JSON.stringify({version: identity.version}, null, 2) + '\n')
  return identity
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  configureDesktopRelease(process.cwd(), process.argv[2], process.platform)
}
