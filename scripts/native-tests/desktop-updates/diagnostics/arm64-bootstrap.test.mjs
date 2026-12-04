import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFile,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {
  CONTROL_IDENTIFIER,classifyPhase,controlApplication,injectConfiguration,interpret,ownedPids,parseStages,
  parseTestOutput,privateEnvironment,requireHostedArm64,runArm64Bootstrap,safeRecord,
} from './arm64-bootstrap.mjs'

// The recorded hosted runs kept no xctestrun or xcodebuild console text, so these fixtures follow
// Xcode's own formats for this project: plutil's JSON form of a format-2 xctestrun and XCTest's console lines.
const XCTESTRUN={
  __xctestrun_metadata__:{FormatVersion:2,ContainerInfo:{ContainerName:'DesktopUpdateProof',SchemeName:'DesktopUpdateProof'}},
  CodeCoverageBuildableInfos:[],
  TestConfigurations:[{Name:'Test Scheme Action',TestTargets:[{
    BlueprintName:'ProofUITests',BlueprintProviderName:'DesktopUpdateProof',BlueprintProviderRelativePath:'DesktopUpdateProof.xcodeproj',
    BundleIdentifiersForCrashReportEmphasis:['org.fluux.updater-proof-driver','org.fluux.updater-proof-driver.tests'],
    CommandLineArguments:[],DefaultTestExecutionTimeAllowance:600,
    DependentProductPaths:['__TESTROOT__/Debug/ProofDriver.app','__TESTROOT__/Debug/ProofUITests-Runner.app/Contents/PlugIns/ProofUITests.xctest'],
    EnvironmentVariables:{APP_DISTRIBUTOR_ID_OVERRIDE:'com.apple.AppStore',OS_ACTIVITY_DT_MODE:'YES',SQLITE_ENABLE_THREAD_ASSERTIONS:'1',TERM:'dumb'},
    IsUITestBundle:true,IsXCTRunnerHostedTestBundle:true,ProductModuleName:'ProofUITests',
    TestBundlePath:'__TESTHOST__/Contents/PlugIns/ProofUITests.xctest',TestHostBundleIdentifier:'org.fluux.updater-proof-driver.tests.xctrunner',
    TestHostPath:'__TESTROOT__/Debug/ProofUITests-Runner.app',TestingEnvironmentVariables:{},
    UITargetAppEnvironmentVariables:{APP_DISTRIBUTOR_ID_OVERRIDE:'com.apple.AppStore'},UITargetAppPath:'__TESTROOT__/Debug/ProofDriver.app',
  }]}],
  TestPlan:{IsDefault:true,Name:'DesktopUpdateProof'},
}
const CASE='-[ProofUITests.Arm64BootstrapUITests testBootstrap]'
const SUITE_START=`Test Suite 'All tests' started at 2026-12-03 10:41:07.512.\nTest Suite 'ProofUITests.xctest' started at 2026-12-03 10:41:07.513.\nTest Suite 'Arm64BootstrapUITests' started at 2026-12-03 10:41:07.513.\n`
const XCODEBUILD={
  passed:`${SUITE_START}Test Case '${CASE}' started.\nTest Case '${CASE}' passed (2.318 seconds).\n\t Executed 1 test, with 0 failures (0 unexpected) in 2.318 (2.319) seconds\n** TEST EXECUTE SUCCEEDED **\n`,
  crashed:`${SUITE_START}Test Case '${CASE}' started.\nTest Case '${CASE}' failed (1.204 seconds).\nFailing tests:\n\tArm64BootstrapUITests.testBootstrap()\n** TEST EXECUTE FAILED **\n`,
  token:code=>`${SUITE_START}Test Case '${CASE}' started.\n/Users/runner/work/_temp/fluux-diagnostic/arm64-bootstrap-source/arm64-bootstrap-ui-tests.swift:52: error: ${CASE} : failed - bootstrap-failure=${code}\nTest Case '${CASE}' failed (0.412 seconds).\n** TEST EXECUTE FAILED **\n`,
  parallel:`Test case '${CASE}' passed on 'My Mac - ProofUITests-Runner (4810)' (2.104 seconds)\n** TEST EXECUTE SUCCEEDED **\n`,
  neverBootstrapped:`Testing failed:\n\tProofUITests-Runner (4810) encountered an error (Early unexpected exit, operation never finished bootstrapping - no restart will be attempted.)\n** TEST EXECUTE FAILED **\n`,
}
// Real reading: hosted arm64 Actions runs 47050349744 and 47085909725 of the original journey both failed
// at driver readiness with xcodebuild exit code 65.
const RECORDED_ARM64_EXIT=65
const HOSTED_ARM64={env:{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'},platform:'darwin',arch:'arm64'}

test('Only a GitHub-hosted Apple Silicon runner passes the probe guard (contract: no accidental use on personal computers)',()=>{
  assert.doesNotThrow(()=>requireHostedArm64(HOSTED_ARM64))
  for(const host of [
    {...HOSTED_ARM64,env:{}},
    {...HOSTED_ARM64,env:{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'self-hosted'}},
    {...HOSTED_ARM64,arch:'x64'},
    {...HOSTED_ARM64,platform:'linux'},
  ])assert.throws(()=>requireHostedArm64(host),/GitHub-hosted Apple Silicon/)
})

test('Each phase keeps the original single-target FLUUX_PROOF_CONFIG injection without altering the shared run (goal: preserve the xctestrun environment injection)',()=>{
  const control=injectConfiguration(XCTESTRUN,'/private/control-config.json'),first=injectConfiguration(XCTESTRUN,'/private/first-config.json')
  assert.deepEqual(control.TestConfigurations[0].TestTargets[0].EnvironmentVariables,{APP_DISTRIBUTOR_ID_OVERRIDE:'com.apple.AppStore',OS_ACTIVITY_DT_MODE:'YES',SQLITE_ENABLE_THREAD_ASSERTIONS:'1',TERM:'dumb',FLUUX_PROOF_CONFIG:'/private/control-config.json'})
  assert.equal(first.TestConfigurations[0].TestTargets[0].EnvironmentVariables.FLUUX_PROOF_CONFIG,'/private/first-config.json')
  assert.equal(Object.hasOwn(XCTESTRUN.TestConfigurations[0].TestTargets[0].EnvironmentVariables,'FLUUX_PROOF_CONFIG'),false)
  const legacy={__xctestrun_metadata__:{FormatVersion:1},ProofUITests:{TestBundlePath:'__TESTHOST__/Contents/PlugIns/ProofUITests.xctest',UITargetAppPath:'__TESTROOT__/Debug/ProofDriver.app'}}
  assert.deepEqual(injectConfiguration(legacy,'/private/config.json').ProofUITests.EnvironmentVariables,{FLUUX_PROOF_CONFIG:'/private/config.json'})
  const twoTargets=structuredClone(XCTESTRUN)
  twoTargets.TestConfigurations[0].TestTargets.push(structuredClone(twoTargets.TestConfigurations[0].TestTargets[0]))
  assert.throws(()=>injectConfiguration(twoTargets,'/private/config.json'),/Unexpected native UI test targets/)
})

test('The positive control names only the driver built into this probe\'s products (goal: owned control bundle)',()=>{
  const products='/private/arm64-bootstrap-derived/Build/Products'
  assert.equal(controlApplication(XCTESTRUN,products),`${products}/Debug/ProofDriver.app`)
  for(const path of ['__TESTROOT__/../../Applications/ProofDriver.app','/Applications/ProofDriver.app','__TESTROOT__/Debug/Fluux Messenger.app']) {
    const run=structuredClone(XCTESTRUN)
    run.TestConfigurations[0].TestTargets[0].UITargetAppPath=path
    assert.throws(()=>controlApplication(run,products))
  }
})

test('Stage lines keep only fixed codes, bounded details and run offsets (goal: safe timestamped stages)',()=>{
  const startedAt=1796299996714,token='5f2c'.repeat(16)
  const text=[
    `test-entry ${startedAt+4100}`,`config-loaded ${startedAt+4105}`,`proxy-start ${startedAt+4106}`,`resolution ${startedAt+4110} 0`,
    `exchange-error ${startedAt+4200} -1004`,
    `${token} ${startedAt+4201}`,`test-entry ${startedAt+4300}`,`proxy-done ${startedAt+4301} 1`,`resolution ${startedAt+4302}`,
    `exchange-error ${startedAt+4303} 1000000`,`exchange-done ${startedAt+9_999_999}`,`test-entry 17962999967`,
  ].join('\n')+'\n'
  const parsed=parseStages(text,startedAt)
  assert.deepEqual(parsed.stages,[
    {stage:'test-entry',offsetMs:4100},{stage:'config-loaded',offsetMs:4105},{stage:'proxy-start',offsetMs:4106},
    {stage:'resolution',offsetMs:4110,detail:0},{stage:'exchange-error',offsetMs:4200,detail:-1004},
  ])
  assert.equal(parsed.invalid,7)
  assert.equal(JSON.stringify(parsed).includes(token),false)
})

test('xcodebuild output yields only the case state and an allowlisted failure token (goal: distinguish runner and configuration failures)',()=>{
  assert.deepEqual(parseTestOutput(XCODEBUILD.passed),{caseStarted:true,caseResult:'passed',token:'none'})
  assert.deepEqual(parseTestOutput(XCODEBUILD.crashed),{caseStarted:true,caseResult:'failed',token:'none'})
  assert.deepEqual(parseTestOutput(XCODEBUILD.token('config-invalid')),{caseStarted:true,caseResult:'failed',token:'config-invalid'})
  assert.deepEqual(parseTestOutput(XCODEBUILD.token('not-a-known-code')),{caseStarted:true,caseResult:'failed',token:'none'})
  assert.deepEqual(parseTestOutput(XCODEBUILD.parallel),{caseStarted:true,caseResult:'passed',token:'none'})
  assert.deepEqual(parseTestOutput(XCODEBUILD.neverBootstrapped),{caseStarted:false,caseResult:'none',token:'none'})
})

const stages=(...codes)=>codes.map((code,index)=>code==='resolution'?{stage:code,offsetMs:index,detail:0}:{stage:code,offsetMs:index})
const unconnected={exitCode:RECORDED_ARM64_EXIT,connected:false,finishAccepted:false,caseStarted:true,caseResult:'failed',token:'none'}

test('The recorded arm64 exit code 65 alone never selects a failure category (goal: no guessed exit-65 attribution)',()=>{
  assert.equal(classifyPhase({...unconnected,caseStarted:false,caseResult:'none',stages:[]}),'runner-failure')
  assert.equal(classifyPhase({...unconnected,token:'config-env-missing',stages:[]}),'configuration-failure')
  assert.equal(classifyPhase({...unconnected,token:'config-invalid',stages:stages('test-entry')}),'configuration-failure')
  assert.equal(classifyPhase({...unconnected,stages:stages('test-entry','config-loaded','proxy-start','resolution')}),'application-proxy-failure')
  assert.equal(classifyPhase({...unconnected,token:'exchange-failed',stages:stages('test-entry','config-loaded','proxy-start','resolution','proxy-done','exchange-start','exchange-error')}),'exchange-failure')
  assert.equal(classifyPhase({...unconnected,connected:true,stages:stages('test-entry','config-loaded','proxy-start','resolution','proxy-done','exchange-start','exchange-done')}),'finish-failure')
  assert.equal(classifyPhase({...unconnected,stages:[]}),'unlocated')
  assert.equal(classifyPhase({...unconnected,launchFailed:true,stages:[]}),'launch-failed')
})

test('Contradictory signals are reported as inconsistent rather than attributed (goal: real safe signals only)',()=>{
  const all=stages('test-entry','config-loaded','proxy-start','resolution','proxy-done','exchange-start','exchange-done','finish-acknowledged')
  assert.equal(classifyPhase({exitCode:0,connected:true,finishAccepted:true,caseStarted:true,caseResult:'passed',token:'none',stages:all}),'passed')
  assert.equal(classifyPhase({exitCode:0,connected:false,finishAccepted:false,caseStarted:true,caseResult:'passed',token:'none',stages:all}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,connected:true,stages:stages('test-entry','config-loaded')}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,token:'config-invalid',stages:stages('test-entry','config-loaded','proxy-start')}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,caseStarted:false,caseResult:'none',token:'exchange-failed',stages:[]}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,stagesRead:false,stages:[]}),'unlocated')
})

