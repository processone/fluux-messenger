import test from 'node:test'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {EventEmitter} from 'node:events'
import assert from 'node:assert/strict'
import {appendFile,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {
  CONTROL_IDENTIFIER,classifyPhase,controlApplication,injectConfiguration,interpret,ownedPids,parseStages,
  parseTestOutput,privateEnvironment,requireHostedArm64,runArm64Bootstrap,safeRecord,
} from './arm64-bootstrap.mjs'
import {selectSummary} from './run-diagnostic.mjs'
import {processRunner} from './diagnostic-process.mjs'
import {monitorOperation} from './windows-pre-services.mjs'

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
  automationTimeout:`${SUITE_START}Test Case '${CASE}' started.\n/Users/runner/work/_temp/fluux-diagnostic/arm64-bootstrap-source/arm64-bootstrap-ui-tests.swift:0: error: ${CASE} : Timed out while enabling automation mode.\nTest Case '${CASE}' failed (60.112 seconds).\n** TEST EXECUTE FAILED **\n`,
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
  const products=join(tmpdir(),'arm64-bootstrap-derived','Build','Products')
  assert.equal(controlApplication(XCTESTRUN,products),join(products,'Debug','ProofDriver.app'))
  for(const path of ['__TESTROOT__/../../Applications/ProofDriver.app','/Applications/ProofDriver.app','__TESTROOT__/Debug/Fluux Messenger.app']) {
    const run=structuredClone(XCTESTRUN)
    run.TestConfigurations[0].TestTargets[0].UITargetAppPath=path
    assert.throws(()=>controlApplication(run,products))
  }
})

test('Stage lines keep only fixed codes, bounded details and run offsets (goal: safe timestamped stages)',()=>{
  const startedAt=1796299996714,token='5f2c'.repeat(16)
  const text=[
    `test-entry ${startedAt+4100}`,`config-loaded ${startedAt+4105}`,`resolution ${startedAt+4106} 0`,`proxy-start ${startedAt+4110}`,
    `exchange-error ${startedAt+4200} -1004`,
    `${token} ${startedAt+4201}`,`test-entry ${startedAt+4300}`,`proxy-done ${startedAt+4301} 1`,`resolution ${startedAt+4302}`,
    `exchange-error ${startedAt+4303} 1000000`,`exchange-done ${startedAt+9_999_999}`,`test-entry 17962999967`,
  ].join('\n')+'\n'
  const parsed=parseStages(text,startedAt)
  assert.deepEqual(parsed.stages,[
    {stage:'test-entry',offsetMs:4100},{stage:'config-loaded',offsetMs:4105},{stage:'resolution',offsetMs:4106,detail:0},
    {stage:'proxy-start',offsetMs:4110},{stage:'exchange-error',offsetMs:4200,detail:-1004},
  ])
  assert.equal(parsed.invalid,7)
  assert.equal(JSON.stringify(parsed).includes(token),false)
})

test('xcodebuild output yields only the case state, an allowlisted failure token and a fixed runner signal (goal: distinguish runner and configuration failures)',()=>{
  const none={token:'none',runnerSignal:'none'}
  assert.deepEqual(parseTestOutput(XCODEBUILD.passed),{caseStarted:true,caseResult:'passed',...none})
  assert.deepEqual(parseTestOutput(XCODEBUILD.crashed),{caseStarted:true,caseResult:'failed',...none})
  assert.deepEqual(parseTestOutput(XCODEBUILD.token('config-invalid')),{caseStarted:true,caseResult:'failed',...none,token:'config-invalid'})
  assert.deepEqual(parseTestOutput(XCODEBUILD.token('not-a-known-code')),{caseStarted:true,caseResult:'failed',...none})
  assert.deepEqual(parseTestOutput(XCODEBUILD.parallel),{caseStarted:true,caseResult:'passed',...none})
  assert.deepEqual(parseTestOutput(XCODEBUILD.neverBootstrapped),{caseStarted:false,caseResult:'none',...none,runnerSignal:'never-bootstrapped'})
  assert.deepEqual(parseTestOutput(XCODEBUILD.automationTimeout),{caseStarted:true,caseResult:'failed',...none,runnerSignal:'automation-mode-timeout'})
})

const stages=(...codes)=>codes.map((code,index)=>code==='resolution'?{stage:code,offsetMs:index,detail:0}:{stage:code,offsetMs:index})
const unconnected={exitCode:RECORDED_ARM64_EXIT,connected:false,finishAccepted:false,caseStarted:true,caseResult:'failed',token:'none',runnerSignal:'none'}
const beforeCase={...unconnected,caseStarted:false,caseResult:'none'}
const toProxy=['test-entry','config-loaded','resolution','proxy-start','proxy-done']

