import {createHash} from 'node:crypto'
import {open,mkdir,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {JOB_BUDGET} from './diagnostic-process.mjs'

export const WINDOWS_ARTIFACT=Object.freeze({id:15715062531,run:47085909725,head:'e378f9aa68f254cfbfa6ef0d10b7eba3abbd3924',size:144914728,digest:'08cd5fb8a1194b2be1985733fef50d9a0be74c36fffab3b9fa113037a0c4c455'})
export function verifyArtifactMetadata(value) {
  const pin=WINDOWS_ARTIFACT
  if(value?.id!==pin.id||value.expired!==false||value.size_in_bytes!==pin.size||value.digest!==`sha256:${pin.digest}`||value.workflow_run?.id!==pin.run||value.workflow_run.head_sha!==pin.head)throw new Error('Pinned diagnostic artifact unavailable')
}

export async function keepVerifiedArchive(response,path,{size,digest}=WINDOWS_ARTIFACT) {
  if(!response.ok||!response.body)throw new Error('Diagnostic artifact read failed')
  const handle=await open(path,'wx',0o600),hash=createHash('sha256')
  let length=0,accepted=false
  try {
    for await(const chunk of response.body) {
      length+=chunk.length
      if(length>size)throw new Error('Diagnostic archive size changed')
      hash.update(chunk)
      await handle.writeFile(chunk)
    }
    if(length!==size||hash.digest('hex')!==digest)throw new Error('Diagnostic archive digest changed')
    accepted=true
  } finally {
    await handle.close()
    if(!accepted)await rm(path,{force:true})
  }
}

export async function downloadDiagnosticArtifact(env=process.env,{signal:parentSignal}={}) {
  if(process.platform!=='win32'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||env.GITHUB_REPOSITORY!=='processone/fluux-messenger'||!env.GITHUB_TOKEN)throw new Error('Hosted diagnostic download required')
  if(!/^\d{13}$/.test(env.DIAGNOSTIC_JOB_STARTED_MS??''))throw new Error('Unverified diagnostic job clock')
  const started=Number(env.DIAGNOSTIC_JOB_STARTED_MS),remaining=started+JOB_BUDGET.activeMs-Date.now()-JOB_BUDGET.killMs
  if(started>Date.now()||remaining<=0)throw new Error('Diagnostic active deadline expired')
  const folder=join(resolve(env.RUNNER_TEMP),'desktop-update-diagnostic-input')
  await mkdir(folder,{mode:0o700})
  const budget=started+JOB_BUDGET.activeMs-Date.now()-JOB_BUDGET.killMs
  if(budget<=0)throw new Error('Diagnostic active deadline expired')
  const signal=AbortSignal.any([AbortSignal.timeout(Math.min(180_000,budget)),...(parentSignal?[parentSignal]:[])]),headers={Authorization:`Bearer ${env.GITHUB_TOKEN}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}
  const api=`https://api.github.com/repos/processone/fluux-messenger/actions/artifacts/${WINDOWS_ARTIFACT.id}`
  const metadata=await fetch(api,{headers,signal})
  if(!metadata.ok)throw new Error('Pinned diagnostic artifact unavailable')
  verifyArtifactMetadata(await metadata.json())
  // Fetch strips authorization on cross-origin redirects to the immutable artifact store.
  const archive=await fetch(`${api}/zip`,{headers,signal})
  await keepVerifiedArchive(archive,join(folder,'candidates.zip'))
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  downloadDiagnosticArtifact().catch(()=>{console.error('Pinned diagnostic artifact could not be verified');process.exitCode=1})
}
