import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {processRunner,privateEnvironment} from './diagnostic-process.mjs'
import {requireDiagnostic,selectRecord,selectSummary} from './run-diagnostic.mjs'
import {keepVerifiedArchive,verifyArtifactMetadata,WINDOWS_ARTIFACT} from './diagnostic-artifact.mjs'

const head='52fb3ddc74fceb6519d1367ed9a960fff7677617'
const env={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',GITHUB_REPOSITORY:'processone/fluux-messenger',GITHUB_REF:'refs/heads/tmp/check-updater-diagnostics-5490',GITHUB_SHA:head,EXPECTED_DIAGNOSTIC_HEAD:head,DESKTOP_UPDATE_DIAGNOSTIC:'arm64-bootstrap'}

// Intent: separately consented checks must never become an Intel or full-matrix execution.
test('host guard accepts one exact reviewed target and rejects other source, computer or selection',()=>{
  assert.equal(requireDiagnostic({env,head,platform:'darwin',arch:'arm64'}),'arm64-bootstrap')
  assert.equal(requireDiagnostic({env:{...env,DESKTOP_UPDATE_DIAGNOSTIC:'windows-pre-services'},head,platform:'win32',arch:'x64'}),'windows-pre-services')
  for(const patch of [{DESKTOP_UPDATE_DIAGNOSTIC:'intel-visibility'},{GITHUB_ACTIONS:'false'},{RUNNER_ENVIRONMENT:'self-hosted'},{GITHUB_REPOSITORY:'another/project'},{GITHUB_REF:'refs/heads/main'},{EXPECTED_DIAGNOSTIC_HEAD:'not-a-commit'},{GITHUB_SHA:'904de3b3e9b4c75c7c908efa3b67b8b9f21e2421'}])assert.throws(()=>requireDiagnostic({env:{...env,...patch},head,platform:'darwin',arch:'arm64'}))
  assert.throws(()=>requireDiagnostic({env,head:'904de3b3e9b4c75c7c908efa3b67b8b9f21e2421',platform:'darwin',arch:'arm64'}))
  assert.throws(()=>requireDiagnostic({env,head,platform:'darwin',arch:'x64'}))
  assert.throws(()=>requireDiagnostic({env,head,platform:'linux',arch:'arm64'}))
})

// Intent: only selected safe facts may leave private diagnostic processes.
test('journal and receipt projections reject arbitrary strings and omit unselected private fields',()=>{
  assert.deepEqual(selectRecord('arm64-bootstrap',{event:'arm64-bootstrap-point',phase:'control',point:'connected',offsetMs:31}),{event:'arm64-bootstrap-point',phase:'control',point:'connected',offsetMs:31})
  assert.throws(()=>selectRecord('arm64-bootstrap',{event:'arm64-bootstrap-point',stdout:'private text'}))
  assert.throws(()=>selectRecord('windows-pre-services',{event:'probe-end',finding:'private text'}))
  assert.deepEqual(selectSummary('arm64-bootstrap',{interpretation:'inconclusive',cleanup:'failed',raw:'private text'}),{interpretation:'inconclusive',cleanup:'failed'})
  assert.deepEqual(selectSummary('windows-pre-services',{finding:'inspect-write-before-child-exit',restoration:'not-applicable',privateCleanup:'complete',journal:'complete',raw:'private text'}),{event:'probe-end',finding:'inspect-write-before-child-exit',restoration:'not-applicable',privateCleanup:'complete',journal:'complete'})
  assert.throws(()=>selectSummary('windows-pre-services',{finding:'probe-error',restoration:'not-applicable',privateCleanup:'complete',journal:'private text'}))
})

// Intent: expensive repeat must reuse the observed fourth run's exact artifacts, not rebuilt substitutes.
test('artifact metadata is pinned and an expired or substituted archive is refused',()=>{
  const metadata={id:15715062531,expired:false,size_in_bytes:144914728,digest:'sha256:08cd5fb8a1194b2be1985733fef50d9a0be74c36fffab3b9fa113037a0c4c455',workflow_run:{id:47085909725,head_sha:'e378f9aa68f254cfbfa6ef0d10b7eba3abbd3924'}}
  assert.doesNotThrow(()=>verifyArtifactMetadata(metadata))
  for(const patch of [{expired:true},{id:15714862581},{size_in_bytes:1},{digest:'sha256:changed'},{workflow_run:{...metadata.workflow_run,id:46984826224}},{workflow_run:{...metadata.workflow_run,head_sha:head}}])assert.throws(()=>verifyArtifactMetadata({...metadata,...patch}))
  assert.equal(WINDOWS_ARTIFACT.head,metadata.workflow_run.head_sha)
})

test('streamed bytes must match the complete selected digest and failed reads leave no archive',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'diagnostic-download-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const bytes=await readFile(new URL('../../../../LICENSE',import.meta.url))
  const pin={size:bytes.length,digest:createHash('sha256').update(bytes).digest('hex')}
  const path=join(folder,'artifact.zip')
  const response=()=>new Response(new ReadableStream({start(controller){controller.enqueue(bytes.subarray(0,81));controller.enqueue(bytes.subarray(81));controller.close()}}))
  await keepVerifiedArchive(response(),path,pin)
  assert.deepEqual(await readFile(path),bytes)
  await rm(path)
  for(const invalid of [{...pin,size:bytes.length-1},{...pin,size:bytes.length+1},{...pin,digest:'0'.repeat(64)}]){
    await assert.rejects(keepVerifiedArchive(response(),path,invalid))
    await assert.rejects(readFile(path),{code:'ENOENT'})
  }
})