test('The recorded arm64 exit code 65 alone never selects a failure category (goal: no guessed exit-65 attribution)',()=>{
  assert.equal(classifyPhase({...beforeCase,stages:[]}),'unlocated')
  assert.equal(classifyPhase({...beforeCase,runnerSignal:'never-bootstrapped',stages:[]}),'runner-failure')
  assert.equal(classifyPhase({...unconnected,runnerSignal:'automation-mode-timeout',stages:[]}),'runner-failure')
  assert.equal(classifyPhase({...unconnected,token:'config-env-missing',stages:[]}),'configuration-failure')
  assert.equal(classifyPhase({...unconnected,token:'config-invalid',stages:stages('test-entry')}),'configuration-failure')
  assert.equal(classifyPhase({...unconnected,stages:stages('test-entry','config-loaded','resolution')}),'unlocated')
  assert.equal(classifyPhase({...unconnected,stages:stages('test-entry','config-loaded','resolution','proxy-start')}),'application-proxy-failure')
  assert.equal(classifyPhase({...unconnected,token:'exchange-failed',stages:stages(...toProxy,'exchange-start','exchange-error')}),'exchange-failure')
  // The bridge accepted the request, but its answer never reached the test.
  assert.equal(classifyPhase({...unconnected,connected:true,stages:stages(...toProxy,'exchange-start')}),'exchange-failure')
  assert.equal(classifyPhase({...unconnected,connected:true,stages:stages(...toProxy,'exchange-start','exchange-done')}),'finish-failure')
  // Finish was accepted but its marker could not be written: the test's own token says so.
  assert.equal(classifyPhase({...unconnected,connected:true,finishAccepted:true,token:'stage-write-failed',stages:stages(...toProxy,'exchange-start','exchange-done')}),'unlocated')
  assert.equal(classifyPhase({...unconnected,stages:[]}),'unlocated')
  assert.equal(classifyPhase({...unconnected,launchFailed:true,stages:[]}),'launch-failed')
})

test('Contradictory signals are reported as inconsistent rather than attributed (goal: real safe signals only)',()=>{
  const all=stages(...toProxy,'exchange-start','exchange-done','finish-acknowledged')
  assert.equal(classifyPhase({exitCode:0,connected:true,finishAccepted:true,caseStarted:true,caseResult:'passed',token:'none',stages:all}),'passed')
  assert.equal(classifyPhase({exitCode:0,connected:false,finishAccepted:false,caseStarted:true,caseResult:'passed',token:'none',stages:all}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,connected:true,stages:stages('test-entry','config-loaded')}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,token:'config-invalid',stages:stages('test-entry','config-loaded','resolution')}),'inconsistent')
  assert.equal(classifyPhase({...beforeCase,token:'exchange-failed',stages:[]}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,runnerSignal:'never-bootstrapped',stages:[]}),'inconsistent')
  assert.equal(classifyPhase({...unconnected,stagesRead:false,stages:[]}),'unlocated')
})

