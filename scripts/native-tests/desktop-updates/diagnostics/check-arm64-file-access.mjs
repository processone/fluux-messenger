import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {injectConfiguration,parseTestOutput} from './arm64-bootstrap.mjs'
import {processRunner,privateEnvironment} from './diagnostic-process.mjs'
import {selectRecord} from './run-diagnostic.mjs'

// Intent: separately authorized Mac validation must use the exact Swift operations/formatter,
// real missing/denied/successful files and actual path injection, not a copied writer.
export async function checkFileAccess({temp,receiptPath}) {
  if(process.platform!=='darwin'||process.arch!=='arm64'||process.geteuid()===0)throw new Error('Non-root Apple Silicon Mac with Swift required')
  const work=await mkdtemp(join(resolve(temp),'file-access-regression-'))
  const home=join(work,'home'),tmp=join(work,'tmp'),binary=join(work,'file-access-regression')
  const runner=processRunner({jobStartedAt:Date.now(),activeMs:300_000,restoreMs:310_000})
  const receipt={qualification:'unsigned-file-formatter-and-projection-only-no-xctest-bootstrap',complete:false,failed:true,compilerExitCode:null,fixtureExitCode:null,roundsRequested:10,rounds:[],privateCleanup:'held-unverified'}
  try {
    for(const directory of [home,tmp])await mkdir(directory,{mode:0o700})
    const environment={...privateEnvironment(process.env),HOME:home,TMPDIR:tmp}
    const helper=fileURLToPath(new URL('./arm64-file-access.swift',import.meta.url)),fixture=fileURLToPath(new URL('./arm64-file-access-regression.swift',import.meta.url))
    const compiled=await runner.run('/usr/bin/swiftc',['-parse-as-library','-j','2','-module-cache-path',join(work,'module-cache'),helper,fixture,'-o',binary],{cwd:work,env:environment,timeoutMs:120_000,capture:true})
    receipt.compilerExitCode=compiled.exitCode
    assert.equal(compiled.exitCode,0)
    assert.equal(compiled.timedOut,false)
    const names=['missing-stage','denied-stage','missing-config','denied-config','mismatch-stage']
    const checks=['successful-stage-without-truncation','successful-config-without-decoding','formatter-bounds-and-canaries']
    const testCase='-[ProofUITests.Arm64BootstrapUITests testBootstrap]'
    for(let round=1;round<=10;round++) {
      const root=join(work,`files-${round}`)
      await mkdir(root,{mode:0o700})
      const createdStage=join(root,'host-created.stages'),configuration=join(root,'private-path-canary-config')
      await writeFile(createdStage,'alternate-file-canary',{flag:'wx',mode:0o600})
      const description=injectConfiguration({ProofUITests:{TestBundlePath:'__TESTHOST__/Contents/PlugIns/ProofUITests.xctest'}},configuration,createdStage)
      const executed=await runner.run(binary,[root],{cwd:work,env:{...environment,...description.ProofUITests.EnvironmentVariables},timeoutMs:15_000,capture:true})
      receipt.fixtureExitCode=executed.exitCode
      assert.equal(executed.timedOut,false)
      const reading=JSON.parse(executed.stdout)
      if(executed.exitCode!==0||reading.complete!==true) {
        const gaps=['native-prerequisite-unavailable','denied-open-not-reproducible','file-access-regression-failed','native-fixture-operation-failed']
        receipt.gap=gaps.includes(reading.gap)?reading.gap:'unverified-native-fixture'
        throw new Error('Native fixture did not complete')
      }
      assert.deepEqual(reading.observations.map(row=>row.name),names)
      assert.deepEqual(reading.checks,checks)
      const projections=[]
      for(const {name,message} of reading.observations) {
        // Protocol scaffolding around a real Swift reading is not evidence that XCTest ran here.
        const text=`Test Case '${testCase}' started.\n/private/path-canary.swift:1: error: ${testCase} : failed - ${message}\nTest Case '${testCase}' failed (0.001 seconds).\n`
        const parsed=parseTestOutput(text)
        assert.ok(parsed.access)
        const selected=selectRecord('arm64-bootstrap',{event:'arm64-bootstrap-access',phase:'original-first',...parsed.access})
        for(const canary of [work,'private-path-canary','private-token-canary','path-canary.swift'])assert.equal(JSON.stringify(selected).includes(canary),false)
        if(name==='mismatch-stage')assert.equal(selected.pathMatches,'no')
        projections.push({nativeFixture:name,selected})
      }
      assert.equal(description.ProofUITests.EnvironmentVariables.FLUUX_PROOF_STAGE_FILE,createdStage)
      receipt.rounds.push({round,projections,checks})
    }
    receipt.complete=true
    receipt.failed=false
  } catch {
    receipt.failed=true
    receipt.complete=false
  } finally {
    await runner.stop()
    if(runner.unconfirmed||runner.pending!==0){receipt.privateCleanup='held-unverified';receipt.failed=true;receipt.complete=false}
    else try{await rm(work,{recursive:true,force:true});receipt.privateCleanup='complete'}catch{receipt.privateCleanup='failed';receipt.failed=true;receipt.complete=false}
    await writeFile(resolve(receiptPath),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',mode:0o600})
  }
  return receipt
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  if(process.argv.length!==4){console.error('Expected disposable temp parent and new receipt path');process.exitCode=1}
  else checkFileAccess({temp:process.argv[2],receiptPath:process.argv[3]}).then(receipt=>{process.exitCode=receipt.complete?0:1},()=>{console.error('File-access check failed before a safe receipt was kept');process.exitCode=1})
}
