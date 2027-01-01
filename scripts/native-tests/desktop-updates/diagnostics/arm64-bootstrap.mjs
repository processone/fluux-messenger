// arm64 bootstrap diagnostic. In the hosted Apple Silicon runs of the original journey, the UI driver
// ended before its first authenticated exchange; where the exit code was kept, xcodebuild
// test-without-building returned 65, which only says the test failed. This
// probe rebuilds only the small UI-test driver and replays the historical file-based bootstrap
// (configuration load, bundle-identifier proxy, first exchange) with stage markers, so the failing step is located
// from what the runner, the test and the loopback bridge each observed.
import {copyFile,mkdir,open,readdir,rm,writeFile} from 'node:fs/promises'
import {constants} from 'node:fs'
import {join,resolve,sep,basename} from 'node:path'
import {randomBytes} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'

const PRODUCTION_IDENTIFIER='net.processone.fluux'
export const CONTROL_IDENTIFIER='org.fluux.updater-proof-driver'

// The failed runs built the production-identifier proxy in the runner's first UI test session.
// Running it first, then the owned control, then again, separates an identifier effect from an
// effect of being the first session.
export const PHASES=Object.freeze([
  Object.freeze({phase:'original-first',identifier:PRODUCTION_IDENTIFIER,kind:'production'}),
  Object.freeze({phase:'control',identifier:CONTROL_IDENTIFIER,kind:'owned-control'}),
  Object.freeze({phase:'original-after-control',identifier:PRODUCTION_IDENTIFIER,kind:'production'}),
])

// Milliseconds. The parent's supervisor owns the overall deadline; these bound each child alone.
export const TIMEOUTS=Object.freeze({generate:60_000,build:300_000,plist:20_000,phase:120_000,processes:10_000})

export const STAGES=Object.freeze(['test-entry','config-loaded','resolution','proxy-start','proxy-done','exchange-start','exchange-done','exchange-error','finish-acknowledged'])
export const TOKENS=Object.freeze(['config-env-missing','stage-file-unavailable','stage-write-failed','config-unreadable','config-invalid','exchange-failed','command-invalid','finish-not-accepted','deadline-expired'])
const CONFIGURATION_TOKENS=['config-env-missing','stage-file-unavailable','config-unreadable','config-invalid']
// XCTest's and xcodebuild's own messages for a runner or UI-testing session that failed to start. They are
// matched as fixed text and only their code is kept. beforeCase: the message means no test case ever started.
const RUNNER_SIGNALS=Object.freeze([
  {code:'never-bootstrapped',pattern:/operation never finished bootstrapping/i,beforeCase:true},
  {code:'exited-before-start',pattern:/test runner exited before starting test execution/i,beforeCase:true},
  {code:'hung-before-connection',pattern:/test runner hung before establishing connection/i,beforeCase:true},
  {code:'automation-mode-timeout',pattern:/timed out while enabling automation mode/i,beforeCase:false},
  {code:'ui-testing-initialization',pattern:/failed to initialize for UI testing/i,beforeCase:false},
])
export const CATEGORIES=Object.freeze(['passed','launch-failed','runner-failure','configuration-failure','application-proxy-failure','exchange-failure','finish-failure','unlocated','inconsistent'])
export const INTERPRETATIONS=Object.freeze(['prepare-failed','not-reproduced','original-specific','order-dependent','control-failed','inconclusive'])
const STEPS=['copy','generate','build','xctestrun','control-identity']
const STEP_OUTCOMES=['begin','ok','failed','timed-out']
const POINTS=['begin','spawned','connected','finish-accepted','exited','launch-failed','termination-unconfirmed']
const SIGNALS=['SIGTERM','SIGKILL','SIGINT','SIGABRT','SIGSEGV','SIGBUS','SIGTRAP','SIGHUP','other']
const CASE_RESULTS=['none','passed','failed']
const ACCESS_OPERATIONS=['stage-open','config-read']
const ACCESS_DOMAINS=['posix','cocoa','other']
const ACCESS_FLAGS=['yes','no','unknown']
const CLEANUP_REASONS=['verified','process-read-failed','process-read-unverified','owned-stop-failed','owned-processes-remain','direct-child-unconfirmed','prior-clearance-failed','private-removal-failed','cleanup-unclassified']

export const LIMITATIONS=Object.freeze([
  'Bootstrap only: no Fluux build, installation, launch or update, so it proves no updater behavior.',
  'Unlike the failed runs, no Fluux candidate is built on this runner; a comparison is drawn only when both original phases report the production identifier unresolved and the control reports the owned driver resolved.',
  'One run of each phase cannot exclude an intermittent failure; an order-dependent reading is a lead, not a cause.',
])