test('The interpretation compares both original-identifier phases with the owned control only when that comparison is valid (goal: positive control comparison)',()=>{
  // resolvable as each phase reports it: the production identifier unresolved, the owned driver resolved.
  const phases=(first,control,after,resolvable=[false,true,false])=>[
    {phase:'original-first',category:first,resolvable:resolvable[0]},{phase:'control',category:control,resolvable:resolvable[1]},
    {phase:'original-after-control',category:after,resolvable:resolvable[2]},
  ]
  assert.equal(interpret(phases('passed','passed','passed')),'not-reproduced')
  assert.equal(interpret(phases('application-proxy-failure','passed','application-proxy-failure')),'original-specific')
  assert.equal(interpret(phases('application-proxy-failure','passed','passed')),'order-dependent')
  assert.equal(interpret(phases('runner-failure','passed','passed',[null,true,false])),'inconclusive')
  assert.equal(interpret(phases('runner-failure','runner-failure','runner-failure',[null,null,null])),'control-failed')
  assert.equal(interpret(phases('application-proxy-failure','passed','exchange-failure')),'inconclusive')
  assert.equal(interpret(phases('inconsistent','passed','inconsistent')),'inconclusive')
  assert.equal(interpret(phases('passed','passed','runner-failure',[false,true,null])),'inconclusive')
  assert.equal(interpret(phases('application-proxy-failure','inconsistent','application-proxy-failure',[false,null,false])),'inconclusive')
  assert.equal(interpret(phases('application-proxy-failure','launch-failed','application-proxy-failure',[false,null,false])),'inconclusive')
  assert.equal(interpret(phases('runner-failure','passed','runner-failure',[null,true,null])),'inconclusive')
  assert.equal(interpret(phases('passed','passed','passed',[true,true,true])),'inconclusive')
  assert.equal(interpret(phases('application-proxy-failure','passed','application-proxy-failure',[false,false,false])),'inconclusive')
  assert.equal(interpret(phases('application-proxy-failure','passed','application-proxy-failure').slice(0,1)),'inconclusive')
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

test('The process sweep selects only programs inside the private derived-data folder, from a listing that shows this process (contract: cleanup of owned work)',()=>{
  const derived='/Users/runner/work/_temp/fluux-diagnostic/arm64-bootstrap-derived',self=2207
  const rows=[
    '    1 /sbin/launchd',
    '  612 /usr/libexec/testmanagerd',
    ' 2207 /Users/runner/hostedtoolcache/node/22.21.1/arm64/bin/node',
    ` 4810 ${derived}/Build/Products/Debug/ProofUITests-Runner.app/Contents/MacOS/ProofUITests-Runner`,
    ` 4811 ${derived}-copy/Build/Products/Debug/ProofDriver.app/Contents/MacOS/ProofDriver`,
    ' 4812 /Applications/Xcode_16.4.app/Contents/Developer/usr/bin/xcodebuild',
  ]
  assert.deepEqual(ownedPids(rows.join('\n'),derived,self),[4810])
  // An empty, cut or name-only listing proves nothing about what is still running.
  assert.throws(()=>ownedPids('',derived,self),/Unverified process listing/)
  assert.throws(()=>ownedPids(rows.filter(row=>!row.startsWith(' 2207')).join('\n'),derived,self),/Unverified process listing/)
  assert.throws(()=>ownedPids(' 2207 node\n 4810 ProofUITests-Runner\n',derived,self),/Unverified process listing/)
})

test('Child processes get the original private environment without credential-like variables (goal: no secret values)',()=>{
  const kept=privateEnvironment({PATH:'/usr/bin:/bin',HOME:'/Users/runner',RUNNER_TEMP:'/Users/runner/work/_temp',GITHUB_ACTIONS:'true',ACTIONS_RUNTIME_TOKEN:'x',GITHUB_TOKEN:'x',SSH_AUTH_SOCK:'/private/agent',GIT_CONFIG_COUNT:'1',ACTIONS_ID_TOKEN_REQUEST_URL:'x'})
  assert.deepEqual(Object.keys(kept).sort(),['GITHUB_ACTIONS','HOME','PATH','RUNNER_TEMP'])
})

// Stand-ins for xcodegen, plutil, ps and xcodebuild. The xcodebuild stand-in plays the Swift test against
// the real driver bridge from the reviewed source, so the probe's own wiring, races and cleanup run for real.
// failures picks a phase's plist conversion or a process sweep to fail, by its order among those calls.
async function standInRun(runner,{records,failures={}}) {
  const calls=[],tokens=[],count={xml1:0,ps:0}
  const ok=(stdout='')=>({exitCode:0,signal:null,timedOut:false,stdout,stderr:''})
  const listing=`    1 /sbin/launchd\n  612 /usr/libexec/testmanagerd\n ${process.pid} /usr/local/bin/node\n`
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
      if(args[0]==='-convert'&&args[1]==='xml1')return failures.xml1?.[count.xml1++]??ok()
      if(args[0]==='-extract')return ok(JSON.parse(await readFile(args[5],'utf8'))[args[1]]+'\n')
    }
    if(program==='/bin/ps')return failures.ps?.[count.ps++]??ok(listing)
    if(program==='xcodebuild'&&args[0]==='test-without-building') {
      if(failures.launch)return failures.launch
      options.onStart?.({pid:4810})
      const description=JSON.parse(await readFile(args[args.indexOf('-xctestrun')+1],'utf8'))
      const configPath=description.TestConfigurations[0].TestTargets[0].EnvironmentVariables.FLUUX_PROOF_CONFIG
      const config=JSON.parse(await readFile(configPath,'utf8'))
      tokens.push(config.token)
      const stage=(code,detail)=>appendFile(`${configPath}.stages`,`${code} ${Date.now()}${detail===undefined?'':` ${detail}`}\n`)
      return runner({config,stage,results:XCODEBUILD,records})
    }
    throw new Error(`Unexpected stand-in program ${program}`)
  }
  return {run,calls,tokens}
}

