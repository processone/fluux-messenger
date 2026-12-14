import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { candidateSequence } from './disposable-update-candidates.mjs'
import { verifyUpdaterSignature } from './update-channel-contract.mjs'

const sequence=['0.19.1','0.20.0-beta.2','0.20.0-beta.10','0.20.0-rc.1','0.20.0']

test('Native version qualification builds RCs within the forward bridge, two-Beta and final sequence',()=>{
  assert.deepEqual(candidateSequence(sequence).map(identity=>identity.version),sequence)
  for(const versions of [sequence.slice(1),[...sequence.slice(0,3),'0.20.0','0.20.0-rc.1'],['0.19.1','0.20.0-beta.10','0.20.0-beta.2','0.20.0'],['0.19.1','0.20.0-beta.2','0.20.0-beta.10','0.21.0']]) assert.throws(()=>candidateSequence(versions))
})

test('Native candidate recipes keep one updater key, matching Cargo versions and a shared disposable Mac requirement', {timeout:30000}, t=>{
  const root=mkdtempSync(join(tmpdir(),'fluux-candidate-builder-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const source=process.cwd()
  const original=new Map()
  for(const file of ['apps/fluux/src-tauri/tauri.conf.json','apps/fluux/src-tauri/Cargo.toml','apps/fluux/src-tauri/Cargo.lock','apps/fluux/desktop-release.json','apps/fluux/src-tauri/src/main.rs','apps/fluux/src-tauri/src/lib.rs','scripts/sign-desktop-updater.mjs','scripts/update-channel-contract.mjs']) {
    const destination=join(root,file)
    mkdirSync(dirname(destination),{recursive:true})
    copyFileSync(resolve(file),destination)
    original.set(file,readFileSync(destination))
  }
  symlinkSync(resolve('node_modules'),join(root,'node_modules'),process.platform==='win32' ? 'junction':'dir')
  const output=join(root,'candidates')
  const baselineSource='904de3b3e9b4c75c7c908efa3b67b8b9f21e2421'
  const baselineVersion='0.19.0'
  assert.equal(JSON.parse(execFileSync('git',['show',`${baselineSource}:apps/fluux/src-tauri/tauri.conf.json`],{encoding:'utf8'})).version,baselineVersion)
  const environment={...process.env,CANDIDATE_VERSIONS:JSON.stringify(sequence),CANDIDATE_OUTPUT:output,CANDIDATE_BASELINE_COMMIT:baselineSource,FLUUX_PACKAGER_SOURCE:source}
  for(const name of ['APPLE_CERTIFICATE','APPLE_SIGNING_IDENTITY','APPLE_ID','APPLE_PASSWORD','APPLE_TEAM_ID','TAURI_SIGNING_PRIVATE_KEY','TAURI_SIGNING_PRIVATE_KEY_PATH','AZURE_CLIENT_SECRET']) delete environment[name]
  // Windows preloads require file URLs; a fragment character exposes raw paths on every host.
  const preload=join(root,'packager #1.mjs')
  copyFileSync(resolve('scripts/native-tests/desktop-updates/packager-fixture.mjs'),preload)
  const arguments_=['--import',pathToFileURL(preload).href,resolve('scripts/build-disposable-update-candidates.mjs')]
  execFileSync(process.execPath,arguments_,{cwd:root,env:environment,stdio:'pipe'})
  const publicKey=readFileSync(join(output,'updater-public-key.txt'),'utf8').trim()
  const keys=new Set()
  const identifier=JSON.parse(original.get('apps/fluux/src-tauri/tauri.conf.json')).identifier
  const requirement=`=designated => identifier "${identifier}"`
  for(const {version,name} of [{version:baselineVersion,name:`legacy-${baselineVersion}`},...sequence.map(version=>({version,name:version}))]) {
    const directory=join(output,name)
    const archive=join(directory,'Fluux_Messenger.app.tar.gz')
    const bytes=readFileSync(archive)
    verifyUpdaterSignature(bytes,readFileSync(`${archive}.sig`,'utf8'),publicKey,version)
    const consumer=JSON.parse(execFileSync('tar',['-xOf',archive,'Fluux_Messenger.app/consumer.json'],{encoding:'utf8'}))
    assert.equal(consumer.cargoVersion,version===baselineVersion?baselineVersion:version==='0.19.1'?'0.19.1':'0.20.0')
    if(version===baselineVersion) {
      assert.notEqual(resolve(consumer.targetDirectory),resolve(root,'apps/fluux/src-tauri/target'),'Legacy plugin permission metadata must not enter the current build target')
      assert.deepEqual(consumer.installationCommands,['ci','run build:sdk'])
      const provenance=JSON.parse(readFileSync(join(directory,'provenance.json'),'utf8'))
      assert.equal(provenance.source,baselineSource)
      assert.equal(provenance.fixture,'recompiled-legacy-source')
    }
    if(version===sequence[0])assert.equal(consumer.previousTargetPresent,false,'Historical compilation must be discarded before the bridge build starts')
    assert.equal(consumer.configuration.version,consumer.cargoVersion)
    assert.equal(consumer.publicKey,publicKey)
    assert.equal(consumer.codeSigningRequirement,requirement)
    assert.equal(consumer.hardenedRuntime,false)
    keys.add(JSON.parse(readFileSync(join(directory,'provenance.json'),'utf8')).signingPublicKeySha256)
  }
  assert.equal(keys.size,1)
  for(const [file,bytes] of original) assert.deepEqual(readFileSync(join(root,file)),bytes,`${file} must be restored`)
  const before=readFileSync(join(output,'updater-public-key.txt'))
  const repeated=spawnSync(process.execPath,arguments_,{cwd:root,env:environment,encoding:'utf8'})
  assert.notEqual(repeated.status,0)
  assert.match(repeated.stderr,/new candidate output directory/)
  assert.deepEqual(readFileSync(join(output,'updater-public-key.txt')),before)
})