test('The interpretation compares both original-identifier phases with the owned control (goal: positive control comparison)',()=>{
  const phases=(first,control,after)=>[{phase:'original-first',category:first},{phase:'control',category:control},{phase:'original-after-control',category:after}]
  assert.equal(interpret(phases('passed','passed','passed')),'not-reproduced')
  assert.equal(interpret(phases('application-proxy-failure','passed','application-proxy-failure')),'original-specific')
  assert.equal(interpret(phases('application-proxy-failure','passed','passed')),'order-dependent')
  assert.equal(interpret(phases('runner-failure','runner-failure','runner-failure')),'control-failed')
  assert.equal(interpret(phases('application-proxy-failure','passed','exchange-failure')),'inconclusive')
  assert.equal(interpret(phases('inconsistent','passed','inconsistent')),'inconclusive')
  assert.equal(interpret(phases('passed','passed','runner-failure')),'inconclusive')
})

test('Records refuse anything outside the fixed event, field and value lists (goal: no raw logs, paths or token)',()=>{
  assert.deepEqual(safeRecord('arm64-bootstrap-phase',{phase:'control',category:'passed',exitCode:0,connected:true,resolvable:null}),{event:'arm64-bootstrap-phase',phase:'control',category:'passed',exitCode:0,connected:true})
  assert.throws(()=>safeRecord('xcodebuild-output',{}),/Unknown/)
  assert.throws(()=>safeRecord('arm64-bootstrap-phase',{phase:'control',stdout:'** TEST EXECUTE FAILED **'}),/Unsafe/)
  assert.throws(()=>safeRecord('arm64-bootstrap-phase',{category:'exit-65'}),/Unsafe/)
  assert.throws(()=>safeRecord('arm64-bootstrap-phase',{exitCode:'65'}),/Unsafe/)
  assert.throws(()=>safeRecord('arm64-bootstrap-stage',{phase:'/Users/runner/work/_temp/arm64-bootstrap-control-config.json'}),/Unsafe/)
  assert.throws(()=>safeRecord('arm64-bootstrap-point',{offsetMs:1.5}),/Unsafe/)
})