// Intent: a diagnostic deadline must stop a real child, and only its actual exit reports it gone.
test('bounded runner preserves real exits, stops a blocked child and never launches after exhaustion',async()=>{
  const runner=processRunner({activeMs:10_000,cleanupMs:1000})
  try {
    let pid
    const result=await runner.run(process.execPath,['-e','process.stdout.write("ready");process.exitCode=17'],{timeoutMs:2000,capture:true,onStart:value=>{pid=value.pid}})
    assert.ok(Number.isSafeInteger(pid))
    assert.equal(result.exitCode,17)
    assert.equal(result.stdout,'ready')
    assert.equal(result.timedOut,false)
    const stopped=await runner.run(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:30})
    assert.equal(stopped.timedOut,true)
    assert.ok(Number.isSafeInteger(stopped.exitCode)||typeof stopped.signal==='string')
    assert.equal(runner.pending,0)
    assert.equal(runner.unconfirmed,false)
  } finally {await runner.stop()}
  const expired=processRunner({activeMs:1,cleanupMs:1})
  await new Promise(resolve=>setTimeout(resolve,10))
  let started=false
  const refused=await expired.run(process.execPath,['-e','process.exit(0)'],{timeoutMs:1000,onStart:()=>{started=true}})
  assert.equal(started,false)
  assert.equal(refused.launchFailed,true)
  assert.equal(refused.exitCode,null)
})

test('a child cannot inherit credential helpers or exceed the bounded output capture',async()=>{
  assert.deepEqual(privateEnvironment({HOME:'fixture-home',GITHUB_TOKEN:'stand-in',SSH_AUTH_SOCK:'stand-in',GIT_CONFIG_COUNT:'1',SAFE:'yes'}),{HOME:'fixture-home',SAFE:'yes'})
  const runner=processRunner({activeMs:5000,cleanupMs:1000,maxBytes:128})
  try {
    const clean=await runner.run(process.execPath,['-e','console.log(Object.hasOwn(process.env,"GITHUB_TOKEN"))'],{env:{...process.env,GITHUB_TOKEN:'stand-in'},timeoutMs:1000,capture:true})
    assert.equal(clean.stdout,'false\n')
    const excess=await runner.run(process.execPath,['-e','process.stdout.write("x".repeat(4096));setInterval(()=>{},1000)'],{timeoutMs:1000,capture:true})
    assert.equal(excess.overflow,true)
    assert.equal(excess.timedOut,true)
    assert.equal(excess.stdout,'')
  } finally {await runner.stop()}
})