// The Swift bootstrap's step order; a production identifier stops inside proxy construction as a crash would.
async function bootstrapRunner({config,stage,results}) {
  const production=config.identifier!==CONTROL_IDENTIFIER
  await stage('test-entry');await stage('config-loaded');await stage('resolution',production?0:1);await stage('proxy-start')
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

async function hostedProbe(t,runner,failures,admit=()=>true) {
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
  const records=[],host=await standInRun(runner,{records,failures})
  // The reviewed source holding the original driver bridge and ProofDriver app is this repository.
  const sourceRoot=fileURLToPath(new URL('../../../../',import.meta.url))
  const summary=await runArm64Bootstrap({root,evidence:join(root,'unused-evidence'),sourceRoot,record:event=>{records.push(event)},run:host.run,admit})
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
  assert.ok(summary.phases.every(phase=>phase.setup==='ok'&&phase.processesCleared&&phase.ownedProcesses===0))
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

test('A runner that ends with finish still pending is a finish failure, recorded as far as it got before it ended (goal: first authenticated connection is not success)',{timeout:20_000},async t=>{
  const seenBeforeExit=[]
  const {summary}=await hostedProbe(t,async({config,stage,records})=>{
    await stage('test-entry');await stage('config-loaded');await stage('resolution',1);await stage('proxy-start');await stage('proxy-done');await stage('exchange-start')
    await fetch(`${config.endpoint}/driver/next`,{headers:{authorization:`Bearer ${config.token}`}})
    await stage('exchange-done')
    // What the journal already holds while this runner is still alive, as a parent deadline would find it.
    const points=records.filter(record=>record.event==='arm64-bootstrap-point')
    seenBeforeExit.push(points.slice(points.findLastIndex(record=>record.point==='begin')).map(record=>record.point))
    return {exitCode:null,signal:'SIGKILL',timedOut:true,stdout:`${SUITE_START}Test Case '${CASE}' started.\n`,stderr:''}
  })
  assert.deepEqual(summary.phases.map(phase=>[phase.category,phase.connected,phase.finishAccepted,phase.timedOut,phase.signal]),Array(3).fill(['finish-failure',true,false,true,'SIGKILL']))
  assert.equal(summary.interpretation,'control-failed')
  assert.deepEqual(seenBeforeExit,Array(3).fill(['begin','spawned','connected']))
})

test('A phase whose setup fails keeps its fixed outcome and exit code, and the run still returns its summary (goal: safe counts and stages only)',async t=>{
  const {summary,records}=await hostedProbe(t,bootstrapRunner,{xml1:[
    {exitCode:null,signal:'SIGKILL',timedOut:true,stdout:'',stderr:'private plist text'},
    {exitCode:1,signal:null,timedOut:false,stdout:'',stderr:'private plist text'},
  ]})
  assert.deepEqual(summary.phases.map(phase=>[phase.phase,phase.category,phase.setup,phase.setupExitCode]),[
    ['original-first','launch-failed','timed-out',null],
    ['control','launch-failed','failed',1],
    ['original-after-control','application-proxy-failure','ok',null],
  ])
  assert.equal(summary.interpretation,'inconclusive')
  assert.equal(summary.cleanup,'complete')
  assert.equal(JSON.stringify({summary,records}).includes('private plist text'),false)
})

test('A process sweep that cannot be verified stops the comparison and keeps cleanup failed after a later sweep succeeds (goal: every operation has cleanup)',async t=>{
  const timedOut={exitCode:null,signal:'SIGKILL',timedOut:true,stdout:'',stderr:''}
  const {root,summary,records,calls}=await hostedProbe(t,bootstrapRunner,{ps:[timedOut]})
  assert.deepEqual(summary.phases.map(phase=>[phase.phase,phase.category,phase.processesCleared,phase.ownedProcesses]),[
    ['original-first','application-proxy-failure',false,null],
  ])
  assert.equal(calls.filter(call=>call.args[0]==='test-without-building').length,1)
  assert.equal(calls.at(-1).program,'/bin/ps')
  assert.equal(summary.ownedProcesses,0)
  assert.equal(summary.interpretation,'inconclusive')
  assert.equal(summary.cleanup,'failed')
  assert.equal(summary.privateCleanup,'held-live-child')
  assert.deepEqual(records.at(-1),{event:'arm64-bootstrap-result',interpretation:'inconclusive',cleanup:'failed',ownedProcesses:0})
  const held=await readdir(root)
  assert.ok(held.includes('arm64-bootstrap-source'))
  assert.ok(held.includes('arm64-bootstrap-derived'))
  assert.ok(held.includes('arm64-bootstrap-original-first-config.json'))
})

test('a completed sweep cannot admit another phase after the active job cutoff',async t=>{
  let requests=0
  const {summary,calls}=await hostedProbe(t,bootstrapRunner,undefined,()=>requests++===0)
  assert.equal(requests,2)
  assert.equal(calls.filter(call=>call.program==='xcodebuild'&&call.args[0]==='test-without-building').length,1)
  assert.equal(summary.phases.length,1)
  assert.equal(summary.interpretation,'inconclusive')
  assert.equal(summary.cleanup,'complete')
})

// Intent: the owned-process guarantee includes the direct child, not only the derived-directory sweep.
test('an unreported direct-child exit stops comparison and retains staging despite a clear sweep',async t=>{
  const {root,summary,calls}=await hostedProbe(t,async context=>({...await bootstrapRunner(context),exitCode:null,signal:null,timedOut:true}))
  assert.equal(summary.phases.length,1)
  assert.equal(calls.filter(call=>call.program==='xcodebuild'&&call.args[0]==='test-without-building').length,1)
  assert.equal(summary.phases[0].ownedProcesses,0)
  assert.equal(summary.phases[0].processesCleared,false)
  assert.equal(summary.cleanup,'failed')
  assert.equal(summary.privateCleanup,'held-live-child')
  assert.ok((await readdir(join(root,'arm64-bootstrap-source'))).includes('ProofDriver.swift'))
})

// Intent: termination deadlines cannot supply the affirmative exit facts required for completion.
test('a final phase without an exit report emits no exit milestone and stays partial',async t=>{
  let phases=0
  const {summary,records}=await hostedProbe(t,async context=>{
    const result=await bootstrapRunner(context)
    return ++phases===3?{...result,exitCode:null,signal:null,timedOut:true}:result
  })
  assert.equal(summary.phases.length,3)
  const final=summary.phases.at(-1),points=records.filter(record=>record.event==='arm64-bootstrap-point'&&record.phase===final.phase)
  assert.equal(points.some(record=>record.point==='exited'),false)
  assert.equal(points.some(record=>record.point==='termination-unconfirmed'),true)
  assert.equal(final.offsetsMs.exited,null)
  assert.equal(summary.cleanup,'failed')
  assert.equal(selectSummary('arm64-bootstrap',summary).execution,'partial')
})

test('a reported launch failure records no spawned or exited milestone and stays not-started',async t=>{
  const {summary,records}=await hostedProbe(t,bootstrapRunner,{launch:{exitCode:null,signal:null,timedOut:false,launchFailed:true,stdout:'',stderr:''}})
  const points=records.filter(record=>record.event==='arm64-bootstrap-point')
  assert.equal(points.filter(record=>record.point==='launch-failed').length,3)
  assert.equal(points.some(record=>['spawned','exited'].includes(record.point)),false)
  assert.ok(summary.phases.every(phase=>phase.offsetsMs.exited===null))
  assert.equal(summary.cleanup,'complete')
  assert.equal(selectSummary('arm64-bootstrap',summary).execution,'not-started')
})

test('supervisor rejection after spawn remains an unconfirmed termination rather than an exit',async t=>{
  const {summary,records}=await hostedProbe(t,async()=>{throw new Error('stand-in supervisor rejection')})
  assert.equal(summary.phases.length,1)
  const points=records.filter(record=>record.event==='arm64-bootstrap-point')
  assert.equal(points.some(record=>record.point==='exited'),false)
  assert.equal(points.some(record=>record.point==='termination-unconfirmed'),true)
  assert.equal(summary.phases[0].offsetsMs.exited,null)
  assert.equal(summary.phases[0].launchFailed,false)
  assert.equal(summary.cleanup,'failed')
  assert.equal(selectSummary('arm64-bootstrap',summary).execution,'partial')
})

// Intent: the supervisor's returned post-spawn error must retain real exit and stage evidence in both callers.
test('actual Node post-spawn errors remain observed terminations in Mac and Windows callers',async t=>{
  const spawn=childProcess.spawn,runner=processRunner({jobStartedAt:Date.now()}),errors=[]
  let controller
  childProcess.spawn=(program,args,options)=>{
    const child=spawn(program,args,{...options,...(controller?{signal:controller.signal}:{})})
    child.on('error',error=>errors.push(error.code))
    return child
  }
  syncBuiltinESMExports()
  const abortAfterSpawn=(program,args,options)=>{
    controller=new AbortController()
    return runner.run(program,args,{...options,onStart:info=>{options.onStart?.(info);controller.abort()}})
  }
  try {
    let phases=0,returned
    const {root,summary,records}=await hostedProbe(t,async context=>{
      const modeled=await bootstrapRunner(context)
      if(++phases!==3)return modeled
      returned=await abortAfterSpawn(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:2000})
      return {...returned,stdout:modeled.stdout,stderr:modeled.stderr}
    })
    assert.deepEqual(errors,['ABORT_ERR'])
    assert.equal(returned.launchFailed,false)
    assert.ok(Number.isSafeInteger(returned.exitCode)||typeof returned.signal==='string')
    assert.equal(runner.unconfirmed,false)
    const final=summary.phases.at(-1)
    assert.equal(final.launchFailed,false)
    assert.equal(final.stagesRead,true)
    assert.ok(final.stages.some(stage=>stage.stage==='resolution'))
    assert.ok(records.some(record=>record.event==='arm64-bootstrap-point'&&record.phase===final.phase&&record.point==='exited'))
    assert.equal(selectSummary('arm64-bootstrap',summary).execution,'complete')
    const inspected=await monitorOperation({run:abortAfterSpawn,record:async()=>{},operation:'inspect',program:process.execPath,args:['-e','setInterval(()=>{},1000)'],timeoutMs:2000})
    assert.equal(inspected.launchFailed,false)
    assert.equal(inspected.childGone,true)
    assert.equal(selectSummary('windows-pre-services',{finding:'inspect-failed',restoration:'not-applicable',privateCleanup:'complete',journal:'complete',inspect:{...inspected,outcome:'failed'},stopped:null}).execution,'complete')
    controller=undefined
    const missing=await runner.run(join(root,'never-built-executable'),[],{timeoutMs:2000})
    assert.equal(missing.launchFailed,true)
    assert.equal(missing.exitCode,null)
    assert.equal(runner.unconfirmed,false)
    assert.deepEqual(errors,['ABORT_ERR','ABORT_ERR','ENOENT'])
  } finally {
    await runner.stop()
    childProcess.spawn=spawn
    syncBuiltinESMExports()
  }
})

// Intent: descriptor-exhaustion nonstarts must reach a safe result before the diagnostic writes its receipt.
test('descriptor-exhaustion nonstarts without streams settle only on their asynchronous error',async()=>{
  const spawn=childProcess.spawn
  try {
    for(const code of ['EMFILE','ENFILE']) {
      let delivered,emitting=false
      const unprotectedReads=[],delivery=new Promise(resolve=>{delivered=resolve})
      childProcess.spawn=()=>{
        const child=new EventEmitter()
        for(const name of ['stdout','stderr'])Object.defineProperty(child,name,{get(){
          if(!emitting&&child.listenerCount('error')===0)unprotectedReads.push(name)
          return undefined
        }})
        process.nextTick(()=>{
          emitting=true
          const handled=child.listenerCount('error')>0
          delivered(handled)
          // Observe the missing listener without crashing the test process on the deliberate regression.
          if(handled)child.emit('error',Object.assign(new Error('spawn resource unavailable'),{code}))
        })
        return child
      }
      syncBuiltinESMExports()
      const runner=processRunner({jobStartedAt:Date.now()});let started=false
      try {
        const outcome=runner.run(process.execPath,[],{timeoutMs:2000,capture:true,onStart:()=>{started=true}})
        const [first,result,handled]=await Promise.all([
          Promise.race([delivery.then(()=>'error'),outcome.then(()=>'settled')]),outcome,delivery,
        ])
        assert.equal(handled,true,code)
        assert.deepEqual(unprotectedReads,[],code)
        assert.equal(first,'error',code)
        assert.deepEqual(result,{exitCode:null,signal:null,timedOut:false,launchFailed:true,overflow:false,stdout:'',stderr:''})
        assert.equal(started,false)
        assert.equal(runner.pending,0)
        assert.equal(runner.unconfirmed,false)
      } finally {await runner.stop()}
    }
  } finally {childProcess.spawn=spawn;syncBuiltinESMExports()}
})
