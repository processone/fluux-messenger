// Windows pre-services diagnostic for the desktop updater proof.
// Hosted run 47085909725 wrote all twelve package identities and then left no events, so this probe repeats
// only the original controller's next native steps before services: inspect through process exit, then
// trust and removal of a disposable authority in CurrentUser Root. Feed mapping, services, claim, reset,
// uninstall and installers stay out of scope, so a clean result cannot speak for those stages.
//
// Usage: await runWindowsPreServices({root,evidence,artifactRoot,sourceRoot,record,run})
// - artifactRoot: extracted candidate archive of that run (updater-public-key.txt plus one folder per version).
// - sourceRoot: reviewed source whose candidate catalog and windows-resources.ps1 are used unchanged.
// - run must spawn the program directly from this Node process and pass that child's pid to onStart,
//   because the owned-window observer accepts only a powershell.exe whose parent is this process.
// The returned summary holds only enums, integers, booleans and null; nothing is written to evidence.
import {lstat,readFile,rm,stat,writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {X509Certificate} from 'node:crypto'
import {isAbsolute,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'

// Run 47085909725 built the pinned archive from this commit; its legacy fixture comes from the workflow's baseline commit.
export const PINNED_CANDIDATE_HEAD='e378f9aa68f254cfbfa6ef0d10b7eba3abbd3924'
export const PINNED_LEGACY_SOURCE='904de3b3e9b4c75c7c908efa3b67b8b9f21e2421'
const PINNED_LEGACY_VERSION='0.19.0'
// Windows package versions that run's inspect wrote, each for an MSI and an NSIS installer.
export const PINNED_PACKAGES=Object.freeze({'0.19.0':'0.19.0','0.19.1':'0.19.127','0.20.0-beta.2':'0.20.2','0.20.0-beta.10':'0.20.10','0.20.0-rc.1':'0.20.32','0.20.0':'0.20.63'})
const FAMILIES=['msi','nsis']

export const TIMEOUTS_MS=Object.freeze({authority:30_000,check:30_000,inspect:90_000,trust:45_000,untrust:45_000,observe:15_000})
const OBSERVE_INTERVAL_MS=1_000
const WATCH_INTERVAL_MS=250
// A monitored operation may still wait for one in-flight observation and one survival check after its deadline.
const monitoredBudget=name=>TIMEOUTS_MS[name]+2*TIMEOUTS_MS.observe
// Child-operation time only; the parent's provisioning, artifact transfer, catalog hashing and finalization are not included.
export const WORST_CASE_MS=TIMEOUTS_MS.authority+3*TIMEOUTS_MS.check+monitoredBudget('inspect')+monitoredBudget('trust')+monitoredBudget('untrust')

const RESOURCE_ACTIONS=['inspect','trust','untrust']
const ERROR_KINDS=['diagnostic-missing','diagnostic-invalid','msi-version-missing','package-version-mismatch','authority-exists','authority-install-failed','authority-ownership-changed','authority-removal-failed','script-other','com-exception','managed-exception']
// Messages windows-resources.ps1 itself throws for these actions; any other native text stays private.
const SCRIPT_FAILURES={
  'MSI version is missing':'msi-version-missing',
  'Native installer version does not match the candidate identity':'package-version-mismatch',
  'The disposable authority already exists':'authority-exists',
  'Authority installation failed':'authority-install-failed',
  'Authority ownership changed':'authority-ownership-changed',
  'Authority removal failed':'authority-removal-failed',
}
const FINDINGS=['not-started','inspect-write-before-child-exit','inspect-stall-before-identities','inspect-failed','trust-not-run','trust-prompt-stall','trust-stall-without-owned-prompt','trust-failed','clean-exits-next-stage-unresolved','probe-error']
// Every summary carries these, so a clean pass is never read as an explanation of the original run.
const LIMITS=Object.freeze(['fresh-runner-not-original-run','original-controller-exception-state-unknown','feed-mapping-and-services-not-exercised','claim-reset-uninstall-and-installers-not-run','windows-outside-owned-child-not-observed'])

const ENUMS={
  event:['probe-begin','candidates-validated','probe-stopped','operation-begin','operation-end','operation-outcome','identities-written','identities-checked','owner-state','owned-window','observer-summary','child-after-end','resource-error','authority-state','private-cleanup','probe-end'],
  operation:['generate-authority','check-authority','inspect','trust','untrust'],
  phase:['before-trust','after-trust','final'],
  outcome:['exited-clean','failed','write-before-exit-timeout','timeout-before-identities','identities-invalid','prompt-stall','stall-no-owned-dialog','stall-owner-unverified'],
  identities:['valid','invalid','missing'],
  owner:['owned','absent','foreign','unknown'],
  authority:['present','absent','unknown'],
  errorKind:ERROR_KINDS,
  reason:['candidates-invalid','unexpected-error'],
  finding:FINDINGS,
  restoration:['verified-absent','authority-present','unverified','not-applicable'],
  privateCleanup:['complete','incomplete'],
}
const COUNTS=['elapsedMs','packages','polls','failedPolls','dialogs','others']
const OPTIONAL_INTEGERS=['exitCode','hresult']
const FLAGS=['timedOut','signalled','launchFailed']
export const RECORD_SCHEMA=Object.freeze({enums:ENUMS,counts:COUNTS,optionalIntegers:OPTIONAL_INTEGERS,flags:FLAGS})

const AUTHORITY_CONFIGURATION=`[req]
distinguished_name=subject
x509_extensions=authority
prompt=no
[subject]
CN=Disposable desktop updater pre-services diagnostic
[authority]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
`

export function requireHostedWindows(env=process.env,platform=process.platform) {
  // Only a disposable GitHub-hosted runner may have its CurrentUser Root store changed; personal computers lack these variables.
  if(platform!=='win32'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted')throw new Error('The Windows pre-services probe runs only on a disposable GitHub-hosted Windows runner')
}

export function safeEvent(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||!ENUMS.event.includes(value.event))throw new Error('Unsafe diagnostic record')
  for(const [name,field] of Object.entries(value)) {
    const valid=Object.hasOwn(ENUMS,name)?ENUMS[name].includes(field)
      :COUNTS.includes(name)?Number.isSafeInteger(field)&&field>=0
        :OPTIONAL_INTEGERS.includes(name)?field===null||Number.isSafeInteger(field)
          :FLAGS.includes(name)&&typeof field==='boolean'
    // The message names no field or value, because a rejected value may be a path or private text.
    if(!valid)throw new Error('Unsafe diagnostic record')
  }
  return {...value}
}

const exactKeys=(value,keys)=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join()===keys.join()
const identityKey=(version,family,packageVersion)=>JSON.stringify([version,family,packageVersion])

export function inspectionPackages(candidates) {
  const expected=Object.entries(PINNED_PACKAGES).flatMap(([version,packageVersion])=>FAMILIES.map(family=>identityKey(version,family,packageVersion)))
  const seen=candidates.map(candidate=>{
    const provenance=candidate?.provenance
    const legacy=provenance?.fixture==='recompiled-legacy-source'
    if(candidate.legacy!==legacy||legacy!==(candidate.version===PINNED_LEGACY_VERSION)||provenance.source!==(legacy?PINNED_LEGACY_SOURCE:PINNED_CANDIDATE_HEAD)||typeof candidate.file!=='string')throw new Error('Candidate provenance is not the pinned archive')
    return identityKey(candidate.version,candidate.family,provenance.packageVersion)
  })
  if(seen.length!==expected.length||new Set(seen).size!==seen.length||!expected.every(key=>seen.includes(key)))throw new Error('Candidates are not the pinned twelve-package set')
  // The same projection the original resource setup wrote, so inspect reads the run's exact configuration.
  return candidates.map(candidate=>({file:candidate.file,family:candidate.family,version:candidate.version,expected:candidate.provenance.packageVersion}))
}

export function identitiesMatch(text,packages) {
  let rows
  try{rows=JSON.parse(text)}catch{return false}
  // inspect writes one row per configured package, in configuration order.
  return Array.isArray(rows)&&rows.length===packages.length&&rows.every((row,index)=>exactKeys(row,['family','packageVersion','version'])
    &&row.version===packages[index].version&&row.family===packages[index].family&&row.packageVersion===packages[index].expected)
}

export function resourceArguments({script,configuration,action,diagnostic}) {
  // claim, reset and uninstall change installer and credential ownership; this probe never reaches them.
  if(!RESOURCE_ACTIONS.includes(action))throw new Error('Resource action outside the pre-services probe')
  return ['-NoProfile','-NonInteractive','-File',script,'-Configuration',configuration,'-Action',action,'-Diagnostic',diagnostic]
}

export function helperArguments(helper,request) {
  const base=['-NoProfile','-NonInteractive','-File',helper,'-Action',request.action]
  const processId=value=>Number.isSafeInteger(value)&&value>0&&value<=2147483647
  if(request.action==='authority'&&/^[0-9A-F]{40}$/.test(request.thumbprint))return [...base,'-Thumbprint',request.thumbprint]
  if(request.action==='owned-windows'&&processId(request.ownerPid)&&processId(request.parentPid)&&Number.isSafeInteger(request.startMs)&&request.startMs>=0)
    return [...base,'-OwnerPid',String(request.ownerPid),'-ParentPid',String(request.parentPid),'-StartMs',String(request.startMs)]
  throw new Error('Invalid pre-services helper request')
}

export function parseAuthorityReport(stdout,thumbprint) {
  const report=JSON.parse(stdout.trim())
  if(!exactKeys(report,['count','thumbprint'])||report.thumbprint!==thumbprint||!Number.isSafeInteger(report.count)||report.count<0)throw new Error('Invalid authority report')
  return report.count===0?'absent':'present'
}

export function parseOwnedWindows(stdout) {
  const report=JSON.parse(stdout.trim())
  const counted=['dialogs','others'].every(name=>Number.isSafeInteger(report?.[name])&&report[name]>=0)
  const owned=report?.owner==='owned'&&Number.isSafeInteger(report.startMs)&&report.startMs>0
  const elsewhere=['absent','foreign'].includes(report?.owner)&&report.startMs===null&&report.dialogs===0&&report.others===0
  if(!exactKeys(report,['dialogs','others','owner','startMs'])||!counted||!(owned||elsewhere))throw new Error('Invalid owned-window report')
  return {owner:report.owner,startMs:report.startMs,dialogs:report.dialogs,others:report.others}
}

export function parseResourceDiagnostic(text,action) {
  const invalid={errorKind:'diagnostic-invalid',hresult:null}
  let details
  try{details=JSON.parse(text)}catch{return invalid}
  if(details?.action!==action||!Array.isArray(details.errors)||!details.errors.length)return invalid
  if(!details.errors.every(item=>typeof item?.type==='string'&&Number.isInteger(item.hresult)&&item.hresult>=-2147483648&&item.hresult<=2147483647))return invalid
  // The script-owned failure states what the script checked; a wrapped COM error carries the installer or store HRESULT.
  const owned=details.errors.find(item=>item.type==='ProofResourceFailure')
  if(owned)return {errorKind:Object.hasOwn(SCRIPT_FAILURES,owned.message)?SCRIPT_FAILURES[owned.message]:'script-other',hresult:owned.hresult}
  const com=details.errors.find(item=>item.type==='System.Runtime.InteropServices.COMException')
  return com?{errorKind:'com-exception',hresult:com.hresult}:{errorKind:'managed-exception',hresult:details.errors[0].hresult}
}

export function classifyInspect({exitCode,timedOut,identities}) {
  if(timedOut)return identities==='valid'?'write-before-exit-timeout':'timeout-before-identities'
  if(exitCode!==0)return 'failed'
  return identities==='valid'?'exited-clean':'identities-invalid'
}

export function classifyStoreChange({exitCode,timedOut,ownerSeen,dialogsMax}) {
  if(timedOut)return dialogsMax>0?'prompt-stall':ownerSeen?'stall-no-owned-dialog':'stall-owner-unverified'
  return exitCode===0?'exited-clean':'failed'
}

// The original controller stops at its first stalled or failed step, so later steps cannot explain the run.
export function firstDivergence({inspect,trust}) {
  const byInspect={'not-run':'not-started','write-before-exit-timeout':'inspect-write-before-child-exit','timeout-before-identities':'inspect-stall-before-identities','failed':'inspect-failed','identities-invalid':'inspect-failed'}
  if(Object.hasOwn(byInspect,inspect))return byInspect[inspect]
  return {'not-run':'trust-not-run','prompt-stall':'trust-prompt-stall','stall-no-owned-dialog':'trust-stall-without-owned-prompt','stall-owner-unverified':'trust-stall-without-owned-prompt','failed':'trust-failed','exited-clean':'clean-exits-next-stage-unresolved'}[trust]
}

export function restorationState({trustAttempted,trustChild,final}) {
  if(!trustAttempted)return 'not-applicable'
  if(final==='present')return 'authority-present'
  // A trust child not known to be gone could still add the authority after the absence check.
  return final==='absent'&&['exited','absent','foreign'].includes(trustChild)?'verified-absent':'unverified'
}

function stopper() {
  let stopped=false
  const waiting=new Set()
  return {
    get stopped(){return stopped},
    stop(){stopped=true;for(const wake of waiting)wake()},
    pause(ms){
      return new Promise(resolve=>{
        if(stopped)return resolve()
        const wake=()=>{clearTimeout(timer);waiting.delete(wake);resolve()}
        const timer=setTimeout(wake,ms)
        waiting.add(wake)
      })
    },
  }
}

// Runs one bounded child operation with persisted begin and end records; with sample, it also observes the
// owned child's windows while it runs, and with identities, it timestamps when that file first appears.
export async function monitorOperation({run,record,operation,phase,program,args,cwd,timeoutMs,capture=false,sample,identities,intervalMs=OBSERVE_INTERVAL_MS}) {
  if(!Number.isFinite(timeoutMs)||timeoutMs<=0)throw new Error('Every pre-services operation needs a finite deadline')
  const tag=phase?{operation,phase}:{operation}
  const result={owner:'unknown',ownerSeen:false,startMs:null,dialogsMax:0,othersMax:0,polls:0,failedPolls:0,identitiesMs:null,afterEnd:'not-checked'}
  const loops=stopper(),tasks=[]
  let failure,pid
  const guarded=work=>work().catch(error=>{failure??=error;loops.stop()})
  const take=async startMs=>{try{return await sample(pid,startMs)}catch{return null}}
  await record({event:'operation-begin',...tag})
  const begin=Date.now(),elapsed=()=>Date.now()-begin
  const observe=async()=>{
    let last={owner:'unknown',dialogs:0,others:0}
    while(!loops.stopped) {
      const value=await take(result.startMs??0)
      result.polls++
      if(!value)result.failedPolls++
      else {
        if(value.owner==='owned'){result.ownerSeen=true;result.startMs??=value.startMs}
        if(value.owner!==last.owner)await record({event:'owner-state',operation,owner:value.owner,elapsedMs:elapsed()})
        if(value.dialogs!==last.dialogs||value.others!==last.others)await record({event:'owned-window',operation,dialogs:value.dialogs,others:value.others,elapsedMs:elapsed()})
        result.dialogsMax=Math.max(result.dialogsMax,value.dialogs)
        result.othersMax=Math.max(result.othersMax,value.others)
        result.owner=value.owner
        last=value
        // An exited or unverifiable child has no windows this probe may observe.
        if(value.owner!=='owned')return
      }
      await loops.pause(intervalMs)
    }
  }
  const watch=async()=>{
    while(!loops.stopped) {
      try {
        if((await stat(identities)).size>0) {
          result.identitiesMs=elapsed()
          await record({event:'identities-written',elapsedMs:result.identitiesMs})
          return
        }
      } catch(error) {if(error.code!=='ENOENT')throw error}
      await loops.pause(WATCH_INTERVAL_MS)
    }
  }
  if(identities)tasks.push(guarded(watch))
  let outcome,elapsedMs
  try {
    outcome=await run(program,args,{cwd,timeoutMs,capture,onStart:started=>{
      if(pid!==undefined||!sample||!Number.isSafeInteger(started?.pid))return
      pid=started.pid
      tasks.push(guarded(observe))
    }})
  } catch {
    // A launch failure is this operation's result; it is recorded below, never its private message.
    outcome={exitCode:null,signal:null,timedOut:false,launchFailed:true}
  } finally {
    elapsedMs=elapsed()
    loops.stop()
    await Promise.all(tasks)
  }
  Object.assign(result,{exitCode:Number.isSafeInteger(outcome.exitCode)?outcome.exitCode:null,timedOut:outcome.timedOut===true,signalled:typeof outcome.signal==='string',launchFailed:outcome.launchFailed===true,elapsedMs,stdout:capture?outcome.stdout:undefined})
  await record({event:'operation-end',...tag,exitCode:result.exitCode,timedOut:result.timedOut,signalled:result.signalled,launchFailed:result.launchFailed,elapsedMs})
  if(sample)await record({event:'observer-summary',operation,polls:result.polls,failedPolls:result.failedPolls})
  if(result.timedOut&&pid!==undefined&&sample) {
    // A deadline only stops waiting; this checks whether the owned child actually went away.
    result.afterEnd=(await take(result.startMs??0))?.owner??'unknown'
    await record({event:'child-after-end',operation,owner:result.afterEnd})
  }
  if(failure)throw failure
  return result
}

function opensslProgram(env=process.env) {
  // Git for Windows ships OpenSSL even where its Unix tools are off PATH; the original proof generated its authority with this copy.
  const candidates=['ProgramFiles','ProgramFiles(x86)','LOCALAPPDATA'].filter(name=>env[name]).map(name=>join(env[name],name==='LOCALAPPDATA'?'Programs/Git/usr/bin/openssl.exe':'Git/usr/bin/openssl.exe'))
  return candidates.find(path=>existsSync(path))??'openssl'
}

const operationBlock=(result,details)=>({exitCode:result.exitCode,timedOut:result.timedOut,launchFailed:result.launchFailed,elapsedMs:result.elapsedMs,owner:result.owner,dialogsMax:result.dialogsMax,othersMax:result.othersMax,polls:result.polls,failedPolls:result.failedPolls,afterEnd:result.afterEnd,errorKind:details.errorKind,hresult:details.hresult})

export async function runWindowsPreServices(ctx) {
  requireHostedWindows()
  for(const name of ['root','evidence','artifactRoot','sourceRoot'])if(typeof ctx?.[name]!=='string'||!isAbsolute(ctx[name]))throw new TypeError(`The pre-services probe needs an absolute ${name}`)
  if(typeof ctx.record!=='function'||typeof ctx.run!=='function')throw new TypeError('The pre-services probe needs record and run')
  const {root,artifactRoot,sourceRoot}=ctx
  const record=async value=>{await ctx.record(safeEvent(value))}
  const resources=join(sourceRoot,'scripts/native-tests/desktop-updates/windows-resources.ps1')
  const helper=fileURLToPath(new URL('./windows-pre-services.ps1',import.meta.url))
  for(const script of [resources,helper]) {
    const metadata=await lstat(script)
    if(!metadata.isFile()||metadata.isSymbolicLink())throw new Error('Pre-services scripts must be regular files')
  }
  const {candidateCatalog}=await import(pathToFileURL(join(sourceRoot,'scripts/native-tests/desktop-updates/candidate-catalog.mjs')).href)
  const files=Object.fromEntries(['openssl.cnf','authority.key','authority.pem','resources.json','identities.json','inspect-failure.json','trust-failure.json','untrust-failure.json'].map(name=>[name,join(root,`pre-services-${name}`)]))
  // A leftover identities or diagnostic file would pass for this run's output, and cleanup would delete what it did not create.
  for(const file of Object.values(files))if(existsSync(file))throw new Error('The private scratch folder must start without pre-services files')
  const summary={probe:'windows-pre-services',finding:'not-started',stopped:null,inspect:{outcome:'not-run'},trust:{outcome:'not-run'},untrust:{outcome:'not-run'},authority:{beforeTrust:'not-checked',afterTrust:'not-checked',final:'not-checked'},restoration:'not-applicable',privateCleanup:'complete',limits:LIMITS}
  await record({event:'probe-begin'})
  let packages
  try {
    // The reviewed catalog checks each package's digest and updater signature before any native step.
    packages=inspectionPackages(await candidateCatalog(artifactRoot,{head:PINNED_CANDIDATE_HEAD,platform:'win32',arch:'x64'}))
  } catch {
    // Catalog assertions can quote private paths and digests, so only the typed reason leaves this function.
    summary.stopped='candidates-invalid'
    await record({event:'probe-stopped',reason:'candidates-invalid'})
    await record({event:'probe-end',finding:'not-started',restoration:'not-applicable',privateCleanup:'complete'})
    return summary
  }
  await record({event:'candidates-validated',packages:packages.length})

  const sample=async(pid,startMs)=>{
    const result=await ctx.run('powershell.exe',helperArguments(helper,{action:'owned-windows',ownerPid:pid,parentPid:process.pid,startMs}),{cwd:root,timeoutMs:TIMEOUTS_MS.observe,capture:true})
    return result.timedOut||result.exitCode!==0?null:parseOwnedWindows(result.stdout)
  }
  const operate=options=>monitorOperation({run:ctx.run,record,cwd:root,program:'powershell.exe',...options})
  const resourceAction=action=>operate({operation:action,timeoutMs:TIMEOUTS_MS[action],sample,identities:action==='inspect'?files['identities.json']:undefined,
    args:resourceArguments({script:resources,configuration:files['resources.json'],action,diagnostic:files[`${action}-failure.json`]})})
  const failureDetails=async(action,result)=>{
    if(result.exitCode===0&&!result.timedOut)return {errorKind:null,hresult:null}
    let details
    try{details=parseResourceDiagnostic(await readFile(files[`${action}-failure.json`],'utf8'),action)}
    catch(error) {
      if(error.code!=='ENOENT')throw error
      // A child stopped at its deadline had no chance to write a diagnostic.
      details=result.timedOut||result.launchFailed?{errorKind:null,hresult:null}:{errorKind:'diagnostic-missing',hresult:null}
    }
    if(details.errorKind)await record({event:'resource-error',operation:action,errorKind:details.errorKind,hresult:details.hresult})
    return details
  }
  let thumbprint,trustAttempted=false,trustChild='not-checked',failure
  const checkAuthority=async phase=>{
    const result=await operate({operation:'check-authority',phase,timeoutMs:TIMEOUTS_MS.check,capture:true,args:helperArguments(helper,{action:'authority',thumbprint})})
    let state='unknown'
    // An unreadable report leaves the state unknown, which restoration treats as unverified.
    if(result.exitCode===0&&!result.timedOut)try{state=parseAuthorityReport(result.stdout,thumbprint)}catch{}
    await record({event:'authority-state',phase,authority:state})
    return state
  }
  const generateAuthority=async()=>{
    await writeFile(files['openssl.cnf'],AUTHORITY_CONFIGURATION,{flag:'wx',mode:0o600})
    try {
      const result=await monitorOperation({run:ctx.run,record,cwd:root,operation:'generate-authority',program:opensslProgram(),timeoutMs:TIMEOUTS_MS.authority,
        args:['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',files['openssl.cnf'],'-keyout',files['authority.key'],'-out',files['authority.pem']]})
      if(result.timedOut||result.exitCode!==0)return undefined
      const value=new X509Certificate(await readFile(files['authority.pem'])).fingerprint.replaceAll(':','')
      return /^[0-9A-F]{40}$/.test(value)?value:undefined
    } finally {
      // Trust and removal need only the public certificate, so the private key never outlives generation.
      await rm(files['authority.key'],{force:true})
    }
  }
  try {
    thumbprint=await generateAuthority()
    await writeFile(files['resources.json'],JSON.stringify({authority:thumbprint?files['authority.pem']:null,identities:files['identities.json'],packages}),{flag:'wx',mode:0o600})
    const inspect=await resourceAction('inspect')
    let identities='missing'
    try{identities=identitiesMatch(await readFile(files['identities.json'],'utf8'),packages)?'valid':'invalid'}
    catch(error){if(error.code!=='ENOENT')throw error}
    await record({event:'identities-checked',identities})
    summary.inspect={outcome:classifyInspect({...inspect,identities}),identities,identitiesMs:inspect.identitiesMs,...operationBlock(inspect,await failureDetails('inspect',inspect))}
    await record({event:'operation-outcome',operation:'inspect',outcome:summary.inspect.outcome})
    if(thumbprint) {
      summary.authority.beforeTrust=await checkAuthority('before-trust')
      // Only an authority this probe just created and saw absent is ever trusted, so removal never touches another one.
      if(summary.authority.beforeTrust==='absent') {
        trustAttempted=true
        const trust=await resourceAction('trust')
        trustChild=trust.timedOut?trust.afterEnd:'exited'
        summary.trust={outcome:classifyStoreChange(trust),...operationBlock(trust,await failureDetails('trust',trust))}
        await record({event:'operation-outcome',operation:'trust',outcome:summary.trust.outcome})
      }
    }
  } catch(error) {
    failure=error
  } finally {
    try {
      if(trustAttempted) {
        let final=summary.authority.afterTrust=await checkAuthority('after-trust')
        if(final==='absent')summary.untrust={outcome:'not-needed'}
        else {
          // untrust removes only a single exact-thumbprint match, so an unknown state is safe to attempt.
          const untrust=await resourceAction('untrust')
          summary.untrust={outcome:classifyStoreChange(untrust),...operationBlock(untrust,await failureDetails('untrust',untrust))}
          await record({event:'operation-outcome',operation:'untrust',outcome:summary.untrust.outcome})
          final=await checkAuthority('final')
        }
        summary.authority.final=final
        summary.restoration=restorationState({trustAttempted,trustChild,final})
      }
    } catch(error) {failure??=error}
    let left=0
    for(const file of Object.values(files)) {
      // A failed removal shows up in the existence check that follows.
      await rm(file,{force:true}).catch(()=>{})
      if(await lstat(file).then(()=>true,error=>error.code!=='ENOENT'))left++
    }
    summary.privateCleanup=left?'incomplete':'complete'
    summary.finding=failure?'probe-error':firstDivergence({inspect:summary.inspect.outcome,trust:summary.trust.outcome})
    summary.stopped=failure?'unexpected-error':null
    try {
      await record({event:'private-cleanup',privateCleanup:summary.privateCleanup})
      if(failure)await record({event:'probe-stopped',reason:'unexpected-error'})
      await record({event:'probe-end',finding:summary.finding,restoration:summary.restoration,privateCleanup:summary.privateCleanup})
    } catch(error) {failure??=error}
  }
  if(failure)throw failure
  return summary
}
