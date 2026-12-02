import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, readdirSync, copyFileSync, rmSync } from 'node:fs'
import { resolve, join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { configureDesktopRelease } from './desktop-release-identity.mjs'
import { releaseIdentity, compareVersions } from './update-channel-contract.mjs'

if (!['darwin', 'win32'].includes(process.platform)) throw new Error('Disposable native candidates require macOS or Windows')
for (const name of ['APPLE_CERTIFICATE', 'APPLE_SIGNING_IDENTITY', 'APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID', 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PATH', 'AZURE_CLIENT_SECRET']) {
  if (process.env[name]) throw new Error('Run only in a disposable runner without production signing inputs')
}
const root = process.cwd()
const versions = JSON.parse(process.env.CANDIDATE_VERSIONS)
if (!Array.isArray(versions) || versions.length !== 4) throw new Error('Expected bridge, two Betas and final')
const identities = versions.map(version => releaseIdentity(`v${version}`))
if (identities.map(i => i.kind).join(',') !== 'stable,beta,beta,stable') throw new Error('Expected bridge, two Betas and final')
for (let index = 1; index < identities.length; index++) {
  if (compareVersions(identities[index].version, identities[index - 1].version) <= 0) throw new Error('Candidate sequence must move forward')
}
if (identities[1].base !== identities[2].base || identities[2].base !== identities[3].base) throw new Error('Betas and final must share the same target version')
const output = resolve(process.env.CANDIDATE_OUTPUT)
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'fluux-update-key-'))
const cli = resolve('node_modules/@tauri-apps/cli/tauri.js')
const originalConfig = readFileSync('apps/fluux/src-tauri/tauri.conf.json')
const originalIdentity = readFileSync('apps/fluux/desktop-release.json')
const run = (args, options = {}) => execFileSync(process.execPath, [cli, ...args], {cwd:resolve('apps/fluux'), stdio:'inherit', ...options})
try {
  const key = join(scratch, 'candidate.key')
  run(['signer','generate','--ci','--password','','--write-keys',key], {stdio:'pipe'})
  const env = {...process.env, TAURI_SIGNING_PRIVATE_KEY:readFileSync(key,'utf8'), TAURI_SIGNING_PRIVATE_KEY_PASSWORD:''}
  const overlay = join(scratch, 'candidate.json')
  writeFileSync(overlay,JSON.stringify({plugins:{updater:{pubkey:readFileSync(`${key}.pub`,'utf8').trim()}},bundle:{createUpdaterArtifacts:true,macOS:{signingIdentity:'-'}}}))
  const source = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
  mkdirSync(output,{recursive:true})
  for (const identity of identities) {
    configureDesktopRelease(root,`v${identity.version}`,process.platform)
    rmSync(resolve('apps/fluux/src-tauri/target/release/bundle'),{recursive:true,force:true})
    run(['build','--config',overlay,'--bundles',process.platform === 'win32' ? 'msi,nsis' : 'app'],{env})
    const destination = join(output,identity.version)
    mkdirSync(destination,{recursive:true})
    const artifacts = []
    for (const family of process.platform === 'win32' ? ['msi','nsis'] : ['macos']) {
      const directory = resolve('apps/fluux/src-tauri/target/release/bundle',family)
      for (const name of readdirSync(directory).filter(name => /\.(app\.tar\.gz|msi|exe)$/.test(name))) {
        const artifact = join(directory,name)
        // Full semantic identity must authenticate the numeric installer version's payload.
        execFileSync(process.execPath,[resolve('scripts/sign-desktop-updater.mjs'),artifact],{env:{...env,RELEASE_TAG:`v${identity.version}`},stdio:'inherit'})
        for (const file of [artifact,`${artifact}.sig`]) copyFileSync(file,join(destination,basename(file)))
        artifacts.push({name,sha256:createHash('sha256').update(readFileSync(artifact)).digest('hex')})
      }
    }
    if (artifacts.length !== (process.platform === 'win32' ? 2 : 1)) throw new Error('Incomplete disposable candidate')
    writeFileSync(join(destination,'provenance.json'),JSON.stringify({source,version:identity.version,packageVersion:process.platform === 'win32' ? identity.windows : identity.base,platform:process.platform,arch:process.arch,signing:'Disposable updater key; ad-hoc macOS or unsigned Windows, not production signing',artifacts},null,2)+'\n')
  }
} finally {
  writeFileSync('apps/fluux/src-tauri/tauri.conf.json',originalConfig)
  writeFileSync('apps/fluux/desktop-release.json',originalIdentity)
  rmSync(scratch,{recursive:true,force:true})
}
