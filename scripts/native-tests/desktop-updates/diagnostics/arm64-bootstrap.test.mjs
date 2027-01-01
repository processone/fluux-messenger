import test from 'node:test'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {EventEmitter} from 'node:events'
import assert from 'node:assert/strict'
import fsPromises,{appendFile,mkdir,mkdtemp,readFile,readdir,rename,rm,symlink,writeFile} from 'node:fs/promises'
import {basename,dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {
  CONTROL_IDENTIFIER,TIMEOUTS,classifyPhase,controlApplication,injectConfiguration,interpret,ownedPids,parseStages,
  parseTestOutput,privateEnvironment,requireHostedArm64,runArm64Bootstrap,safeRecord,
} from './arm64-bootstrap.mjs'
import {executeDiagnostic,selectRecord,selectSummary} from './run-diagnostic.mjs'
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
// The shape of a real macOS ps -axo pid=,comm= reading with Node started by name, as the workflow starts it:
// Node shows no path, while the listing's own ps, started by path, shows /bin/ps.
const LISTER_PID=5120
const LISTING_HEAD=`    1 /sbin/launchd\n  612 /usr/libexec/testmanagerd\n 2207 node\n ${LISTER_PID} /bin/ps\n`

test('Only a GitHub-hosted Apple Silicon runner passes the probe guard (contract: no accidental use on personal computers)',()=>{
  assert.doesNotThrow(()=>requireHostedArm64(HOSTED_ARM64))
  for(const host of [
    {...HOSTED_ARM64,env:{}},
    {...HOSTED_ARM64,env:{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'self-hosted'}},
    {...HOSTED_ARM64,arch:'x64'},
    {...HOSTED_ARM64,platform:'linux'},
  ])assert.throws(()=>requireHostedArm64(host),/GitHub-hosted Apple Silicon/)
})

test('Each phase preserves configuration injection and adds its own stage-path comparison without mutating the shared run (intent: diagnose the observed stage-file access failure)',()=>{
  const control=injectConfiguration(XCTESTRUN,'/private/control-config.json','/private/control-config.json.stages'),first=injectConfiguration(XCTESTRUN,'/private/first-config.json','/private/host-created.stages')
  assert.deepEqual(control.TestConfigurations[0].TestTargets[0].EnvironmentVariables,{APP_DISTRIBUTOR_ID_OVERRIDE:'com.apple.AppStore',OS_ACTIVITY_DT_MODE:'YES',SQLITE_ENABLE_THREAD_ASSERTIONS:'1',TERM:'dumb',FLUUX_PROOF_CONFIG:'/private/control-config.json',FLUUX_PROOF_STAGE_FILE:'/private/control-config.json.stages'})
  assert.equal(first.TestConfigurations[0].TestTargets[0].EnvironmentVariables.FLUUX_PROOF_CONFIG,'/private/first-config.json')
  assert.equal(first.TestConfigurations[0].TestTargets[0].EnvironmentVariables.FLUUX_PROOF_STAGE_FILE,'/private/host-created.stages')
  assert.throws(()=>injectConfiguration(XCTESTRUN,'/private/first-config.json'),/Created stage path required/)
  assert.equal(Object.hasOwn(XCTESTRUN.TestConfigurations[0].TestTargets[0].EnvironmentVariables,'FLUUX_PROOF_CONFIG'),false)
  assert.equal(Object.hasOwn(XCTESTRUN.TestConfigurations[0].TestTargets[0].EnvironmentVariables,'FLUUX_PROOF_STAGE_FILE'),false)
  const legacy={__xctestrun_metadata__:{FormatVersion:1},ProofUITests:{TestBundlePath:'__TESTHOST__/Contents/PlugIns/ProofUITests.xctest',UITargetAppPath:'__TESTROOT__/Debug/ProofDriver.app'}}
  assert.deepEqual(injectConfiguration(legacy,'/private/config.json','/private/config.json.stages').ProofUITests.EnvironmentVariables,{FLUUX_PROOF_CONFIG:'/private/config.json',FLUUX_PROOF_STAGE_FILE:'/private/config.json.stages'})
  const twoTargets=structuredClone(XCTESTRUN)
  twoTargets.TestConfigurations[0].TestTargets.push(structuredClone(twoTargets.TestConfigurations[0].TestTargets[0]))
  assert.throws(()=>injectConfiguration(twoTargets,'/private/config.json','/private/config.json.stages'),/Unexpected native UI test targets/)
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

test('The process sweep selects only programs inside the private derived-data folder, from a listing that shows its own ps (goal: verified cleanup when the workflow starts Node by name)',()=>{
  const derived='/Users/runner/work/_temp/fluux-diagnostic/arm64-bootstrap-derived'
  const rows=[
    ...LISTING_HEAD.trimEnd().split('\n'),
    ` 4810 ${derived}/Build/Products/Debug/ProofUITests-Runner.app/Contents/MacOS/ProofUITests-Runner`,
    ` 4811 ${derived}-copy/Build/Products/Debug/ProofDriver.app/Contents/MacOS/ProofDriver`,
    ' 4812 /Applications/Xcode_16.4.app/Contents/Developer/usr/bin/xcodebuild',
  ]
  assert.deepEqual(ownedPids(rows.join('\n'),derived,LISTER_PID),[4810])
  // An empty, name-only or foreign listing, or one without its ps row, proves nothing about what is still running.
  assert.throws(()=>ownedPids('',derived,LISTER_PID),/Unverified process listing/)
  assert.throws(()=>ownedPids(rows.filter(row=>row!==` ${LISTER_PID} /bin/ps`).join('\n'),derived,LISTER_PID),/Unverified process listing/)
  assert.throws(()=>ownedPids(` 2207 node\n ${LISTER_PID} ps\n 4810 ProofUITests-Runner\n`,derived,LISTER_PID),/Unverified process listing/)
  assert.throws(()=>ownedPids(rows.join('\n'),derived,LISTER_PID+1),/Unverified process listing/)
  assert.throws(()=>ownedPids(rows.join('\n'),derived,undefined),/Unverified process listing/)
})

test('a Node process started by name, as the workflow starts it, clears only its owned program from a real ps listing (goal: verified cleanup when launched by its workflow)',{skip:process.platform!=='darwin'&&'macOS ps only',timeout:30_000},async t=>{
  const runner=processRunner({jobStartedAt:Date.now()})
  const root=await mkdtemp(join(tmpdir(),'arm64-bootstrap-sweep-'))
  // The runner's stop ends and awaits every child it started, the launcher included, before their programs go.
  // Its kill grace can lapse without an exit report; a child it could not confirm keeps the folder and fails.
  t.after(async()=>{
    await runner.stop()
    if(runner.unconfirmed)throw new Error('A fixture process was not confirmed stopped')
    await rm(root,{recursive:true,force:true})
  })
  const derived=join(root,'arm64-bootstrap-derived')
  const owned=join(derived,'Build','Products','ProofUITests-Runner'),sibling=join(`${derived}-copy`,'ProofUITests-Runner')
  // A copied system program is refused by macOS; a link started by its own path is listed by that path.
  for(const program of [owned,sibling]){await mkdir(dirname(program),{recursive:true});await symlink('/bin/sleep',program)}
  const start=program=>{
    let started
    const ended=runner.run(program,['60'],{timeoutMs:25_000,onStart:()=>started()})
    const ready=Promise.race([new Promise(resolve=>{started=resolve}),ended.then(result=>{throw new Error(`Fixture ended before it started: ${JSON.stringify(result)}`)})])
    return {ready,ended}
  }
  const ownedRun=start(owned),siblingRun=start(sibling)
  let siblingEnded=false
  siblingRun.ended.then(()=>{siblingEnded=true})
  await Promise.all([ownedRun.ready,siblingRun.ready])
  const script=`
    const [bootstrap,supervisor,folder]=process.argv.slice(1)
    const {execFileSync}=await import('node:child_process')
    const {clearOwnedProcesses}=await import(bootstrap),{processRunner}=await import(supervisor)
    const self=execFileSync('/bin/ps',['-o','comm=','-p',String(process.pid)],{encoding:'utf8'}).trim()
    const runner=processRunner({jobStartedAt:Date.now()})
    try {console.log(JSON.stringify({self,owned:await clearOwnedProcesses(runner.run,folder)}))}
    catch(error) {console.log(JSON.stringify({self,reason:error.reason??'unclassified'}))}
    finally {await runner.stop()}`
  const modules=['./arm64-bootstrap.mjs','./diagnostic-process.mjs'].map(path=>new URL(path,import.meta.url).href)
  const launch=await runner.run('node',['--input-type=module','--eval',script,...modules,derived],{env:{...process.env,PATH:`${dirname(process.execPath)}:${process.env.PATH}`},timeoutMs:20_000,capture:true})
  assert.equal(launch.exitCode,0,launch.stderr)
  assert.deepEqual(JSON.parse(launch.stdout),{self:'node',owned:1})
  const ownedEnd=await ownedRun.ended
  assert.deepEqual([ownedEnd.signal,ownedEnd.timedOut],['SIGKILL',false])
  assert.equal(siblingEnded,false)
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
    if(program==='/bin/ps') {
      options.onStart?.({pid:LISTER_PID})
      const reading=failures.ps?.[count.ps++]
      return typeof reading==='function'?reading(options):reading??ok(LISTING_HEAD)
    }
    if(program==='xcodebuild'&&args[0]==='test-without-building') {
      if(failures.launch)return failures.launch
      options.onStart?.({pid:4810})
      const description=JSON.parse(await readFile(args[args.indexOf('-xctestrun')+1],'utf8'))
      const configPath=description.TestConfigurations[0].TestTargets[0].EnvironmentVariables.FLUUX_PROOF_CONFIG
      const config=JSON.parse(await readFile(configPath,'utf8'))
      tokens.push(config.token)
      const stage=(code,detail)=>appendFile(`${configPath}.stages`,`${code} ${Date.now()}${detail===undefined?'':` ${detail}`}\n`)
      assert.equal(description.TestConfigurations[0].TestTargets[0].EnvironmentVariables.FLUUX_PROOF_STAGE_FILE,`${configPath}.stages`)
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

async function hostedProbe(t,runner,failures,admit=()=>true,{beforeRecord,launch=false,captureRejection=false}={}) {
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
  let summary,rejection,receipt,privateRoot=root,stops=0
  const probe=async context=>{
    privateRoot=context.root
    return summary=await runArm64Bootstrap({...context,record:async event=>{
      await beforeRecord?.(event,context)
      records.push(event)
      return context.record(event)
    }})
  }
  if(launch) {
    const result=await executeDiagnostic({check:'arm64-bootstrap',head:'fe4dd3f818a6e1c242abac446f1acaf0132e29ba',sourceRoot,temp:root,jobStartedAt:Date.now(),probe,runner:{run:host.run,admit,unconfirmed:false,stop:async()=>{stops++}}})
    receipt=result.receipt
  } else {
    try {await probe({root,evidence:join(root,'unused-evidence'),sourceRoot,record:()=>{},run:host.run,admit})}
    catch(error){if(!captureRejection)throw error;rejection=error}
  }
  return {root,privateRoot,summary,rejection,receipt,stops,records,...host}
}

// Adversarial wire inputs own decoder/privacy facts, not native error provenance. The Swift
// regression executable separately exercises this exact writer against disposable macOS files.
const ACCESS_VECTOR='stage-open,posix,13,none,unknown,readable,yes,yes,yes,yes'
const ACCESS_EXPECTED={testCase:'bootstrap',caseResult:'failed',failureToken:'stage-file-unavailable',operation:'stage-open',domain:'posix',code:13,underlyingDomain:'none',underlyingCode:'unknown',metadata:'readable',ownerMatches:'yes',privateMode:'yes',regularFile:'yes',pathMatches:'yes'}
const accessLine=(vector=ACCESS_VECTOR,token='stage-file-unavailable',testCase=CASE)=>`/private/access-path-canary.swift:52: error: ${testCase} : failed - bootstrap-failure=${token} bootstrap-access=${vector}`
const accessOutput=line=>`${SUITE_START}Test Case '${CASE}' started.\n${line}\nTest Case '${CASE}' failed (0.412 seconds).\n** TEST EXECUTE FAILED **\n`
const caseTokenLine=(token,testCase=CASE)=>`/private/token-path-canary.swift:53: error: ${testCase} : failed - bootstrap-failure=${token}`

// Intent: design review requires one complete observation corroborated by the failed bootstrap case/token.
test('only a complete case-bound access record survives, with unknown codes explicit rather than zero',()=>{
  const parsed=parseTestOutput(accessOutput(accessLine()))
  assert.deepEqual(parsed.access,ACCESS_EXPECTED)
  assert.equal(classifyPhase({...parsed,exitCode:65,stages:[],stagesRead:true}),'configuration-failure')
  assert.deepEqual(parseTestOutput(accessOutput(accessLine('config-read,cocoa,260,posix,2,unavailable,unknown,unknown,unknown,no','config-unreadable'))).access,{
    testCase:'bootstrap',caseResult:'failed',failureToken:'config-unreadable',operation:'config-read',domain:'cocoa',code:260,underlyingDomain:'posix',underlyingCode:2,metadata:'unavailable',ownerMatches:'unknown',privateMode:'unknown',regularFile:'unknown',pathMatches:'no',
  })
  assert.equal(parseTestOutput(accessOutput(accessLine(ACCESS_VECTOR.replace('posix,13','other,unknown')))).access.code,'unknown')
  for(const code of [-99_999,99_999])assert.equal(parseTestOutput(accessOutput(accessLine(ACCESS_VECTOR.replace('posix,13',`posix,${code}`)))).access.code,code)
})

const INVALID_ACCESS=[
  accessLine(ACCESS_VECTOR,'stage-file-unavailable','-[ProofUITests.OtherTests testBootstrap]'),
  accessLine(ACCESS_VECTOR,'stage-file-unavailable','-[AnotherModule.Arm64BootstrapUITests testBootstrap]'),
  accessLine(ACCESS_VECTOR,'config-unreadable'),accessLine(ACCESS_VECTOR,'config-invalid'),
  `bootstrap-failure=stage-file-unavailable bootstrap-access=${ACCESS_VECTOR}`,
  accessLine()+`\nbootstrap-access=clipped-private-token-canary`,
  accessLine()+`\nbootstrap-access`,accessLine()+`\nbootstrap-access = private-token-canary`,
  accessLine()+`\n`+accessLine(),accessLine()+` private-token-canary`,
  accessLine(ACCESS_VECTOR.replace('posix,13','arbitrary-domain-canary,13')),
  accessLine(ACCESS_VECTOR.replace('posix,13','posix,100000')),
  accessLine(ACCESS_VECTOR.replace('posix,13','posix,-100000')),
  accessLine(ACCESS_VECTOR.replace('posix,13','posix,1.3')),
  accessLine(ACCESS_VECTOR.replace('none,unknown','none,0')),
  accessLine(ACCESS_VECTOR.replace('readable,yes','unavailable,yes')),
  accessLine(ACCESS_VECTOR.slice(0,-3)),
  accessLine(ACCESS_VECTOR.split(',').slice(0,-1).join(',')),
  accessLine(ACCESS_VECTOR+',private-token-canary'),
  'private-path-canary'.repeat(120)+accessLine(),
]

test('wrong case/token, clipped lines and malformed duplicates never become journal access facts (review: fail closed on ambiguity)',()=>{
  for(const line of INVALID_ACCESS)assert.equal(parseTestOutput(accessOutput(line)).access,undefined,line)
  for(const text of [
    accessLine(),
    accessOutput(accessLine()).replace(`Test Case '${CASE}' failed (0.412 seconds).`,''),
    accessOutput(accessLine()).replace(`Test Case '${CASE}' failed`,`Test Case '${CASE}' passed`),
    accessOutput(accessLine()).replaceAll(`Test Case '${CASE}'`,`Test Case '-[AnotherModule.Arm64BootstrapUITests testBootstrap]'`),
    `Test Case '${CASE}' passed (0.001 seconds).\n`+accessOutput(accessLine()),
    `Test Case '${CASE}' started.\n`+accessOutput(accessLine()),
  ])assert.equal(parseTestOutput(text).access,undefined)
})

test('case-bound token conflicts reject access in either order without rewriting legacy first-token facts (re-review: attribution)',()=>{
  for(const token of ['config-unreadable','private-token-canary','']) {
    const later=parseTestOutput(accessOutput(accessLine()+'\n'+caseTokenLine(token)))
    const earlier=parseTestOutput(accessOutput(caseTokenLine(token)+'\n'+accessLine()))
    assert.equal(later.token,'stage-file-unavailable')
    assert.equal(earlier.token,token==='config-unreadable'?'config-unreadable':'stage-file-unavailable')
    assert.equal(later.access,undefined)
    assert.equal(earlier.access,undefined)
  }
  for(const tokens of ['stage-file-unavailable bootstrap-failure=config-unreadable','config-unreadable bootstrap-failure=stage-file-unavailable'])assert.equal(parseTestOutput(accessOutput(accessLine()+'\n'+caseTokenLine(tokens))).access,undefined)
  const unrelated=parseTestOutput(accessOutput(caseTokenLine('config-invalid','-[ProofUITests.OtherTests testOther]')+'\n'+accessLine()))
  assert.equal(unrelated.token,'config-invalid')
  assert.deepEqual(unrelated.access,ACCESS_EXPECTED)
})

// The actual probe must emit a supported event and suppress unsupported ones, not merely let a
// replacement probe feed the launcher. Every case inspects the real journal and preserved phase facts.
for(const reading of [
  {name:'supported stage-open failure',access:true,stages:[],token:'stage-file-unavailable',category:'configuration-failure'},
  {name:'supported configuration-read failure',access:true,stages:['test-entry'],token:'config-unreadable',category:'configuration-failure',operation:'config-read'},
  {name:'unrelated earlier case token',access:true,stages:[],token:'config-invalid',category:'configuration-failure',prefix:caseTokenLine('config-invalid','-[ProofUITests.OtherTests testOther]')},
  {name:'later conflicting case token',access:false,stages:[],token:'stage-file-unavailable',category:'configuration-failure',suffix:caseTokenLine('config-unreadable')},
  {name:'earlier conflicting case token',access:false,stages:[],token:'config-unreadable',category:'configuration-failure',prefix:caseTokenLine('config-unreadable')},
  {name:'later unknown case token',access:false,stages:[],token:'stage-file-unavailable',category:'configuration-failure',suffix:caseTokenLine('private-token-canary')},
  {name:'conflicting tokens in one later case-bound line',access:false,stages:[],token:'stage-file-unavailable',category:'configuration-failure',suffix:caseTokenLine('stage-file-unavailable bootstrap-failure=config-unreadable')},
  {name:'clipped capture retaining a complete-looking prefix',access:false,stages:[],token:'stage-file-unavailable',category:'configuration-failure',overflow:true},
  {name:'never-bootstrapped runner signal with a valid-looking record',access:false,stages:[],token:'stage-file-unavailable',category:'configuration-failure',prefix:XCODEBUILD.neverBootstrapped,runnerSignal:'never-bootstrapped'},
  {name:'runner exited before starting with a valid-looking record',access:false,stages:[],token:'stage-file-unavailable',category:'configuration-failure',prefix:'Test runner exited before starting test execution.',runnerSignal:'exited-before-start'},
  {name:'runner hung before connection with a valid-looking record',access:false,stages:[],token:'stage-file-unavailable',category:'configuration-failure',prefix:'Test runner hung before establishing connection.',runnerSignal:'hung-before-connection'},
  {name:'configuration-read claim with an empty stage file',access:false,stages:[],token:'config-unreadable',category:'configuration-failure',operation:'config-read'},
  {name:'invalid stage without valid progress',access:false,stages:[],writtenStages:['private-stage-canary'],invalidStageLines:1,token:'stage-file-unavailable',category:'configuration-failure'},
  {name:'authenticated bridge without recorded progress',access:false,stages:[],connected:true,token:'stage-file-unavailable',category:'inconsistent'},
  {name:'timeout alone with a valid-looking record',access:false,stages:[],timedOut:true,token:'stage-file-unavailable',category:'configuration-failure'},
  {name:'unconfirmed exit alone with a valid-looking record',access:false,stages:[],unconfirmed:true,token:'stage-file-unavailable',category:'configuration-failure'},
  {name:'stage-open claim contradicted by test entry',access:false,stages:['test-entry'],token:'stage-file-unavailable',category:'configuration-failure'},
  {name:'stage-open claim contradicted by configuration load',access:false,stages:['test-entry','config-loaded'],token:'stage-file-unavailable',category:'inconsistent'},
])test(`real probe and launcher journal: ${reading.name} (re-review: publication provenance)`,async t=>{
  let admissions=0
  const {root,privateRoot,summary,receipt,tokens}=await hostedProbe(t,async({config,stage})=>{
    for(const code of reading.writtenStages??reading.stages)await stage(code)
    if(reading.connected) {
      const response=await fetch(`${config.endpoint}/driver/next`,{headers:{authorization:`Bearer ${config.token}`}})
      assert.equal(response.status,200)
      assert.equal((await response.json()).op,'finish')
    }
    const line=reading.operation==='config-read'?accessLine(ACCESS_VECTOR.replace('stage-open','config-read'),'config-unreadable'):accessLine()
    return {exitCode:reading.unconfirmed?null:65,signal:null,timedOut:reading.timedOut===true,overflow:reading.overflow===true,stdout:accessOutput([reading.prefix,line,reading.suffix].filter(line=>line!==undefined).join('\n')),stderr:`private-probe-canary=${config.token}`}
  },undefined,()=>admissions++===0,{launch:true})
  assert.equal(summary.phases.length,1)
  const phase=summary.phases[0]
  assert.equal(phase.caseStarted,true)
  assert.equal(phase.caseResult,'failed')
  assert.equal(phase.token,reading.token)
  assert.equal(phase.overflow,reading.overflow===true)
  assert.equal(phase.exitCode,reading.unconfirmed?null:65)
  assert.equal(phase.signal,null)
  assert.equal(phase.launchFailed,false)
  assert.equal(phase.timedOut,reading.timedOut===true)
  assert.equal(phase.connected,reading.connected===true)
  assert.equal(phase.finishAccepted,false)
  assert.equal(phase.runnerSignal,reading.runnerSignal??'none')
  assert.equal(phase.processesCleared,!reading.unconfirmed)
  assert.equal(phase.category,reading.category)
  assert.equal(phase.stagesRead,true)
  assert.equal(phase.invalidStageLines,reading.invalidStageLines??0)
  assert.deepEqual(phase.stages.map(item=>item.stage),reading.stages)
  assert.equal(Object.hasOwn(phase,'access'),reading.access)
  const bytes=await readFile(join(root,'desktop-update-diagnostic-evidence','events.jsonl'),'utf8'),rows=bytes.trim().split('\n').map(line=>JSON.parse(line))
  const access=rows.filter(row=>row.event==='arm64-bootstrap-access')
  assert.equal(access.length,reading.access?1:0)
  if(reading.access) {
    const {jobElapsedMs,...event}=access[0]
    assert.ok(Number.isSafeInteger(jobElapsedMs)&&jobElapsedMs>=0)
    assert.deepEqual(event,{event:'arm64-bootstrap-access',phase:'original-first',...ACCESS_EXPECTED,...(reading.operation==='config-read'?{operation:'config-read',failureToken:'config-unreadable'}:{})})
  }
  const journalPhase=rows.find(row=>row.event==='arm64-bootstrap-phase')
  assert.equal(journalPhase.overflow,reading.overflow===true)
  assert.equal(journalPhase.token,reading.token)
  assert.equal(journalPhase.caseStarted,true)
  assert.equal(journalPhase.caseResult,'failed')
  assert.equal(journalPhase.exitCode,reading.unconfirmed?undefined:65)
  assert.equal(journalPhase.timedOut,reading.timedOut===true)
  assert.equal(journalPhase.connected,reading.connected===true)
  assert.equal(journalPhase.finishAccepted,false)
  assert.equal(journalPhase.runnerSignal,reading.runnerSignal??'none')
  assert.equal(journalPhase.invalidStageLines,reading.invalidStageLines??0)
  assert.equal(journalPhase.category,reading.category)
  assert.equal(journalPhase.stageCount,reading.stages.length)
  assert.equal(journalPhase.stagesRead,true)
  assert.equal(journalPhase.processesCleared,!reading.unconfirmed)
  for(const canary of [...tokens,root,'private-probe-canary','private-token-canary','private-stage-canary','access-path-canary','token-path-canary'])assert.equal(bytes.includes(canary),false)
  assert.equal(receipt.completed,false)
  assert.equal(receipt.failed,true)
  assert.equal(receipt.summary.execution,'partial')
  assert.equal(receipt.privateCleanup,reading.unconfirmed?'held-live-child':'complete')
  if(reading.unconfirmed) {
    assert.equal(summary.cleanup,'failed')
    assert.equal(summary.privateCleanup,'held-live-child')
    assert.ok((await readdir(privateRoot)).includes('arm64-bootstrap-original-first-config.json'))
    assert.equal(await readFile(join(privateRoot,'arm64-bootstrap-original-first-config.json.stages'),'utf8'),'')
    assert.ok((await readdir(join(privateRoot,'arm64-bootstrap-derived'))).includes('Build'))
    assert.ok((await readdir(join(privateRoot,'arm64-bootstrap-source'))).includes('ProofDriver.swift'))
    assert.ok(rows.some(row=>row.event==='arm64-bootstrap-point'&&row.point==='termination-unconfirmed'))
    assert.equal(rows.findLast(row=>row.event==='arm64-bootstrap-cleanup').reason,'direct-child-unconfirmed')
  }
})

test('every access field is mandatory at the selected-journal boundary (review: no incomplete or private evidence)',()=>{
  const complete={event:'arm64-bootstrap-access',phase:'original-first',...ACCESS_EXPECTED}
  assert.deepEqual(selectRecord('arm64-bootstrap',complete),complete)
  for(const name of Object.keys(complete).filter(name=>name!=='event')) {
    const missing={...complete};delete missing[name]
    assert.throws(()=>selectRecord('arm64-bootstrap',missing),/Incomplete arm64 access record/)
    for(const value of [undefined,null])assert.throws(()=>selectRecord('arm64-bootstrap',{...complete,[name]:value}),/Incomplete arm64 access record/)
  }
  for(const patch of [{failureToken:'config-unreadable'},{testCase:'OtherTests'},{caseResult:'passed'},{domain:'none'},{underlyingCode:0},{code:100_000},{code:-100_000},{code:13.5},{code:'13'},{metadata:'unavailable'},{path:'/private/private-path-canary'},{token:'private-token-canary'},{code:'private-token-canary'}])assert.throws(()=>selectRecord('arm64-bootstrap',{...complete,...patch}))
  assert.equal(selectRecord('arm64-bootstrap',{...complete,code:'unknown'}).code,'unknown')
})

test('actual launcher journal retains the bound projection and no private canary from rejected console lines (review: exercise the publishing boundary)',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'access-journal-'))
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const lines=[accessLine(),...INVALID_ACCESS]
  let published=0,stops=0
  const result=await executeDiagnostic({check:'arm64-bootstrap',head:'fe4dd3f818a6e1c242abac446f1acaf0132e29ba',sourceRoot:fileURLToPath(new URL('../../../../',import.meta.url)),temp,jobStartedAt:Date.now(),runner:{unconfirmed:false,stop:async()=>{stops++},run:()=>{throw new Error('No external program belongs to this journal fixture')}},probe:async({record})=>{
    for(const line of lines) {
      const output=parseTestOutput(accessOutput(line))
      if(output.access){await record({event:'arm64-bootstrap-access',phase:'original-first',...output.access});published++}
    }
    assert.throws(()=>record({event:'arm64-bootstrap-access',phase:'original-first',...ACCESS_EXPECTED,path:'private-path-canary'}))
    return {interpretation:'inconclusive',cleanup:'complete',privateCleanup:'complete',phases:[]}
  }})
  assert.equal(published,1)
  const bytes=await readFile(join(temp,'desktop-update-diagnostic-evidence','events.jsonl'),'utf8'),rows=bytes.trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(rows.length,1)
  const {jobElapsedMs,...row}=rows[0]
  assert.ok(Number.isSafeInteger(jobElapsedMs)&&jobElapsedMs>=0)
  assert.deepEqual(row,{event:'arm64-bootstrap-access',phase:'original-first',...ACCESS_EXPECTED})
  for(const canary of ['access-path-canary','private-path-canary','private-token-canary',temp])assert.equal(bytes.includes(canary),false)
  assert.equal(result.receipt.completed,false)
  assert.equal(result.receipt.failed,true)
  assert.equal(stops,1)
})

test('a failed sweep remains latched when its cleanup journal write rejects and a later sweep is zero (review: never erase unverified staging)',async t=>{
  const {root,summary,rejection,records,calls}=await hostedProbe(t,bootstrapRunner,{ps:[{exitCode:1,signal:null,timedOut:false,stdout:'',stderr:'private-process-canary'}]},()=>true,{captureRejection:true,beforeRecord:event=>{
    if(event.event==='arm64-bootstrap-cleanup'&&event.phase==='original-first')throw new Error('expected journal failure')
  }})
  assert.match(rejection.message,/expected journal failure/)
  assert.ok((await readdir(root)).includes('arm64-bootstrap-original-first-config.json.stages'))
  assert.ok((await readdir(join(root,'arm64-bootstrap-derived'))).includes('Build'))
  assert.equal(summary,undefined)
  assert.equal(calls.filter(call=>call.program==='xcodebuild'&&call.args[0]==='test-without-building').length,1)
  assert.equal(calls.at(-1).program,'/bin/ps')
  assert.ok((await readdir(root)).includes('arm64-bootstrap-original-first-config.json'))
  assert.ok((await readdir(join(root,'arm64-bootstrap-source'))).includes('ProofDriver.swift'))
  assert.deepEqual(records.findLast(row=>row.event==='arm64-bootstrap-cleanup'),{event:'arm64-bootstrap-cleanup',phase:'final',reason:'prior-clearance-failed'})
})

test('real outer journal failure cannot turn the inner unverified sweep into deletion or a complete receipt (review: both cleanup layers)',async t=>{
  let corrupted=false
  const {privateRoot,receipt,calls,stops,root}=await hostedProbe(t,bootstrapRunner,{ps:[{exitCode:1,signal:null,timedOut:false,stdout:'',stderr:''}]},()=>true,{launch:true,beforeRecord:async(event,context)=>{
    if(!corrupted&&event.event==='arm64-bootstrap-cleanup'&&event.phase==='original-first') {
      corrupted=true
      const journal=join(context.evidence,'events.jsonl')
      await rename(journal,join(context.root,'journal-before-failure.log'))
      await mkdir(journal)
    }
  }})
  assert.equal(corrupted,true)
  assert.equal(calls.filter(call=>call.program==='xcodebuild'&&call.args[0]==='test-without-building').length,1)
  assert.equal(receipt.failed,true)
  assert.equal(receipt.completed,false)
  assert.equal(receipt.journal,'failed')
  assert.equal(receipt.privateCleanup,'held-unverified')
  assert.equal(receipt.summary,null)
  assert.equal(stops,1)
  assert.ok((await readdir(privateRoot)).includes('arm64-bootstrap-original-first-config.json.stages'))
  assert.ok((await readdir(join(privateRoot,'arm64-bootstrap-derived'))).includes('Build'))
  assert.ok((await readdir(privateRoot)).includes('arm64-bootstrap-original-first-config.json'))
  assert.ok((await readdir(join(privateRoot,'arm64-bootstrap-source'))).includes('ProofDriver.swift'))
  assert.deepEqual(JSON.parse(await readFile(join(root,'desktop-update-diagnostic-evidence','receipt.json'),'utf8')),receipt)
})

test('milestone journal rejection before the phase sweep also holds private staging (review: latch before any fallible telemetry)',async t=>{
  const {root,rejection,calls}=await hostedProbe(t,bootstrapRunner,undefined,()=>true,{captureRejection:true,beforeRecord:event=>{
    if(event.event==='arm64-bootstrap-point'&&event.point==='exited')throw new Error('expected milestone journal failure')
  }})
  assert.match(rejection.message,/expected milestone journal failure/)
  assert.equal(calls.filter(call=>call.program==='xcodebuild'&&call.args[0]==='test-without-building').length,1)
  assert.ok((await readdir(root)).includes('arm64-bootstrap-original-first-config.json'))
})

test('a failed owned-process stop stays failed with its fixed reason and retains staging (review: finish clearance regressions)',async t=>{
  const original=process.kill,pid=612345,attempts=[]
  process.kill=(found,signal)=>{attempts.push([found,signal]);throw Object.assign(new Error('expected owned stop denial'),{code:'EPERM'})}
  try {
    const owned=options=>({exitCode:0,signal:null,timedOut:false,stdout:`${LISTING_HEAD} ${pid} ${join(options.cwd,'arm64-bootstrap-derived')}/Build/Products/ProofUITests-Runner.app/Contents/MacOS/ProofUITests-Runner\n`})
    const {root,summary,records,calls}=await hostedProbe(t,bootstrapRunner,{ps:[owned]})
    assert.deepEqual(attempts,[[pid,'SIGKILL']])
    assert.equal(summary.cleanup,'failed')
    assert.equal(summary.privateCleanup,'held-live-child')
    assert.equal(summary.ownedProcesses,0)
    assert.equal(summary.phases.length,1)
    assert.equal(calls.filter(call=>call.args[0]==='test-without-building').length,1)
    assert.ok(records.some(row=>row.event==='arm64-bootstrap-cleanup'&&row.phase==='original-first'&&row.reason==='owned-stop-failed'))
    assert.ok((await readdir(root)).includes('arm64-bootstrap-original-first-config.json'))
  } finally {process.kill=original}
})

test('an unverifiable listing holds staging and records no verified clearance (review: finish clearance regressions)',async t=>{
  const {root,summary,records}=await hostedProbe(t,bootstrapRunner,{ps:[{exitCode:0,signal:null,timedOut:false,stdout:'cut-private-process-canary'}]})
  assert.equal(summary.cleanup,'failed')
  assert.equal(summary.privateCleanup,'held-live-child')
  assert.equal(summary.phases.length,1)
  assert.ok(records.some(row=>row.event==='arm64-bootstrap-cleanup'&&row.phase==='original-first'&&row.reason==='process-read-unverified'))
  assert.equal(records.some(row=>row.event==='arm64-bootstrap-cleanup'&&row.reason==='verified'),false)
  assert.ok((await readdir(root)).includes('arm64-bootstrap-original-first-config.json'))
})

test('owned processes still listed at the fixed deadline hold staging without sleeping or extending it (review: finish clearance regressions)',async t=>{
  const original=process.kill,pid=612346
  let now=0,reads=0,stops=0
  const clock=t.mock.method(performance,'now',()=>now)
  process.kill=(found,signal)=>{assert.equal(found,pid);assert.equal(signal,'SIGKILL');stops++;return true}
  try {
    const owned=options=>{
      if(++reads===2)now=TIMEOUTS.processes+1
      return {exitCode:0,signal:null,timedOut:false,stdout:`${LISTING_HEAD} ${pid} ${join(options.cwd,'arm64-bootstrap-derived')}/Build/Products/ProofUITests-Runner.app/Contents/MacOS/ProofUITests-Runner\n`}
    }
    const {root,summary,records,calls}=await hostedProbe(t,bootstrapRunner,{ps:[owned,owned]})
    assert.equal(stops,2)
    assert.equal(summary.cleanup,'failed')
    assert.equal(summary.ownedProcesses,0)
    assert.equal(summary.phases.length,1)
    assert.equal(calls.filter(call=>call.args[0]==='test-without-building').length,1)
    assert.ok(records.some(row=>row.event==='arm64-bootstrap-cleanup'&&row.phase==='original-first'&&row.reason==='owned-processes-remain'))
    assert.ok((await readdir(root)).includes('arm64-bootstrap-original-first-config.json'))
  } finally {process.kill=original;clock.mock.restore()}
})

test('an outer private-removal failure cannot claim complete cleanup after the inner probe cleared (review: both cleanup layers)',async t=>{
  const remove=fsPromises.rm
  let held
  fsPromises.rm=async(path,options)=>{
    if(basename(String(path)).startsWith('desktop-update-diagnostic-private-')){held=path;throw Object.assign(new Error('expected outer removal denial'),{code:'EACCES'})}
    return remove(path,options)
  }
  syncBuiltinESMExports()
  try {
    const {receipt,summary}=await hostedProbe(t,bootstrapRunner,undefined,()=>true,{launch:true})
    assert.equal(summary.cleanup,'complete')
    assert.equal(receipt.summary.cleanup,'complete')
    assert.equal(receipt.privateCleanup,'failed')
    assert.equal(receipt.failed,true)
    assert.equal(receipt.completed,true)
    assert.ok((await readdir(held)).length===0)
  } finally {fsPromises.rm=remove;syncBuiltinESMExports()}
})

test('verified child clearance does not hide a private-removal failure (review: preserve failed cleanup state)',async t=>{
  const remove=fsPromises.rm
  let rejected=false,held
  fsPromises.rm=async(path,options)=>{
    if(basename(String(path))==='arm64-bootstrap-source'){rejected=true;held=path;throw Object.assign(new Error('expected removal denial'),{code:'EACCES'})}
    return remove(path,options)
  }
  syncBuiltinESMExports()
  try {
    const {summary,records}=await hostedProbe(t,bootstrapRunner)
    assert.equal(rejected,true)
    assert.equal(summary.cleanup,'failed')
    assert.equal(summary.privateCleanup,'incomplete')
    assert.ok(summary.phases.every(phase=>phase.processesCleared))
    assert.ok((await readdir(held)).includes('ProofDriver.swift'))
    assert.ok(records.some(row=>row.event==='arm64-bootstrap-cleanup'&&row.phase==='final'&&row.reason==='private-removal-failed'))
  } finally {fsPromises.rm=remove;syncBuiltinESMExports()}
})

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
  assert.ok(records.some(row=>row.event==='arm64-bootstrap-cleanup'&&row.phase==='original-first'&&row.reason==='process-read-failed'))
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
