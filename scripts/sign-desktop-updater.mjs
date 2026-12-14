import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { releaseIdentity } from './update-channel-contract.mjs'

const identity = releaseIdentity(process.env.RELEASE_TAG)
const files = process.argv.slice(2)
if (!files.length) throw new Error('Expected Desktop updater artifacts')
for (const file of files) {
  if (!/\.(app\.tar\.gz|msi|exe)$/.test(file)) throw new Error('Unsupported updater artifact')
  // Native package versions differ from updater SemVer; bind the trusted comment to the latter.
  execFileSync(process.execPath, [resolve('node_modules/@tauri-apps/cli/tauri.js'), 'signer', 'sign', '--app-version', identity.version, resolve(file)], {stdio:'inherit'})
}
