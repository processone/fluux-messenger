import {execFileSync} from 'node:child_process'
import {appendFile,mkdir,mkdtemp,rename,rm,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {processRunner} from './diagnostic-process.mjs'
import {runArm64Bootstrap,safeRecord,INTERPRETATIONS} from './arm64-bootstrap.mjs'
import {runWindowsPreServices,safeEvent} from './windows-pre-services.mjs'
import {WINDOWS_ARTIFACT} from './diagnostic-artifact.mjs'

export const CHECKS=Object.freeze(['arm64-bootstrap','windows-pre-services'])
export function requireDiagnostic({env=process.env,platform=process.platform,arch=process.arch,head}={}) {
  const check=env.DESKTOP_UPDATE_DIAGNOSTIC
  if(!CHECKS.includes(check)||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||env.GITHUB_REPOSITORY!=='processone/fluux-messenger'||!/^refs\/heads\/tmp\/check-updater-diagnostics(?:-[a-z0-9]+)?$/.test(env.GITHUB_REF??'')||!/^[a-f0-9]{40}$/.test(env.EXPECTED_DIAGNOSTIC_HEAD??'')||env.GITHUB_SHA!==env.EXPECTED_DIAGNOSTIC_HEAD||head!==env.EXPECTED_DIAGNOSTIC_HEAD)throw new Error('Reviewed hosted diagnostic required')
  if(check==='arm64-bootstrap'?(platform!=='darwin'||arch!=='arm64'):(platform!=='win32'||arch!=='x64'))throw new Error('Wrong diagnostic runner')
  return check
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
    if(!INTERPRETATIONS.includes(value?.interpretation)||!['complete','failed'].includes(value.cleanup))throw new Error('Unsafe diagnostic summary')
    return {interpretation:value.interpretation,cleanup:value.cleanup}
  }
  if(check==='windows-pre-services') {
    const kept=safeEvent({event:'probe-end',finding:value?.finding,restoration:value?.restoration,privateCleanup:value?.privateCleanup})
    if(!['complete','failed'].includes(value.journal))throw new Error('Unsafe diagnostic summary')
    return {...kept,journal:value.journal}
  }
  throw new Error('Unknown diagnostic')
}

export async function runDiagnostic() {
  const sourceRoot=resolve(fileURLToPath(new URL('../../../..',import.meta.url)))
  const head=execFileSync('git',['rev-parse','HEAD'],{cwd:sourceRoot,encoding:'utf8'}).trim()
  const check=requireDiagnostic({head})
  const output=join(resolve(process.env.RUNNER_TEMP),'desktop-update-diagnostic-evidence')
  await mkdir(output,{mode:0o700})
  const root=await mkdtemp(join(resolve(process.env.RUNNER_TEMP),'desktop-update-diagnostic-private-'))
  const artifactRoot=join(root,'candidates')
  const runner=processRunner({activeMs:check==='arm64-bootstrap'?660_000:420_000,cleanupMs:180_000})
  let tail=Promise.resolve(),journalFailed=false,summary,failed=false,privateCleanup='complete'
  const record=value=>{
    const safe=selectRecord(check,value)
    const next=tail.then(async()=>{
      if(journalFailed)throw new Error('Diagnostic journal failed')
      try{await appendFile(join(output,'events.jsonl'),JSON.stringify(safe)+'\n',{mode:0o600})}
      catch{journalFailed=true;throw new Error('Diagnostic journal failed')}
    })
    tail=next.catch(()=>{})
    return next
  }
  const run=async(program,args,options)=>{
    // These are the reviewed probe's exact restoration paths, not permission for new operations.
    if(program==='/bin/ps'||(program==='powershell.exe'&&args.includes('untrust')))runner.beginCleanup()
    return runner.run(program,args,options)
  }
  try {
    if(check==='windows-pre-services') {
      await mkdir(artifactRoot)
      const archive=join(resolve(process.env.RUNNER_TEMP),'desktop-update-diagnostic-input','candidates.zip')
      // The downloader verified the complete immutable ZIP before any extraction or native call.
      const extracted=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command','Expand-Archive -LiteralPath $env.DIAGNOSTIC_ARCHIVE -DestinationPath $env.DIAGNOSTIC_DESTINATION'],{cwd:root,env:{...process.env,DIAGNOSTIC_ARCHIVE:archive,DIAGNOSTIC_DESTINATION:artifactRoot},timeoutMs:60_000})
      await rm(archive,{force:true})
      if(extracted.exitCode!==0||extracted.timedOut)throw new Error('Diagnostic extraction failed')
    }
    const value=await (check==='arm64-bootstrap'?runArm64Bootstrap:runWindowsPreServices)({root,evidence:output,artifactRoot,sourceRoot,record,run})
    summary=selectSummary(check,value)
    failed=check==='arm64-bootstrap'?summary.cleanup!=='complete':summary.journal!=='complete'||!['verified-absent','not-applicable'].includes(summary.restoration)||summary.privateCleanup!=='complete'
  } catch {failed=true}
  finally {
    await runner.stop()
    await tail
    // A child without an exit report may still read its private configuration. Keep those files
    // private on the disposable runner rather than deleting them and claiming restoration.
    if(runner.unconfirmed){privateCleanup='held-live-child';failed=true}
    else {
      try{await rm(root,{recursive:true,force:true})}catch{privateCleanup='failed';failed=true}
      await rm(join(resolve(process.env.RUNNER_TEMP),'desktop-update-diagnostic-input'),{recursive:true,force:true}).catch(()=>{privateCleanup='failed';failed=true})
    }
    const receipt={check,head,completed:!!summary,journal:journalFailed?'failed':'complete',privateCleanup,failed,summary:summary??null,...(check==='windows-pre-services'?{candidateSource:WINDOWS_ARTIFACT.head,artifact:WINDOWS_ARTIFACT.id}:{}),qualification:'diagnostic-only-no-product-qualification'}
    const temporary=join(output,'receipt.tmp')
    await writeFile(temporary,JSON.stringify(receipt,null,2)+'\n',{flag:'wx',mode:0o600})
    await rename(temporary,join(output,'receipt.json'))
  }
  if(failed)process.exitCode=1
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  runDiagnostic().catch(()=>{console.error('Reviewed diagnostic failed before a safe receipt could be kept');process.exitCode=1})
}