test('The process sweep selects only programs inside the private derived-data folder (contract: cleanup of owned work)',()=>{
  const derived='/Users/runner/work/_temp/fluux-diagnostic/arm64-bootstrap-derived'
  const listing=[
    '    1 /sbin/launchd',
    '  612 /usr/libexec/testmanagerd',
    ` 4810 ${derived}/Build/Products/Debug/ProofUITests-Runner.app/Contents/MacOS/ProofUITests-Runner`,
    ` 4811 ${derived}-copy/Build/Products/Debug/ProofDriver.app/Contents/MacOS/ProofDriver`,
    ' 4812 /Applications/Xcode_16.4.app/Contents/Developer/usr/bin/xcodebuild',
  ].join('\n')
  assert.deepEqual(ownedPids(listing,derived),[4810])
})

test('Child processes get the original private environment without credential-like variables (goal: no secret values)',()=>{
  const kept=privateEnvironment({PATH:'/usr/bin:/bin',HOME:'/Users/runner',RUNNER_TEMP:'/Users/runner/work/_temp',GITHUB_ACTIONS:'true',ACTIONS_RUNTIME_TOKEN:'x',GITHUB_TOKEN:'x',SSH_AUTH_SOCK:'/private/agent',GIT_CONFIG_COUNT:'1',ACTIONS_ID_TOKEN_REQUEST_URL:'x'})
  assert.deepEqual(Object.keys(kept).sort(),['GITHUB_ACTIONS','HOME','PATH','RUNNER_TEMP'])
})