export function requireHostedArm64({env=process.env,platform=process.platform,arch=process.arch}={}) {
  if(env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||platform!=='darwin'||arch!=='arm64')throw new Error('The arm64 bootstrap diagnostic runs only on a disposable GitHub-hosted Apple Silicon runner')
}

// Same rule as the original private proof process: no credential-like or Git/SSH helper variables reach xcodebuild.
export function privateEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name])=>!/(TOKEN|PASSWORD|SECRET|PRIVATE_KEY|CREDENTIAL|AUTHORIZATION)/i.test(name)&&!['SSH_AUTH_SOCK','GIT_ASKPASS','SSH_ASKPASS'].includes(name)&&!name.startsWith('GIT_CONFIG_')))
}

function testTargets(run) {
  const targets=(run.TestConfigurations?.flatMap(configuration=>configuration.TestTargets)||Object.values(run).filter(value=>value&&typeof value==='object'&&value.TestBundlePath)).filter(target=>target&&typeof target==='object')
  if(targets.length!==1)throw new Error('Unexpected native UI test targets')
  return targets
}

// Preserve the historical file-based configuration injection; the second private path is only a consistency
// observation, never an alternate file to open. Copy because one built run serves every phase.
export function injectConfiguration(run,configuration,createdStagePath) {
  if(typeof createdStagePath!=='string'||!createdStagePath)throw new Error('Created stage path required')
  const copy=structuredClone(run)
  const [target]=testTargets(copy)
  target.EnvironmentVariables={...target.EnvironmentVariables,FLUUX_PROOF_CONFIG:configuration,FLUUX_PROOF_STAGE_FILE:createdStagePath}
  return copy
}

// The positive control must be the driver this probe built, found through the run's own UI target.
export function controlApplication(run,products) {
  const [target]=testTargets(run)
  const path=target.UITargetAppPath,prefix='__TESTROOT__/'
  if(typeof path!=='string'||!path.startsWith(prefix))throw new Error('Unexpected UI target application')
  const application=resolve(products,path.slice(prefix.length))
  if(!application.startsWith(products+sep)||basename(application)!=='ProofDriver.app')throw new Error('The UI target application is not the owned driver')
  return application
}

const STAGE_LINE=/^([a-z-]+) (\d{13})(?: (-?\d{1,5}))?$/
const STAGE_DETAILS={resolution:value=>value===0||value===1,'exchange-error':value=>value>=-99_999&&value<=999}
const MAX_STAGE_LINES=32,MAX_OFFSET_MS=3_600_000
export const STAGE_FILE_BYTES=4096

// Lines come from the runner's file; anything outside the fixed shape is counted, never kept.
export function parseStages(text,startedAt) {
  const stages=[],seen=new Set()
  let invalid=0
  const lines=text.split('\n')
  if(lines.at(-1)==='')lines.pop()
  for(const [index,line] of lines.entries()) {
    const match=index<MAX_STAGE_LINES?STAGE_LINE.exec(line):null
    const stage=match?.[1],detail=match?.[3]===undefined?undefined:Number(match[3]),offsetMs=match?Number(match[2])-startedAt:NaN
    const detailValid=detail===undefined?!Object.hasOwn(STAGE_DETAILS,stage??''):STAGE_DETAILS[stage]?.(detail)===true
    if(!match||!STAGES.includes(stage)||seen.has(stage)||!detailValid||Math.abs(offsetMs)>MAX_OFFSET_MS){invalid++;continue}
    seen.add(stage)
    stages.push(detail===undefined?{stage,offsetMs}:{stage,offsetMs,detail})
  }
  return {stages,invalid}
}

