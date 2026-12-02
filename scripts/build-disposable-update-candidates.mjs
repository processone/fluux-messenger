import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { candidateSequence, configureCandidateRelease } from './disposable-update-candidates.mjs'
import { collectDisposablePackages, disposableMacRequirement } from './disposable-native-packages.mjs'
import { buildLegacyCandidate } from './disposable-legacy-candidate.mjs'

if (!['darwin', 'win32'].includes(process.platform)) throw new Error('Disposable native candidates require macOS or Windows')
for (const name of ['APPLE_CERTIFICATE', 'APPLE_SIGNING_IDENTITY', 'APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID', 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PATH', 'AZURE_CLIENT_SECRET']) {
  if (process.env[name]) throw new Error('Run only in a disposable runner without production signing inputs')
}
const root = process.cwd()
const identities = candidateSequence(JSON.parse(process.env.CANDIDATE_VERSIONS))
const output = resolve(process.env.CANDIDATE_OUTPUT)
if (existsSync(output)) throw new Error('Use a new candidate output directory; separate runs have separate updater keys')
const cli = resolve('node_modules/@tauri-apps/cli/tauri.js')
const originalConfig = readFileSync('apps/fluux/src-tauri/tauri.conf.json')
const originalIdentity = readFileSync('apps/fluux/desktop-release.json')
const originalCargo = readFileSync('apps/fluux/src-tauri/Cargo.toml')
const originalCargoLock = readFileSync('apps/fluux/src-tauri/Cargo.lock')
const identifier=JSON.parse(originalConfig).identifier
const disposableRequirement=disposableMacRequirement(identifier)
const run = (args, options = {}) => execFileSync(process.execPath, [cli, ...args], {cwd:resolve('apps/fluux'), stdio:'inherit', ...options})
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'fluux-update-key-'))
try {
  const key = join(scratch, 'candidate.key')
  run(['signer','generate','--ci','--password','','--write-keys',key], {stdio:'pipe'})
  const env = {...process.env, TAURI_SIGNING_PRIVATE_KEY:readFileSync(key,'utf8'), TAURI_SIGNING_PRIVATE_KEY_PASSWORD:''}
  const overlay = join(scratch, 'candidate.json')
  const publicKey=readFileSync(`${key}.pub`,'utf8').trim()
  writeFileSync(overlay,JSON.stringify({plugins:{updater:{pubkey:publicKey}},bundle:{createUpdaterArtifacts:true,macOS:{signingIdentity:'-',hardenedRuntime:false}}}))
  const source = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
  mkdirSync(output)
  writeFileSync(join(output,'updater-public-key.txt'),`${publicKey}\n`)
  if(process.env.CANDIDATE_BASELINE_COMMIT)buildLegacyCandidate({root,scratch,commit:process.env.CANDIDATE_BASELINE_COMMIT,bridgeVersion:identities[0].version,overlay,output,env,publicKey,identifier})
  for (const identity of identities) {
    configureCandidateRelease(root,identity,process.platform)
    rmSync(resolve('apps/fluux/src-tauri/target/release/bundle'),{recursive:true,force:true})
    run(['build','--config',overlay,'--bundles',process.platform === 'win32' ? 'msi,nsis' : 'app'],{env})
    const destination = join(output,identity.version)
    const artifacts=collectDisposablePackages({bundle:resolve('apps/fluux/src-tauri/target/release/bundle'),output:destination,version:identity.version,identifier,signer:resolve('scripts/sign-desktop-updater.mjs'),env})
    writeFileSync(join(destination,'provenance.json'),JSON.stringify({source,version:identity.version,packageVersion:process.platform === 'win32' ? identity.windows : identity.base,platform:process.platform,arch:process.arch,signing:'Disposable updater key; shared ad-hoc macOS requirement or unsigned Windows, not production signing',codeSigningRequirement:process.platform==='darwin'?disposableRequirement:null,signingPublicKeySha256:createHash('sha256').update(publicKey).digest('hex'),artifacts},null,2)+'\n')
  }
} finally {
  writeFileSync('apps/fluux/src-tauri/tauri.conf.json',originalConfig)
  writeFileSync('apps/fluux/desktop-release.json',originalIdentity)
  writeFileSync('apps/fluux/src-tauri/Cargo.toml',originalCargo)
  writeFileSync('apps/fluux/src-tauri/Cargo.lock',originalCargoLock)
  rmSync(scratch,{recursive:true,force:true})
}