// Stand-ins for xcodegen, plutil, ps and xcodebuild. The xcodebuild stand-in plays the Swift test against
// the real driver bridge from the reviewed source, so the probe's own wiring, races and cleanup run for real.
async function standInRun(runner) {
  const calls=[],tokens=[]
  const ok=(stdout='')=>({exitCode:0,signal:null,timedOut:false,stdout,stderr:''})
  const run=async(program,args,options)=>{
    calls.push({program,args:[...args],timeoutMs:options.timeoutMs,env:options.env})
    if(program==='xcodegen'){await mkdir(join(options.cwd,'DesktopUpdateProof.xcodeproj'));return ok()}
    if(program==='xcodebuild'&&args[0]==='build-for-testing') {
      const products=join(args[args.indexOf('-derivedDataPath')+1],'Build','Products'),app=join(products,'Debug','ProofDriver.app','Contents')
      await mkdir(app,{recursive:true})
      await writeFile(join(app,'Info.plist'),JSON.stringify({CFBundleIdentifier:CONTROL_IDENTIFIER}))
      await writeFile(join(products,'DesktopUpdateProof_DesktopUpdateProof_macosx15.5-arm64.xctestrun'),JSON.stringify(XCTESTRUN))
      return ok()
    }
    if(program==='/usr/bin/plutil') {
      if(args[0]==='-convert'&&args[1]==='json')return ok(await readFile(args[4],'utf8'))
      if(args[0]==='-convert'&&args[1]==='xml1')return ok()
      if(args[0]==='-extract')return ok(JSON.parse(await readFile(args[5],'utf8'))[args[1]]+'\n')
    }
    if(program==='/bin/ps')return ok('    1 /sbin/launchd\n  612 /usr/libexec/testmanagerd\n')
    if(program==='xcodebuild'&&args[0]==='test-without-building') {
      options.onStart?.({pid:4810})
      const description=JSON.parse(await readFile(args[args.indexOf('-xctestrun')+1],'utf8'))
      const configPath=description.TestConfigurations[0].TestTargets[0].EnvironmentVariables.FLUUX_PROOF_CONFIG
      const config=JSON.parse(await readFile(configPath,'utf8'))
      tokens.push(config.token)
      const stage=(code,detail)=>appendFile(`${configPath}.stages`,`${code} ${Date.now()}${detail===undefined?'':` ${detail}`}\n`)
      return runner({config,stage,results:XCODEBUILD})
    }
    throw new Error(`Unexpected stand-in program ${program}`)
  }
  return {run,calls,tokens}
}