const CASE_LINE=/^\s*Test [Cc]ase '-\[[A-Za-z0-9_]+\.Arm64BootstrapUITests testBootstrap\]' (started|passed|failed)/gm
const TOKEN_TEXT=/bootstrap-failure=([a-z-]+)/g
const ACCESS_FAILURE_LINE=/^[^\r\n]*:\d+(?::\d+)?: error: -\[ProofUITests\.Arm64BootstrapUITests testBootstrap\] : failed - bootstrap-failure=(stage-file-unavailable|config-unreadable) bootstrap-access=(stage-open|config-read),(posix|cocoa|other),(unknown|-?\d{1,5}),(posix|cocoa|other|none),(unknown|-?\d{1,5}),(readable|unavailable),(yes|no|unknown),(yes|no|unknown),(yes|no|unknown),(yes|no|unknown)\r?$/
const ACCESS_CASE_LINE=/^\s*Test [Cc]ase '-\[ProofUITests\.Arm64BootstrapUITests testBootstrap\]' (started|passed|failed)(?:[ .(])/gm
const ACCESS_CASE_FAILURE=/^[^\r\n]*:\d+(?::\d+)?: error: -\[ProofUITests\.Arm64BootstrapUITests testBootstrap\] : failed - ([^\r\n]*)/gm
const ACCESS_TOKEN={'stage-open':'stage-file-unavailable','config-read':'config-unreadable'}

// A fragment, second marker (even malformed), other case or conflicting token proves no access fact.
function parseAccessFailure(text,{caseStarted,caseResult}) {
  const marker='bootstrap-access',first=text.indexOf(marker)
  if(first<0||text.indexOf(marker,first+marker.length)>=0||!caseStarted||caseResult!=='failed')return undefined
  const states=[...text.matchAll(ACCESS_CASE_LINE)].map(match=>match[1])
  if(states.filter(state=>state==='failed').length!==1||states.includes('passed')||states.filter(state=>state==='started').length>1)return undefined
  const end=text.indexOf('\n',first),line=text.slice(text.lastIndexOf('\n',first)+1,end<0?text.length:end)
  const match=line.length<=2048?ACCESS_FAILURE_LINE.exec(line):null
  if(!match)return undefined
  const [,failureToken,operation,domain,code,underlyingDomain,underlyingCode,metadata,ownerMatches,privateMode,regularFile,pathMatches]=match
  if(ACCESS_TOKEN[operation]!==failureToken)return undefined
  // Legacy classification keeps its first token; access evidence must agree with every case-bound token.
  for(const [,message] of text.matchAll(ACCESS_CASE_FAILURE)) {
    let at=message.indexOf('bootstrap-failure')
    if(at>=0&&message.length>2048)return undefined
    while(at>=0) {
      const seen=/^bootstrap-failure=([a-z-]+)(?=\s|$)/.exec(message.slice(at))
      if(!seen||seen[1]!==failureToken)return undefined
      at=message.indexOf('bootstrap-failure',at+seen[0].length)
    }
  }
  if(underlyingDomain==='none'&&underlyingCode!=='unknown')return undefined
  if(metadata==='unavailable'&&[ownerMatches,privateMode,regularFile].some(flag=>flag!=='unknown'))return undefined
  return {testCase:'bootstrap',caseResult:'failed',failureToken,operation,domain,metadata,ownerMatches,privateMode,regularFile,pathMatches,underlyingDomain,
    code:code==='unknown'?'unknown':Number(code),underlyingCode:underlyingCode==='unknown'?'unknown':Number(underlyingCode)}
}

// Parallel-testing output has no "started" line, so a passed or failed line also proves the case started.
export function parseTestOutput(text) {
  let caseStarted=false,caseResult='none',token='none'
  for(const [,state] of text.matchAll(CASE_LINE)) {
    caseStarted=true
    if(state!=='started')caseResult=state
  }
  for(const [,code] of text.matchAll(TOKEN_TEXT))if(TOKENS.includes(code)){token=code;break}
  const runnerSignal=RUNNER_SIGNALS.find(signal=>signal.pattern.test(text))?.code??'none'
  const access=parseAccessFailure(text,{caseStarted,caseResult})
  return {caseStarted,caseResult,token,runnerSignal,...(access?{access}:{})}
}

// Locates the failing step from the stage file first, the bridge's authenticated connection second
// and the xcodebuild case lines, tokens and runner messages last. The exit code is kept by the caller
// but never chooses a category: 65 only says that the test failed.
export function classifyPhase({launchFailed=false,exitCode,connected,finishAccepted,caseStarted,caseResult,token,runnerSignal='none',stages,stagesRead=true}) {
  if(launchFailed)return 'launch-failed'
  if(!stagesRead)return 'unlocated'
  const reached=new Set(stages.map(item=>item.stage))
  const configurationToken=CONFIGURATION_TOKENS.includes(token)
  if(configurationToken&&reached.has('config-loaded'))return 'inconsistent'
  if(token==='stage-write-failed')return 'unlocated'
  if(connected) {
    // proxy-done is written before the first request, so a connection without it means the stages are unreliable.
    if(!reached.has('proxy-done'))return 'inconsistent'
    // The bridge saw the request; only exchange-done shows that its answer reached the test.
    if(!reached.has('exchange-done'))return 'exchange-failure'
    return finishAccepted&&exitCode===0&&caseResult==='passed'&&reached.has('finish-acknowledged')?'passed':'finish-failure'
  }
  // The test cannot pass or receive a command without the host seeing its authenticated request.
  if(exitCode===0||caseResult==='passed'||reached.has('exchange-done')||reached.has('finish-acknowledged'))return 'inconsistent'
  if(reached.has('proxy-done'))return 'exchange-failure'
  if(reached.has('proxy-start'))return 'application-proxy-failure'
  // Between config-loaded and proxy-start only this probe's own lookup and stage writes run, none of the original bootstrap.
  if(reached.has('config-loaded'))return 'unlocated'
  if(reached.has('test-entry')||configurationToken)return 'configuration-failure'
  if(token!=='none')return 'inconsistent'
  // With no stage written, only XCTest's own runner message shows that the runner failed.
  if(runnerSignal==='none')return 'unlocated'
  return caseStarted&&RUNNER_SIGNALS.find(signal=>signal.code===runnerSignal)?.beforeCase?'inconsistent':'runner-failure'
}

const LOCATED_FAILURES=['runner-failure','configuration-failure','application-proxy-failure','exchange-failure','finish-failure']

export function interpret(phases) {
  const byPhase=Object.fromEntries(phases.map(item=>[item.phase,item]))
  const first=byPhase['original-first'],control=byPhase.control,after=byPhase['original-after-control']
  if(!first||!control||!after)return 'inconclusive'
  if([first,control,after].some(item=>item.category==='inconsistent'))return 'inconclusive'
  if(control.category!=='passed')return control.category==='launch-failed'?'inconclusive':'control-failed'
  // A comparison holds only when the owned driver resolved and the production identifier did not.
  // A missing first reading cannot establish an identifier or order comparison.
  if(control.resolvable!==true||first.resolvable!==false||after.resolvable!==false)return 'inconclusive'
  if(first.category==='passed'&&after.category==='passed')return 'not-reproduced'
  if(LOCATED_FAILURES.includes(first.category)&&after.category==='passed')return 'order-dependent'
  if(LOCATED_FAILURES.includes(first.category)&&first.category===after.category)return 'original-specific'
  return 'inconclusive'
}

const RECORDS={
  'arm64-bootstrap-step':{step:STEPS,outcome:STEP_OUTCOMES,offsetMs:'integer',exitCode:'integer'},
  'arm64-bootstrap-point':{phase:PHASES.map(item=>item.phase),point:POINTS,offsetMs:'integer',exitCode:'integer',signal:SIGNALS,timedOut:'boolean'},
  'arm64-bootstrap-stage':{phase:PHASES.map(item=>item.phase),stage:STAGES,offsetMs:'integer',detail:'integer'},
  'arm64-bootstrap-access':{phase:PHASES.map(item=>item.phase),testCase:['bootstrap'],caseResult:['failed'],failureToken:['stage-file-unavailable','config-unreadable'],operation:ACCESS_OPERATIONS,domain:ACCESS_DOMAINS,code:'error-code',underlyingDomain:[...ACCESS_DOMAINS,'none'],underlyingCode:'error-code',metadata:['readable','unavailable'],ownerMatches:ACCESS_FLAGS,privateMode:ACCESS_FLAGS,regularFile:ACCESS_FLAGS,pathMatches:ACCESS_FLAGS},
  'arm64-bootstrap-cleanup':{phase:[...PHASES.map(item=>item.phase),'final'],reason:CLEANUP_REASONS},
  'arm64-bootstrap-phase':{phase:PHASES.map(item=>item.phase),category:CATEGORIES,setup:['ok','failed','timed-out'],setupExitCode:'integer',exitCode:'integer',signal:SIGNALS,timedOut:'boolean',overflow:'boolean',connected:'boolean',finishAccepted:'boolean',caseStarted:'boolean',caseResult:CASE_RESULTS,token:[...TOKENS,'none'],runnerSignal:[...RUNNER_SIGNALS.map(signal=>signal.code),'none'],resolvable:'boolean',stagesRead:'boolean',stageCount:'integer',invalidStageLines:'integer',processesCleared:'boolean',ownedProcesses:'integer'},
  'arm64-bootstrap-result':{interpretation:INTERPRETATIONS,cleanup:['complete','failed'],ownedProcesses:'integer'},
}

// The journal's privacy boundary excludes raw paths, authentication tokens and native output.
export function safeRecord(event,fields={}) {
  if(!Object.hasOwn(RECORDS,event))throw new Error('Unknown arm64 bootstrap record')
  const rules=RECORDS[event],value={event}
  if(event==='arm64-bootstrap-access') {
    if(Object.keys(rules).some(name=>!Object.hasOwn(fields,name)||fields[name]===undefined||fields[name]===null))throw new Error('Incomplete arm64 access record')
    if(ACCESS_TOKEN[fields.operation]!==fields.failureToken||fields.underlyingDomain==='none'&&fields.underlyingCode!=='unknown'||fields.metadata==='unavailable'&&[fields.ownerMatches,fields.privateMode,fields.regularFile].some(flag=>flag!=='unknown'))throw new Error('Inconsistent arm64 access record')
  }
  for(const [name,field] of Object.entries(fields)) {
    if(field===undefined||field===null)continue
    const rule=Object.hasOwn(rules,name)?rules[name]:undefined
    const valid=Array.isArray(rule)?rule.includes(field):rule==='boolean'?typeof field==='boolean':rule==='error-code'?field==='unknown'||Number.isSafeInteger(field)&&Math.abs(field)<=99_999:rule==='integer'&&Number.isSafeInteger(field)
    if(!valid)throw new Error('Unsafe arm64 bootstrap record field')
    value[name]=field
  }
  return value
}

export const PROCESS_LISTER='/bin/ps'

// On macOS, ps -axo pid=,comm= prints each process's first argument: a program started by path shows that
// path, one started by name shows only the name. Only programs inside our private folder match.
// A listing counts only when it shows the listing's own ps, under the process number it was started with and
// the path it was started from: that proves the reading came from that ps and prints started paths, so an
// empty, foreign or name-only reading throws instead of passing for "nothing left running". It does not prove
// the reading is whole; a failed, timed-out or overflowing read is refused before this check.
// This Node process cannot vouch for the listing: the workflow starts it by name.
export function ownedPids(listing,folder,lister) {
  const rows=listing.split('\n').flatMap(row=>{
    const match=/^\s*(\d+)\s+(.+)$/.exec(row)
    return match?[{pid:Number(match[1]),path:match[2]}]:[]
  })
  if(!Number.isSafeInteger(lister)||!rows.some(row=>row.pid===lister&&row.path===PROCESS_LISTER))throw new Error('Unverified process listing')
  return rows.filter(row=>row.path.startsWith(folder+'/')).map(row=>row.pid)
}

const exitCodeOf=result=>Number.isSafeInteger(result?.exitCode)?result.exitCode:null
const signalOf=result=>typeof result?.signal==='string'?(SIGNALS.includes(result.signal)?result.signal:'other'):null

class CleanupFailure extends Error {
  constructor(reason) {super('Owned process clearance was not verified');this.reason=reason}
}
const cleanupReason=error=>error instanceof CleanupFailure?error.reason:'cleanup-unclassified'

// run must report the started child's process number through onStart; without it no listing is verified.
async function sweepOwnedProcesses(run,folder) {
  let listing,lister,pids
  try {listing=await run(PROCESS_LISTER,['-axo','pid=,comm='],{timeoutMs:TIMEOUTS.processes,capture:true,restoration:true,onStart:({pid})=>{lister=pid}})}
  catch {throw new CleanupFailure('process-read-failed')}
  if(listing?.timedOut||listing?.exitCode!==0)throw new CleanupFailure('process-read-failed')
  try {pids=ownedPids(String(listing.stdout??''),folder,lister)}
  catch {throw new CleanupFailure('process-read-unverified')}
  // Listed moments earlier from our private folder; macOS does not reuse a process number that quickly.
  for(const pid of pids)try{process.kill(pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw new CleanupFailure('owned-stop-failed')}
  return pids.length
}

// Returns how many owned runner processes outlived their xcodebuild; throws if any survive the wait.
export async function clearOwnedProcesses(run,folder) {
  const found=await sweepOwnedProcesses(run,folder),deadline=performance.now()+TIMEOUTS.processes
  while(await sweepOwnedProcesses(run,folder)!==0) {
    if(performance.now()>=deadline)throw new CleanupFailure('owned-processes-remain')
    await delay(100)
  }
  return found
}

class StepFailure extends Error {
  constructor(outcome,exitCode) {super('arm64 bootstrap preparation failed');this.outcome=outcome;this.exitCode=exitCode}
}
// Only the fixed outcome and exit code of a failed operation are kept, never its message.
const failureOf=error=>error instanceof StepFailure?{outcome:error.outcome,exitCode:error.exitCode}:{outcome:'failed',exitCode:null}

async function readBounded(path) {
  // O_NOFOLLOW: the runner may write this file, so a replaced link must not redirect the read.
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
  try {
    const buffer=Buffer.alloc(STAGE_FILE_BYTES)
    const {bytesRead}=await handle.read(buffer,0,STAGE_FILE_BYTES,0)
    return buffer.subarray(0,bytesRead).toString('utf8')
  } finally {await handle.close()}
}

export async function runArm64Bootstrap(ctx) {
  requireHostedArm64()
  const {root,sourceRoot,run}=ctx
  const startedAt=Date.now(),offset=()=>Date.now()-startedAt
  const emit=async(event,fields)=>{await ctx.record(safeRecord(event,fields))}
  const environment=privateEnvironment(process.env)
  const original=join(sourceRoot,'scripts','native-tests','desktop-updates')
  const {createDriverBridge}=await import(pathToFileURL(join(original,'driver-bridge.mjs')).href)
  const source=join(root,'arm64-bootstrap-source'),derived=join(root,'arm64-bootstrap-derived'),products=join(derived,'Build','Products')
  const created=[]
  const summary={probe:'arm64-bootstrap',prepare:{outcome:'ok'},phases:[],interpretation:'prepare-failed',cleanup:'failed',privateCleanup:'held-live-child',ownedProcesses:0,limitations:[...LIMITATIONS]}

  let unconfirmedChild=false,phaseClearancePending=false,clearanceFailed=false
  const reportedExit=(result,started)=>Number.isSafeInteger(result?.exitCode)||typeof result?.signal==='string'||(result?.launchFailed===true&&!started)
  const invoke=async(program,args,{onStart,...options}={})=>{
    let started=false,result
    try {result=await run(program,args,{cwd:root,env:environment,...options,onStart:start=>{started=true;onStart?.(start)}})}
    catch(error){unconfirmedChild=true;throw error}
    if(!reportedExit(result,started))unconfirmedChild=true
    if(result.timedOut||result.exitCode!==0)throw new StepFailure(result.timedOut?'timed-out':'failed',exitCodeOf(result))
    return result
  }
  const clearOwned=()=>clearOwnedProcesses(invoke,derived)

  let baseRun
  const steps=[
    ['copy',async()=>{
      await mkdir(source);created.push(source)
      await copyFile(join(original,'mac-ui','ProofDriver.swift'),join(source,'ProofDriver.swift'),constants.COPYFILE_EXCL)
      for(const name of ['arm64-bootstrap-ui-tests.swift','arm64-file-access.swift','arm64-bootstrap-project.yml'])await copyFile(new URL(name,import.meta.url),join(source,name),constants.COPYFILE_EXCL)
    }],
    ['generate',()=>invoke('xcodegen',['generate','--spec',join(source,'arm64-bootstrap-project.yml')],{cwd:source,timeoutMs:TIMEOUTS.generate})],
    ['build',async()=>{
      await mkdir(derived);created.push(derived)
      await invoke('xcodebuild',['build-for-testing','-project',join(source,'DesktopUpdateProof.xcodeproj'),'-scheme','DesktopUpdateProof','-destination','platform=macOS','-derivedDataPath',derived,'CODE_SIGN_IDENTITY=-','DEVELOPMENT_TEAM='],{timeoutMs:TIMEOUTS.build})
    }],
    ['xctestrun',async()=>{
      const runs=(await readdir(products)).filter(name=>name.endsWith('.xctestrun'))
      if(runs.length!==1)throw new Error('Expected exactly one native test-run description')
      const converted=await invoke('/usr/bin/plutil',['-convert','json','-o','-',join(products,runs[0])],{timeoutMs:TIMEOUTS.plist,capture:true})
      baseRun=JSON.parse(String(converted.stdout))
      testTargets(baseRun)
    }],
    ['control-identity',async()=>{
      const application=controlApplication(baseRun,products)
      const identity=await invoke('/usr/bin/plutil',['-extract','CFBundleIdentifier','raw','-o','-',join(application,'Contents','Info.plist')],{timeoutMs:TIMEOUTS.plist,capture:true})
      if(String(identity.stdout).trim()!==CONTROL_IDENTIFIER)throw new Error('The built control is not the owned driver')
    }],
  ]

  const runPhase=async({phase,identifier,kind})=>{
    // Journal failure can bypass the phase summary; only a verified sweep may clear this latch.
    phaseClearancePending=true
    const point=(name,fields={})=>emit('arm64-bootstrap-point',{phase,point:name,...fields})
    const configuration=join(root,`arm64-bootstrap-${phase}-config.json`),stageFile=`${configuration}.stages`
    const resultBundle=join(root,`arm64-bootstrap-${phase}.xcresult`),xctestrun=join(products,`arm64-bootstrap-${phase}.xctestrun`)
    const observation={launchFailed:false,exitCode:null,signal:null,timedOut:false,overflow:false,connected:false,finishAccepted:false}
    const setup={outcome:'ok',exitCode:null},times={},observed=[]
    let recordFailure,childStarted=false
    // Milestones are recorded as they happen, so a phase cut short by the parent's deadline still shows how far it got.
    const observe=(name,fields={})=>{
      times[name]=offset()
      observed.push(point(name,{offsetMs:times[name],...fields}).catch(error=>{recordFailure??=error}))
    }
    let output={caseStarted:false,caseResult:'none',token:'none',runnerSignal:'none'}
    // A fresh token and bridge per phase, so a late request from an earlier runner cannot satisfy this one.
    const token=randomBytes(32).toString('hex')
    let bridge,running,finished
    try {
      await point('begin',{offsetMs:offset()})
      try {
        bridge=await createDriverBridge(token,{commandTimeout:30_000})
        await writeFile(configuration,JSON.stringify({endpoint:bridge.endpoint,token,identifier}),{flag:'wx',mode:0o600});created.push(configuration)
        await writeFile(stageFile,'',{flag:'wx',mode:0o600});created.push(stageFile)
        await writeFile(xctestrun,JSON.stringify(injectConfiguration(baseRun,configuration,stageFile)),{flag:'wx',mode:0o600})
        await invoke('/usr/bin/plutil',['-convert','xml1',xctestrun],{timeoutMs:TIMEOUTS.plist})
      } catch(error) {Object.assign(setup,failureOf(error))}
      if(setup.outcome!=='ok')observation.launchFailed=true
      else {
        // Registered before the race below, so a connection is never lost to an exit in the same turn.
        bridge.connected().then(()=>{observation.connected=true;observe('connected')})
        created.push(resultBundle)
        running=run('xcodebuild',['test-without-building','-xctestrun',xctestrun,'-destination','platform=macOS','-resultBundlePath',resultBundle],{cwd:root,env:environment,timeoutMs:TIMEOUTS.phase,capture:true,onStart:()=>{childStarted=true;observe('spawned')}})
        const settled=running.then(result=>({result}),error=>({error}))
        if(await Promise.race([bridge.connected().then(()=>'connected'),settled.then(()=>'exited')])==='connected') {
          finished=bridge.issue({op:'finish'}).then(()=>{observation.finishAccepted=true;observe('finish-accepted')},()=>{})
          await Promise.race([finished,settled])
        }
        const outcome=await settled
        if(outcome.error){unconfirmedChild=true;observation.launchFailed=!childStarted;observe('termination-unconfirmed')}
        else {
          if(!reportedExit(outcome.result,childStarted))unconfirmedChild=true
          Object.assign(observation,{launchFailed:outcome.result.launchFailed===true,exitCode:exitCodeOf(outcome.result),signal:signalOf(outcome.result),timedOut:outcome.result.timedOut===true,overflow:outcome.result.overflow===true})
          const exited=Number.isSafeInteger(observation.exitCode)||typeof observation.signal==='string'
          const point=exited?'exited':observation.launchFailed&&!childStarted?'launch-failed':'termination-unconfirmed'
          observe(point,{exitCode:observation.exitCode,signal:observation.signal,timedOut:observation.timedOut})
          output=parseTestOutput(`${outcome.result.stdout??''}\n${outcome.result.stderr??''}`)
        }
      }
    } finally {
      // A settled supervisor is not an exit report; retain its result before advancing or deleting inputs.
      if(running)await running.catch(()=>{})
      await bridge?.close()
      await finished
    }
    await Promise.all(observed)
    if(recordFailure)throw recordFailure
    let stages=[],invalid=0,stagesRead=false
    if(!observation.launchFailed)try {({stages,invalid}=parseStages(await readBounded(stageFile),startedAt));stagesRead=true}catch{}
    let lingering=null,processesCleared=false,clearance='direct-child-unconfirmed'
    // A clear derived-directory sweep cannot report how the direct xcodebuild child ended.
    try {lingering=await clearOwned();processesCleared=!unconfirmedChild;if(processesCleared)clearance='verified'}
    catch(error){clearance=cleanupReason(error)}
    if(processesCleared)phaseClearancePending=false
    else clearanceFailed=true
    await emit('arm64-bootstrap-cleanup',{phase,reason:clearance})
    const resolution=stages.find(item=>item.stage==='resolution')
    const {access,...caseFacts}=output
    // A complete-looking prefix is not a complete capture; progress/connection facts can refute the claim.
    // A before-case runner signal also refutes attribution, without rewriting the legacy classification.
    const accessSupported=access&&!RUNNER_SIGNALS.some(signal=>signal.beforeCase&&signal.code===caseFacts.runnerSignal)&&!observation.overflow&&!observation.timedOut&&!observation.launchFailed&&observation.signal===null&&Number.isSafeInteger(observation.exitCode)&&observation.exitCode!==0&&
      !observation.connected&&!observation.finishAccepted&&stagesRead&&invalid===0&&
      (access.operation==='stage-open'?stages.length===0:stages.length===1&&stages[0].stage==='test-entry')
    const result={
      phase,kind,category:classifyPhase({...observation,...caseFacts,stages,stagesRead}),setup:setup.outcome,setupExitCode:setup.exitCode,
      ...observation,...caseFacts,...(accessSupported?{access}:{}),resolvable:resolution?resolution.detail===1:null,
      stagesRead,stages,invalidStageLines:invalid,processesCleared,ownedProcesses:lingering,
      offsetsMs:{spawned:times.spawned??null,connected:times.connected??null,finishAccepted:times['finish-accepted']??null,exited:times.exited??null},
    }
    if(result.access)await emit('arm64-bootstrap-access',{phase,...result.access})
    for(const item of stages)await emit('arm64-bootstrap-stage',{phase,...item})
    await emit('arm64-bootstrap-phase',{
      phase,category:result.category,setup:result.setup,setupExitCode:result.setupExitCode,exitCode:result.exitCode,signal:result.signal,
      timedOut:result.timedOut,overflow:result.overflow,connected:result.connected,finishAccepted:result.finishAccepted,caseStarted:result.caseStarted,
      caseResult:result.caseResult,token:result.token,runnerSignal:result.runnerSignal,resolvable:result.resolvable,stagesRead,
      stageCount:stages.length,invalidStageLines:invalid,processesCleared,ownedProcesses:lingering,
    })
    return result
  }

  try {
    let prepared=true
    for(const [step,operation] of steps) {
      await emit('arm64-bootstrap-step',{step,outcome:'begin',offsetMs:offset()})
      try {await operation()}
      catch(error) {
        const {outcome,exitCode}=failureOf(error)
        summary.prepare={outcome,step,exitCode}
        await emit('arm64-bootstrap-step',{step,outcome,offsetMs:offset(),exitCode})
        prepared=false
        break
      }
      await emit('arm64-bootstrap-step',{step,outcome:'ok',offsetMs:offset()})
    }
    if(prepared) {
      for(const phase of PHASES) {
        // A new phase must fit before the active cutoff; read-only sweeps cannot extend it.
        if(ctx.admit&&!ctx.admit(TIMEOUTS.plist+TIMEOUTS.phase))break
        const result=await runPhase(phase)
        summary.phases.push(result)
        // A runner that may still be alive could disturb the next phase, so the comparison stops here.
        if(!result.processesCleared)break
      }
      summary.interpretation=interpret(summary.phases)
    }
  } finally {
    // A phase whose runner was never confirmed gone keeps cleanup failed, whatever the last sweep finds.
    let clean=!unconfirmedChild&&!phaseClearancePending&&!clearanceFailed&&summary.phases.every(phase=>phase.processesCleared)
    let clearance=clean?'verified':'prior-clearance-failed'
    try {summary.ownedProcesses=await clearOwned();clean&&=!unconfirmedChild;if(unconfirmedChild)clearance='direct-child-unconfirmed'}
    catch(error){clean=false;clearance=cleanupReason(error)}
    summary.privateCleanup=clean?'complete':'held-live-child'
    // An unverifiable runner sweep must not erase configuration or products a runner may still use.
    if(clean)for(const path of created.reverse())try{await rm(path,{recursive:true,force:true})}catch{clean=false;summary.privateCleanup='incomplete';clearance='private-removal-failed'}
    summary.cleanup=clean?'complete':'failed'
    await emit('arm64-bootstrap-cleanup',{phase:'final',reason:clearance})
    await emit('arm64-bootstrap-result',{interpretation:summary.interpretation,cleanup:summary.cleanup,ownedProcesses:summary.ownedProcesses})
  }
  return summary
}
