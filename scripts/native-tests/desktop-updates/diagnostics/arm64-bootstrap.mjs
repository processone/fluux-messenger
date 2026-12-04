// arm64 bootstrap diagnostic. In the hosted Apple Silicon runs of the original journey, the UI driver
// ended before its first authenticated exchange; where the exit code was kept, xcodebuild
// test-without-building returned 65, which only says the test failed. This
// probe rebuilds only the small UI-test driver and replays the original bootstrap (configuration
// load, bundle-identifier proxy, first exchange) with stage markers, so the failing step is located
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

export const STAGES=Object.freeze(['test-entry','config-loaded','proxy-start','resolution','proxy-done','exchange-start','exchange-done','exchange-error','finish-acknowledged'])
export const TOKENS=Object.freeze(['config-env-missing','stage-file-unavailable','stage-write-failed','config-unreadable','config-invalid','exchange-failed','command-invalid','finish-not-accepted','deadline-expired'])
const CONFIGURATION_TOKENS=['config-env-missing','stage-file-unavailable','config-unreadable','config-invalid']
export const CATEGORIES=Object.freeze(['passed','launch-failed','runner-failure','configuration-failure','application-proxy-failure','exchange-failure','finish-failure','unlocated','inconsistent'])
export const INTERPRETATIONS=Object.freeze(['prepare-failed','not-reproduced','original-specific','order-dependent','control-failed','inconclusive'])
const STEPS=['copy','generate','build','xctestrun','control-identity']
const STEP_OUTCOMES=['begin','ok','failed','timed-out']
const POINTS=['begin','spawned','connected','finish-accepted','exited']
const SIGNALS=['SIGTERM','SIGKILL','SIGINT','SIGABRT','SIGSEGV','SIGBUS','SIGTRAP','SIGHUP','other']
const CASE_RESULTS=['none','passed','failed']