// The Swift bootstrap's step order; a production identifier stops inside proxy construction as a crash would.
async function bootstrapRunner({config,stage,results}) {
  const production=config.identifier!==CONTROL_IDENTIFIER
  await stage('test-entry');await stage('config-loaded');await stage('proxy-start');await stage('resolution',production?0:1)
  if(production)return {exitCode:RECORDED_ARM64_EXIT,signal:null,timedOut:false,stdout:results.crashed,stderr:''}
  await stage('proxy-done');await stage('exchange-start')
  const headers={authorization:`Bearer ${config.token}`}
  const command=await(await fetch(`${config.endpoint}/driver/next`,{headers})).json()
  await stage('exchange-done')
  if(command.op!=='finish')return {exitCode:RECORDED_ARM64_EXIT,signal:null,timedOut:false,stdout:results.token('command-invalid'),stderr:''}
  const acknowledgement=await(await fetch(`${config.endpoint}/driver/result`,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({id:command.id,ok:true})})).json()
  if(acknowledgement.accepted===true)await stage('finish-acknowledged')
  return {exitCode:0,signal:null,timedOut:false,stdout:results.passed,stderr:''}
}

async function hostedProbe(t,runner) {
  const root=await mkdtemp(join(tmpdir(),'arm64-bootstrap-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const saved={platform:Object.getOwnPropertyDescriptor(process,'platform'),arch:Object.getOwnPropertyDescriptor(process,'arch'),env:{...process.env}}
  Object.defineProperty(process,'platform',{...saved.platform,value:'darwin'})
  Object.defineProperty(process,'arch',{...saved.arch,value:'arm64'})
  Object.assign(process.env,{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',ACTIONS_RUNTIME_TOKEN:'runtime-credential-marker'})
  t.after(()=>{
    Object.defineProperty(process,'platform',saved.platform);Object.defineProperty(process,'arch',saved.arch)
    for(const name of Object.keys(process.env))if(!Object.hasOwn(saved.env,name))delete process.env[name]
    Object.assign(process.env,saved.env)
  })
  const host=await standInRun(runner),records=[]
  // The reviewed source holding the original driver bridge and ProofDriver app is this repository.
  const sourceRoot=fileURLToPath(new URL('../../../../',import.meta.url))
  const summary=await runArm64Bootstrap({root,evidence:join(root,'unused-evidence'),sourceRoot,record:event=>{records.push(event)},run:host.run})
  return {root,summary,records,...host}
}

test('A full stand-in run locates the original-identifier failure against a passing control and leaves nothing private (goal: compare original proxy with owned control)',async t=>{
  const {root,summary,records,calls,tokens}=await hostedProbe(t,bootstrapRunner)
  assert.deepEqual(summary.prepare,{outcome:'ok'})
  assert.deepEqual(summary.phases.map(phase=>[phase.phase,phase.category,phase.resolvable,phase.connected,phase.exitCode]),[
    ['original-first','application-proxy-failure',false,false,RECORDED_ARM64_EXIT],
    ['control','passed',true,true,0],
    ['original-after-control','application-proxy-failure',false,false,RECORDED_ARM64_EXIT],
  ])
  assert.equal(summary.interpretation,'original-specific')
  assert.equal(summary.cleanup,'complete')
  assert.deepEqual(await readdir(root),[])
  const published=JSON.stringify({summary,records})
  assert.equal(tokens.length,3)
  for(const secret of [...tokens,root,'runtime-credential-marker'])assert.equal(published.includes(secret),false)
  assert.ok(calls.every(call=>Number.isFinite(call.timeoutMs)&&call.timeoutMs>0&&!Object.hasOwn(call.env,'ACTIONS_RUNTIME_TOKEN')))
  // The original hosted-runtime flags, with only this probe's private paths in place.
  const xcodebuild=calls.filter(call=>call.program==='xcodebuild').map(call=>call.args.filter(argument=>!argument.startsWith(root)))
  assert.deepEqual(xcodebuild,[
    ['build-for-testing','-project','-scheme','DesktopUpdateProof','-destination','platform=macOS','-derivedDataPath','CODE_SIGN_IDENTITY=-','DEVELOPMENT_TEAM='],
    ...Array(3).fill(['test-without-building','-xctestrun','-destination','platform=macOS','-resultBundlePath']),
  ])
})

test('A runner that ends with finish still pending is a finish failure, not a pass (goal: first authenticated connection is not success)',{timeout:20_000},async t=>{
  const {summary}=await hostedProbe(t,async({config,stage,results})=>{
    await stage('test-entry');await stage('config-loaded');await stage('proxy-start');await stage('resolution',1);await stage('proxy-done');await stage('exchange-start')
    await fetch(`${config.endpoint}/driver/next`,{headers:{authorization:`Bearer ${config.token}`}})
    await stage('exchange-done')
    return {exitCode:null,signal:'SIGKILL',timedOut:true,stdout:`${SUITE_START}Test Case '${CASE}' started.\n`,stderr:''}
  })
  assert.deepEqual(summary.phases.map(phase=>[phase.category,phase.connected,phase.finishAccepted,phase.timedOut,phase.signal]),Array(3).fill(['finish-failure',true,false,true,'SIGKILL']))
  assert.equal(summary.interpretation,'control-failed')
})
