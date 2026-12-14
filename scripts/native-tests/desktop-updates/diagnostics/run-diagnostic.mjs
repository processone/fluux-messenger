import {execFileSync} from 'node:child_process'
import {appendFile,mkdir,mkdtemp,rename,rm,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {processRunner,JOB_BUDGET} from './diagnostic-process.mjs'
import {runArm64Bootstrap,safeRecord,INTERPRETATIONS} from './arm64-bootstrap.mjs'
import {runWindowsPreServices,safeEvent} from './windows-pre-services.mjs'
import {WINDOWS_ARTIFACT,downloadDiagnosticArtifact} from './diagnostic-artifact.mjs'

export const CHECKS=Object.freeze(['arm64-bootstrap','windows-pre-services'])
export function requireDiagnostic({env=process.env,platform=process.platform,arch=process.arch,head}={}) {
  const check=env.DESKTOP_UPDATE_DIAGNOSTIC
  if(!CHECKS.includes(check)||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||env.GITHUB_REPOSITORY!=='processone/fluux-messenger'||!/^refs\/heads\/tmp\/check-updater-diagnostics(?:-[a-z0-9]+)?$/.test(env.GITHUB_REF??'')||!/^[a-f0-9]{40}$/.test(env.EXPECTED_DIAGNOSTIC_HEAD??'')||env.GITHUB_SHA!==env.EXPECTED_DIAGNOSTIC_HEAD||head!==env.EXPECTED_DIAGNOSTIC_HEAD)throw new Error('Reviewed hosted diagnostic required')
  if(check==='arm64-bootstrap'?(platform!=='darwin'||arch!=='arm64'):(platform!=='win32'||arch!=='x64'))throw new Error('Wrong diagnostic runner')
  return check
}

export function jobStart(reading,{check,head,runId,now=Date.now()}) {
  const matches=reading?.jobs?.filter(job=>job.name===`${check} diagnostic only`&&job.head_sha===head&&job.run_id===runId&&job.status==='in_progress')
  if(matches?.length!==1)throw new Error('Unverified diagnostic job clock')
  const started=Date.parse(matches[0].started_at)
  if(!Number.isSafeInteger(started)||started>now||now-started>=JOB_BUDGET.jobMs)throw new Error('Unverified diagnostic job clock')
  return started
}

export async function recordJobClock(env=process.env) {
  const sourceRoot=resolve(fileURLToPath(new URL('../../../..',import.meta.url)))
  const head=execFileSync('git',['rev-parse','HEAD'],{cwd:sourceRoot,encoding:'utf8'}).trim()
  const check=requireDiagnostic({env,head})
  if(!/^\d+$/.test(env.GITHUB_RUN_ID??'')||!/^\d+$/.test(env.GITHUB_RUN_ATTEMPT??'')||!env.GITHUB_TOKEN)throw new Error('Unverified diagnostic job clock')
  const response=await fetch(`https://api.github.com/repos/processone/fluux-messenger/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`,{headers:{Authorization:`Bearer ${env.GITHUB_TOKEN}`,Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(10_000)})
  if(!response.ok)throw new Error('Unverified diagnostic job clock')
  const started=jobStart(await response.json(),{check,head,runId:Number(env.GITHUB_RUN_ID)})
  await appendFile(env.GITHUB_ENV,`DIAGNOSTIC_JOB_STARTED_MS=${started}\n`)
}

export function selectRecord(check,value) {
  if(check==='windows-pre-services')return safeEvent(value)
  if(check==='arm64-bootstrap') {
    const {event,...fields}=value
    return safeRecord(event,fields)
  }
  throw new Error('Unknown diagnostic')
}

export function selectSummary(check,value) {
  if(check==='arm64-bootstrap') {
    if(!INTERPRETATIONS.includes(value?.interpretation)||!['complete','failed'].includes(value.cleanup)||!['complete','incomplete','held-live-child'].includes(value.privateCleanup))throw new Error('Unsafe diagnostic summary')
    const observed=value.phases.filter(phase=>phase.setup==='ok'&&!phase.launchFailed&&(Number.isSafeInteger(phase.exitCode)||typeof phase.signal==='string'))
    const started=value.phases.some(phase=>Number.isSafeInteger(phase.offsetsMs?.spawned))
    return {interpretation:value.interpretation,cleanup:value.cleanup,privateCleanup:value.privateCleanup,execution:observed.length===3?'complete':observed.length||started?'partial':'not-started'}
  }
  if(check==='windows-pre-services') {
    const kept=safeEvent({event:'probe-end',finding:value?.finding,restoration:value?.restoration,privateCleanup:value?.privateCleanup})
    if(!['complete','failed'].includes(value.journal))throw new Error('Unsafe diagnostic summary')
    const observed=value.inspect?.outcome!=='not-run'&&value.inspect?.launchFailed===false
    return {...kept,journal:value.journal,execution:!observed?'not-started':value.stopped||value.finding==='trust-not-run'?'partial':'complete'}
  }
  throw new Error('Unknown diagnostic')
}

// Restoration permission is per invocation, never a global switch that extends later active work.
export function restorationCommand(check,sourceRoot,program,args) {
  if(check==='arm64-bootstrap')return program==='/bin/ps'&&JSON.stringify(args)===JSON.stringify(['-axo','pid=,comm='])
  if(check!=='windows-pre-services'||program!=='powershell.exe')return false
  const file=args[args.indexOf('-File')+1],action=args[args.indexOf('-Action')+1]
  return file===join(sourceRoot,'scripts/native-tests/desktop-updates/windows-resources.ps1')?action==='untrust'
    :file===fileURLToPath(new URL('./windows-pre-services.ps1',import.meta.url))&&['authority','owned-windows'].includes(action)
}

export async function executeDiagnostic({check,head,sourceRoot,temp,jobStartedAt,probe,runner=processRunner({jobStartedAt})}) {
  if(!CHECKS.includes(check))throw new Error('Unknown diagnostic')
  const output=join(temp,'desktop-update-diagnostic-evidence')
  await mkdir(output,{mode:0o700})
  const root=await mkdtemp(join(temp,'desktop-update-diagnostic-private-'))
  const artifactRoot=join(root,'candidates')
  let tail=Promise.resolve(),journalFailed=false,summary,receipt,failed=false,privateCleanup='complete'
  const record=value=>{
    const safe=selectRecord(check,value)
    const next=tail.then(async()=>{
      if(journalFailed)throw new Error('Diagnostic journal failed')
      try{await appendFile(join(output,'events.jsonl'),JSON.stringify({...safe,jobElapsedMs:Math.max(0,Date.now()-jobStartedAt)})+'\n',{mode:0o600})}
      catch{journalFailed=true;throw new Error('Diagnostic journal failed')}
    })
    tail=next.catch(()=>{})
    return next
  }
  const run=(program,args,options)=>{
    if(options?.restoration&&!restorationCommand(check,sourceRoot,program,args))throw new Error('Invalid diagnostic restoration command')
    return runner.run(program,args,options)
  }
  try {
    if(check==='windows-pre-services'&&!probe) {
      await mkdir(artifactRoot)
      const archive=join(temp,'desktop-update-diagnostic-input','candidates.zip')
      const extracted=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command','Expand-Archive -LiteralPath $env.DIAGNOSTIC_ARCHIVE -DestinationPath $env.DIAGNOSTIC_DESTINATION'],{cwd:root,env:{...process.env,DIAGNOSTIC_ARCHIVE:archive,DIAGNOSTIC_DESTINATION:artifactRoot},timeoutMs:60_000})
      if(extracted.exitCode!==0||extracted.timedOut)throw new Error('Diagnostic extraction failed')
    }
    const value=await (probe??(check==='arm64-bootstrap'?runArm64Bootstrap:runWindowsPreServices))({root,evidence:output,artifactRoot,sourceRoot,record,run,admit:runner.admit,remainingMs:runner.remainingMs})
    summary=selectSummary(check,value)
    failed=summary.execution!=='complete'||(check==='arm64-bootstrap'?summary.cleanup!=='complete':summary.journal!=='complete'||!['verified-absent','not-applicable'].includes(summary.restoration)||summary.privateCleanup!=='complete')
  } catch {failed=true}
  finally {
    await runner.stop()
    await tail
    if(journalFailed)failed=true
    // A verified direct-child exit does not establish that an escaped XCTest runner is gone.
    if(runner.unconfirmed||!summary||summary.privateCleanup!=='complete'){privateCleanup=summary?.privateCleanup==='held-live-child'||runner.unconfirmed?'held-live-child':'held-unverified';failed=true}
    else {
      try{await rm(root,{recursive:true,force:true})}catch{privateCleanup='failed';failed=true}
      await rm(join(temp,'desktop-update-diagnostic-input'),{recursive:true,force:true}).catch(()=>{privateCleanup='failed';failed=true})
    }
    receipt={check,head,jobElapsedMs:Math.max(0,Date.now()-jobStartedAt),activeCutoffMs:JOB_BUDGET.activeMs,restoreCutoffMs:JOB_BUDGET.restoreMs,evidenceCutoffMs:JOB_BUDGET.evidenceMs,completed:summary?.execution==='complete',journal:journalFailed?'failed':'complete',privateCleanup,failed,summary:summary??null,...(check==='windows-pre-services'?{candidateSource:WINDOWS_ARTIFACT.head,artifact:WINDOWS_ARTIFACT.id}:{}),qualification:'diagnostic-only-no-product-qualification'}
    const temporary=join(output,'receipt.tmp')
    await writeFile(temporary,JSON.stringify(receipt,null,2)+'\n',{flag:'wx',mode:0o600})
    await rename(temporary,join(output,'receipt.json'))
  }
  return {receipt,exitCode:failed?1:0}
}

async function withinJobDeadline(jobStartedAt,runner,work,cutoffMs) {
  const remaining=jobStartedAt+cutoffMs-Date.now()-JOB_BUDGET.killMs
  if(remaining<=0)throw new Error('Diagnostic deadline expired')
  let expired=false
  // Setup leaves the restoration reserve intact; native execution leaves upload and finalization intact.
  // Both cutoffs include shutdown time, even when the work never settles.
  const timer=setTimeout(()=>{expired=true;runner.stop().finally(()=>process.exit(1))},remaining)
  try {
    const result=await work()
    if(expired)throw new Error('Diagnostic deadline expired')
    return result
  } finally {clearTimeout(timer)}
}

export const withinEvidenceDeadline=(started,runner,work)=>withinJobDeadline(started,runner,work,JOB_BUDGET.evidenceMs)
export const withinActiveDeadline=(started,runner,work)=>withinJobDeadline(started,runner,work,JOB_BUDGET.activeMs)

export async function prepareDiagnostic({check,jobStartedAt,env=process.env,runner=processRunner({jobStartedAt}),download=downloadDiagnosticArtifact}) {
  if(!CHECKS.includes(check))throw new Error('Unknown diagnostic')
  try {
    await withinActiveDeadline(jobStartedAt,runner,async()=>{
      if(check==='arm64-bootstrap') {
        const result=await runner.run('/bin/bash',['-c','command -v xcodegen || brew install xcodegen'],{env:{...env,HOMEBREW_NO_AUTO_UPDATE:'1'},timeoutMs:120_000})
        if(result.exitCode!==0||result.timedOut)throw new Error('Diagnostic generator setup failed')
      } else await download(env,{signal:AbortSignal.timeout(runner.remainingMs())})
    })
  } finally {await runner.stop()}
}

export async function runDiagnostic({prepareOnly=false}={}) {
  const sourceRoot=resolve(fileURLToPath(new URL('../../../..',import.meta.url)))
  const head=execFileSync('git',['rev-parse','HEAD'],{cwd:sourceRoot,encoding:'utf8'}).trim()
  const check=requireDiagnostic({head})
  if(!/^\d{13}$/.test(process.env.DIAGNOSTIC_JOB_STARTED_MS??''))throw new Error('Unverified diagnostic job clock')
  const jobStartedAt=Number(process.env.DIAGNOSTIC_JOB_STARTED_MS),runner=processRunner({jobStartedAt})
  if(prepareOnly)return prepareDiagnostic({check,jobStartedAt,runner})
  const result=await withinEvidenceDeadline(jobStartedAt,runner,()=>executeDiagnostic({sourceRoot,check,head,temp:resolve(process.env.RUNNER_TEMP),jobStartedAt,runner}))
  process.exitCode=result.exitCode
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  (process.argv[2]==='--clock'?recordJobClock():runDiagnostic({prepareOnly:process.argv[2]==='--prepare'})).catch(()=>{console.error('Reviewed diagnostic failed before a safe receipt could be kept');process.exitCode=1})
}