export const LIMITATIONS=Object.freeze([
  'Bootstrap only: no Fluux build, installation, launch or update, so it proves no updater behavior.',
  'Unlike the failed runs, no Fluux candidate was built on this runner, so the production identifier is unregistered here.',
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

// The original's injection: FLUUX_PROOF_CONFIG merged into the single UI test target's EnvironmentVariables.
// It returns a copy because one built run description serves every phase.
export function injectConfiguration(run,configuration) {
  const copy=structuredClone(run)
  const [target]=testTargets(copy)
  target.EnvironmentVariables={...target.EnvironmentVariables,FLUUX_PROOF_CONFIG:configuration}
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

// Parallel-testing output has no "started" line, so a passed or failed line also proves the case started.
export function parseTestOutput(text) {
  let caseStarted=false,caseResult='none',token='none'
  for(const [,state] of text.matchAll(CASE_LINE)) {
    caseStarted=true
    if(state!=='started')caseResult=state
  }
  for(const [,code] of text.matchAll(TOKEN_TEXT))if(TOKENS.includes(code)){token=code;break}
  return {caseStarted,caseResult,token}
}

// Locates the failing step from the stage file first, the bridge's authenticated connection second
// and the xcodebuild case lines and tokens last. The exit code is kept by the caller but never
// chooses a category: 65 only says that the test failed.
export function classifyPhase({launchFailed=false,exitCode,connected,finishAccepted,caseStarted,caseResult,token,stages,stagesRead=true}) {
  if(launchFailed)return 'launch-failed'
  if(!stagesRead)return 'unlocated'
  const reached=new Set(stages.map(item=>item.stage))
  const configurationToken=CONFIGURATION_TOKENS.includes(token)
  if(configurationToken&&reached.has('config-loaded'))return 'inconsistent'
  if(token==='stage-write-failed')return 'unlocated'
  if(connected) {
    // proxy-done is written before the first request, so a connection without it means the stages are unreliable.
    if(!reached.has('proxy-done'))return 'inconsistent'
    return finishAccepted&&exitCode===0&&caseResult==='passed'&&reached.has('finish-acknowledged')?'passed':'finish-failure'
  }
  // The test cannot pass or receive a command without the host seeing its authenticated request.
  if(exitCode===0||caseResult==='passed'||reached.has('exchange-done')||reached.has('finish-acknowledged'))return 'inconsistent'
  if(reached.has('proxy-done'))return 'exchange-failure'
  if(reached.has('proxy-start'))return 'application-proxy-failure'
  // Only a stage write separates config-loaded from proxy-start.
  if(reached.has('config-loaded'))return 'unlocated'
  if(reached.has('test-entry')||configurationToken)return 'configuration-failure'
  if(caseStarted)return 'unlocated'
  return token==='none'?'runner-failure':'inconsistent'
}

const LOCATED_FAILURES=['runner-failure','configuration-failure','application-proxy-failure','exchange-failure','finish-failure']

export function interpret(phases) {
  const category=Object.fromEntries(phases.map(item=>[item.phase,item.category]))
  const first=category['original-first'],control=category.control,after=category['original-after-control']
  if(!first||!control||!after)return 'inconclusive'
  if(control!=='passed')return 'control-failed'
  if(first==='passed'&&after==='passed')return 'not-reproduced'
  if(LOCATED_FAILURES.includes(first)&&after==='passed')return 'order-dependent'
  if(LOCATED_FAILURES.includes(first)&&first===after)return 'original-specific'
  return 'inconclusive'
}

const RECORDS={
  'arm64-bootstrap-step':{step:STEPS,outcome:STEP_OUTCOMES,offsetMs:'integer',exitCode:'integer'},
  'arm64-bootstrap-point':{phase:PHASES.map(item=>item.phase),point:POINTS,offsetMs:'integer',exitCode:'integer',signal:SIGNALS,timedOut:'boolean'},
  'arm64-bootstrap-stage':{phase:PHASES.map(item=>item.phase),stage:STAGES,offsetMs:'integer',detail:'integer'},
  'arm64-bootstrap-phase':{phase:PHASES.map(item=>item.phase),category:CATEGORIES,exitCode:'integer',signal:SIGNALS,timedOut:'boolean',connected:'boolean',finishAccepted:'boolean',caseStarted:'boolean',caseResult:CASE_RESULTS,token:[...TOKENS,'none'],resolvable:'boolean',stagesRead:'boolean',stageCount:'integer',invalidStageLines:'integer',ownedProcesses:'integer'},
  'arm64-bootstrap-result':{interpretation:INTERPRETATIONS,cleanup:['complete','failed'],ownedProcesses:'integer'},
}

// Every record passes through here, so no path, token or process output can reach the journal.
export function safeRecord(event,fields={}) {
  if(!Object.hasOwn(RECORDS,event))throw new Error('Unknown arm64 bootstrap record')
  const rules=RECORDS[event],value={event}
  for(const [name,field] of Object.entries(fields)) {
    if(field===undefined||field===null)continue
    const rule=Object.hasOwn(rules,name)?rules[name]:undefined
    const valid=Array.isArray(rule)?rule.includes(field):rule==='boolean'?typeof field==='boolean':rule==='integer'&&Number.isSafeInteger(field)
    if(!valid)throw new Error('Unsafe arm64 bootstrap record field')
    value[name]=field
  }
  return value
}

// ps -axo pid=,comm= prints full executable paths on macOS; only children of our private folder match.
export function ownedPids(listing,folder) {
  return listing.split('\n').flatMap(row=>{
    const match=/^\s*(\d+)\s+(.+)$/.exec(row)
    return match&&match[2].startsWith(folder+sep)?[Number(match[1])]:[]
  })
}

const exitCodeOf=result=>Number.isSafeInteger(result?.exitCode)?result.exitCode:null
const signalOf=result=>typeof result?.signal==='string'?(SIGNALS.includes(result.signal)?result.signal:'other'):null

class StepFailure extends Error {
  constructor(outcome,exitCode) {super('arm64 bootstrap preparation failed');this.outcome=outcome;this.exitCode=exitCode}
}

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
  const summary={probe:'arm64-bootstrap',prepare:{outcome:'ok'},phases:[],interpretation:'prepare-failed',cleanup:'failed',ownedProcesses:0,limitations:[...LIMITATIONS]}

  const invoke=async(program,args,options)=>{
    const result=await run(program,args,{cwd:root,env:environment,...options})
    if(result.timedOut||result.exitCode!==0)throw new StepFailure(result.timedOut?'timed-out':'failed',exitCodeOf(result))
    return result
  }
  const sweep=async()=>{
    const listing=await invoke('/bin/ps',['-axo','pid=,comm='],{timeoutMs:TIMEOUTS.processes,capture:true})
    const pids=ownedPids(String(listing.stdout??''),derived)
    // Listed moments earlier from our private folder; macOS does not reuse a process number that quickly.
    for(const pid of pids)try{process.kill(pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw error}
    return pids.length
  }
  // Returns how many owned runner processes outlived their xcodebuild; throws if any survive the wait.
  const clearOwnedProcesses=async()=>{
    const found=await sweep(),deadline=performance.now()+TIMEOUTS.processes
    while(await sweep()!==0) {
      if(performance.now()>=deadline)throw new Error('Owned runner processes remain')
      await delay(100)
    }
    return found
  }

  let baseRun
  const steps=[
    ['copy',async()=>{
      await mkdir(source);created.push(source)
      await copyFile(join(original,'mac-ui','ProofDriver.swift'),join(source,'ProofDriver.swift'),constants.COPYFILE_EXCL)
      for(const name of ['arm64-bootstrap-ui-tests.swift','arm64-bootstrap-project.yml'])await copyFile(new URL(name,import.meta.url),join(source,name),constants.COPYFILE_EXCL)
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
    const point=(name,fields={})=>emit('arm64-bootstrap-point',{phase,point:name,...fields})
    const configuration=join(root,`arm64-bootstrap-${phase}-config.json`),stageFile=`${configuration}.stages`
    const resultBundle=join(root,`arm64-bootstrap-${phase}.xcresult`),xctestrun=join(products,`arm64-bootstrap-${phase}.xctestrun`)
    const observation={launchFailed:false,exitCode:null,signal:null,timedOut:false,connected:false,finishAccepted:false}
    const times={}
    let output={caseStarted:false,caseResult:'none',token:'none'}
    // A fresh token and bridge per phase, so a late request from an earlier runner cannot satisfy this one.
    const token=randomBytes(32).toString('hex')
    const bridge=await createDriverBridge(token,{commandTimeout:30_000})
    let running,finished
    try {
      await point('begin',{offsetMs:offset()})
      let ready=true
      try {
        await writeFile(configuration,JSON.stringify({endpoint:bridge.endpoint,token,identifier}),{flag:'wx',mode:0o600});created.push(configuration)
        await writeFile(stageFile,'',{flag:'wx',mode:0o600});created.push(stageFile)
        await writeFile(xctestrun,JSON.stringify(injectConfiguration(baseRun,configuration)),{flag:'wx',mode:0o600})
        await invoke('/usr/bin/plutil',['-convert','xml1',xctestrun],{timeoutMs:TIMEOUTS.plist})
      } catch {ready=false}
      if(!ready)observation.launchFailed=true
      else {
        // Registered before the race below, so a connection is never lost to an exit in the same turn.
        bridge.connected().then(()=>{observation.connected=true;times.connected??=offset()})
        created.push(resultBundle)
        running=run('xcodebuild',['test-without-building','-xctestrun',xctestrun,'-destination','platform=macOS','-resultBundlePath',resultBundle],{cwd:root,env:environment,timeoutMs:TIMEOUTS.phase,capture:true,onStart:()=>{times.spawned=offset()}})
        const settled=running.then(result=>({result}),error=>({error}))
        if(await Promise.race([bridge.connected().then(()=>'connected'),settled.then(()=>'exited')])==='connected') {
          finished=bridge.issue({op:'finish'}).then(()=>{observation.finishAccepted=true;times.finishAccepted=offset()},()=>{})
          await Promise.race([finished,settled])
        }
        const outcome=await settled
        times.exited=offset()
        if(outcome.error)observation.launchFailed=true
        else {
          Object.assign(observation,{exitCode:exitCodeOf(outcome.result),signal:signalOf(outcome.result),timedOut:outcome.result.timedOut===true})
          output=parseTestOutput(`${outcome.result.stdout??''}\n${outcome.result.stderr??''}`)
        }
      }
    } finally {
      // The child is bounded by its own timeout; waiting for it keeps it from outliving the phase.
      if(running)await running.catch(()=>{})
      await bridge.close()
      await finished
    }
    let stages=[],invalid=0,stagesRead=false
    if(!observation.launchFailed)try {({stages,invalid}=parseStages(await readBounded(stageFile),startedAt));stagesRead=true}catch{}
    let lingering=null
    try {lingering=await clearOwnedProcesses()}catch{}
    const resolution=stages.find(item=>item.stage==='resolution')
    const result={
      phase,kind,category:classifyPhase({...observation,...output,stages,stagesRead}),
      ...observation,...output,resolvable:resolution?resolution.detail===1:null,
      stagesRead,stages,invalidStageLines:invalid,ownedProcesses:lingering,
      offsetsMs:{spawned:times.spawned??null,connected:times.connected??null,finishAccepted:times.finishAccepted??null,exited:times.exited??null},
    }
    if(times.spawned!==undefined)await point('spawned',{offsetMs:times.spawned})
    if(times.connected!==undefined)await point('connected',{offsetMs:times.connected})
    if(times.finishAccepted!==undefined)await point('finish-accepted',{offsetMs:times.finishAccepted})
    if(times.exited!==undefined)await point('exited',{offsetMs:times.exited,exitCode:result.exitCode,signal:result.signal,timedOut:result.timedOut})
    for(const item of stages)await emit('arm64-bootstrap-stage',{phase,...item})
    await emit('arm64-bootstrap-phase',{
      phase,category:result.category,exitCode:result.exitCode,signal:result.signal,timedOut:result.timedOut,connected:result.connected,
      finishAccepted:result.finishAccepted,caseStarted:result.caseStarted,caseResult:result.caseResult,token:result.token,
      resolvable:result.resolvable,stagesRead,stageCount:stages.length,invalidStageLines:invalid,ownedProcesses:lingering,
    })
    return result
  }

  try {
    let prepared=true
    for(const [step,operation] of steps) {
      await emit('arm64-bootstrap-step',{step,outcome:'begin',offsetMs:offset()})
      try {await operation()}
      catch(error) {
        const outcome=error instanceof StepFailure?error.outcome:'failed',exitCode=error instanceof StepFailure?error.exitCode:null
        summary.prepare={outcome,step,exitCode}
        await emit('arm64-bootstrap-step',{step,outcome,offsetMs:offset(),exitCode})
        prepared=false
        break
      }
      await emit('arm64-bootstrap-step',{step,outcome:'ok',offsetMs:offset()})
    }
    if(prepared) {
      for(const phase of PHASES)summary.phases.push(await runPhase(phase))
      summary.interpretation=interpret(summary.phases)
    }
  } finally {
    let clean=true
    try {summary.ownedProcesses=await clearOwnedProcesses()}catch{clean=false}
    for(const path of created.reverse())try{await rm(path,{recursive:true,force:true})}catch{clean=false}
    summary.cleanup=clean?'complete':'failed'
    await emit('arm64-bootstrap-result',{interpretation:summary.interpretation,cleanup:summary.cleanup,ownedProcesses:summary.ownedProcesses})
  }
  return summary
}
