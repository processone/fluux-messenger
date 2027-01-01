import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {readFile,mkdtemp,mkdir,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {runArm64Bootstrap} from './arm64-bootstrap.mjs'
import {runWindowsPreServices} from './windows-pre-services.mjs'
import {processRunner,privateEnvironment,JOB_BUDGET} from './diagnostic-process.mjs'
import {requireDiagnostic,selectRecord,selectSummary,executeDiagnostic,jobStart,restorationCommand,prepareDiagnostic} from './run-diagnostic.mjs'
import {keepVerifiedArchive,verifyArtifactMetadata,WINDOWS_ARTIFACT,downloadDiagnosticArtifact} from './diagnostic-artifact.mjs'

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
  assert.deepEqual(selectSummary('arm64-bootstrap',{interpretation:'inconclusive',cleanup:'failed',privateCleanup:'held-live-child',phases:[],raw:'private text'}),{interpretation:'inconclusive',cleanup:'failed',privateCleanup:'held-live-child',execution:'not-started'})
  assert.deepEqual(selectSummary('windows-pre-services',{finding:'inspect-write-before-child-exit',restoration:'not-applicable',privateCleanup:'complete',journal:'complete',inspect:{outcome:'write-before-exit-timeout',launchFailed:false},stopped:null,raw:'private text'}),{event:'probe-end',finding:'inspect-write-before-child-exit',restoration:'not-applicable',privateCleanup:'complete',journal:'complete',execution:'complete'})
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
  const runner=processRunner({jobStartedAt:Date.now(),activeMs:10_000,restoreMs:11_000})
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
  const expired=processRunner({jobStartedAt:Date.now(),activeMs:1,restoreMs:1001})
  let started=false
  const refused=await expired.run(process.execPath,['-e','process.exit(0)'],{timeoutMs:1000,onStart:()=>{started=true}})
  assert.equal(started,false)
  assert.equal(refused.launchFailed,true)
  assert.equal(refused.exitCode,null)
})

test('a child cannot inherit credential helpers or exceed the bounded output capture',async()=>{
  assert.deepEqual(privateEnvironment({HOME:'fixture-home',GITHUB_TOKEN:'stand-in',SSH_AUTH_SOCK:'stand-in',GIT_CONFIG_COUNT:'1',SAFE:'yes'}),{HOME:'fixture-home',SAFE:'yes'})
  const runner=processRunner({jobStartedAt:Date.now(),activeMs:15_000,restoreMs:16_000,maxBytes:128})
  try {
    const clean=await runner.run(process.execPath,['-e','console.log(Object.hasOwn(process.env,"GITHUB_TOKEN"))'],{env:{...process.env,GITHUB_TOKEN:'stand-in'},timeoutMs:1000,capture:true})
    assert.equal(clean.stdout,'false\n')
    const excess=await runner.run(process.execPath,['-e','process.stdout.write("x".repeat(4096));setInterval(()=>{},1000)'],{timeoutMs:1000,capture:true})
    assert.equal(excess.overflow,true)
    assert.equal(excess.timedOut,true)
    assert.equal(excess.stdout,'')
  } finally {await runner.stop()}
})

// Intent: the diagnostic safety contract counts setup against the provider job clock.
test('provider clock requires one running exact-head job from this run',()=>{
  const started=Date.parse('2026-12-03T10:00:00Z'),now=started+240_000
  const reading={jobs:[{name:'arm64-bootstrap diagnostic only',head_sha:head,run_id:47085909725,status:'in_progress',started_at:'2026-12-03T10:00:00Z'}]}
  const expected={check:'arm64-bootstrap',head,runId:47085909725,now}
  assert.equal(jobStart(reading,expected),started)
  for(const jobs of [[],[...reading.jobs,...reading.jobs],reading.jobs.map(job=>({...job,status:'completed'})),reading.jobs.map(job=>({...job,head_sha:'904de3b3e9b4c75c7c908efa3b67b8b9f21e2421'})),reading.jobs.map(job=>({...job,run_id:46984826224})),reading.jobs.map(job=>({...job,started_at:'unreadable'}))])assert.throws(()=>jobStart({jobs},expected))
  assert.throws(()=>jobStart(reading,{...expected,now:started-1}))
  assert.throws(()=>jobStart(reading,{...expected,now:started+900_000}))
})

test('slow setup spends the job budget and restoration cannot extend subsequent active work',async()=>{
  let now=Date.now()
  const runner=processRunner({jobStartedAt:now-594_950,now:()=>now})
  try {
    assert.equal(runner.remainingMs(),50)
    assert.equal(runner.admit(140_000),false)
    const child=await runner.run(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:120_000})
    assert.equal(child.timedOut,true)
    assert.ok(Number.isSafeInteger(child.exitCode)||typeof child.signal==='string')
    now+=50
    assert.equal(runner.remainingMs(),0)
    assert.equal(runner.remainingMs(true),180_000)
    const cleanup=await runner.run(process.execPath,['-e','process.stdout.write("restored")'],{timeoutMs:1000,restoration:true,capture:true})
    assert.equal(cleanup.exitCode,0)
    assert.equal(cleanup.stdout,'restored')
    let started=false
    const active=await runner.run(process.execPath,['-e','process.exit(0)'],{timeoutMs:1000,onStart:()=>{started=true}})
    assert.equal(active.launchFailed,true)
    assert.equal(started,false)
    now+=180_000
    assert.equal(runner.admit(1,{restoration:true}),false)
    assert.equal(JOB_BUDGET.evidenceMs-JOB_BUDGET.restoreMs,30_000)
    assert.equal(JOB_BUDGET.jobMs-JOB_BUDGET.evidenceMs,90_000)
  } finally {await runner.stop()}
})

test('only exact read-only restoration helpers and untrust may use the reserved clock',()=>{
  const source=fileURLToPath(new URL('../../../../',import.meta.url))
  const resource=join(source,'scripts/native-tests/desktop-updates/windows-resources.ps1')
  const helper=fileURLToPath(new URL('./windows-pre-services.ps1',import.meta.url))
  assert.equal(restorationCommand('arm64-bootstrap',source,'/bin/ps',['-axo','pid=,comm=']),true)
  assert.equal(restorationCommand('arm64-bootstrap',source,'xcodebuild',['test-without-building']),false)
  assert.equal(restorationCommand('windows-pre-services',source,'powershell.exe',['-File',resource,'-Action','untrust']),true)
  for(const action of ['trust','inspect','claim'])assert.equal(restorationCommand('windows-pre-services',source,'powershell.exe',['-File',resource,'-Action',action]),false)
  assert.equal(restorationCommand('windows-pre-services',source,'powershell.exe',['-File',helper,'-Action','authority']),true)
  assert.equal(restorationCommand('windows-pre-services',source,'powershell.exe',['-File',helper,'-Action','owned-windows']),true)
  assert.equal(restorationCommand('windows-pre-services',source,'powershell.exe',['-File','unowned.ps1','-Action','untrust']),false)
})

// Intent: the diagnostic safety contract rejects incomplete setup through the real controller and disk receipt.
async function modelHost(t,platform,arch) {
  const saved={platform:Object.getOwnPropertyDescriptor(process,'platform'),arch:Object.getOwnPropertyDescriptor(process,'arch'),env:{...process.env}}
  Object.defineProperty(process,'platform',{...saved.platform,value:platform})
  Object.defineProperty(process,'arch',{...saved.arch,value:arch})
  Object.assign(process.env,{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'})
  t.after(()=>{
    Object.defineProperty(process,'platform',saved.platform);Object.defineProperty(process,'arch',saved.arch)
    for(const name of Object.keys(process.env))if(!Object.hasOwn(saved.env,name))delete process.env[name]
    Object.assign(process.env,saved.env)
  })
  const temp=await mkdtemp(join(tmpdir(),'diagnostic-controller-'))
  t.after(()=>rm(temp,{recursive:true,force:true}))
  return temp
}

for(const sweepVerified of [true,false])test(`real Mac preparation failure keeps receipt incomplete; staging held when sweep verified=${sweepVerified}`,async t=>{
  const temp=await modelHost(t,'darwin','arm64')
  const runner={admit:()=>true,unconfirmed:false,stop:async()=>{},run:async(program,args,options)=>{
    if(program==='xcodegen')return {exitCode:17,signal:null,timedOut:false,stderr:'private generator detail'}
    assert.equal(program,'/bin/ps')
    // The shape of a real macOS reading with Node started by name, as the workflow starts it: no path for Node.
    options.onStart?.({pid:5120})
    return {exitCode:sweepVerified?0:1,signal:null,timedOut:false,stdout:' 2207 node\n 5120 /bin/ps\n'}
  }}
  const result=await executeDiagnostic({check:'arm64-bootstrap',head,temp,sourceRoot:fileURLToPath(new URL('../../../../',import.meta.url)),jobStartedAt:Date.now(),runner,probe:runArm64Bootstrap})
  const receipt=JSON.parse(await readFile(join(temp,'desktop-update-diagnostic-evidence','receipt.json'),'utf8'))
  assert.equal(result.exitCode,1)
  assert.equal(receipt.completed,false)
  assert.equal(receipt.failed,true)
  assert.equal(receipt.summary.execution,'not-started')
  assert.equal(receipt.privateCleanup,sweepVerified?'complete':'held-live-child')
  const held=(await readdir(temp)).filter(name=>name.startsWith('desktop-update-diagnostic-private-'))
  assert.equal(held.length,sweepVerified?0:1)
  if(!sweepVerified)assert.ok((await readdir(join(temp,held[0],'arm64-bootstrap-source'))).includes('ProofDriver.swift'))
  assert.equal(JSON.stringify(receipt).includes('private generator detail'),false)
})

test('real Windows catalog failure publishes an incomplete failed receipt without starting a child',async t=>{
  const temp=await modelHost(t,'win32','x64')
  let launches=0
  const runner={admit:()=>true,unconfirmed:false,stop:async()=>{},run:async()=>{launches++;throw new Error('No native child is allowed')}}
  const result=await executeDiagnostic({check:'windows-pre-services',head,temp,sourceRoot:fileURLToPath(new URL('../../../../',import.meta.url)),jobStartedAt:Date.now(),runner,probe:runWindowsPreServices})
  const receipt=JSON.parse(await readFile(join(temp,'desktop-update-diagnostic-evidence','receipt.json'),'utf8'))
  assert.equal(result.exitCode,1)
  assert.equal(receipt.completed,false)
  assert.equal(receipt.failed,true)
  assert.equal(receipt.summary.execution,'not-started')
  assert.equal(launches,0)
})

// Intent: the declared active and evidence cutoffs must stop stuck setup as well as native execution.
for(const [kind,method,cutoff,reserve] of [['evidence','withinEvidenceDeadline','evidenceMs','upload'],['active','withinActiveDeadline','activeMs','restoration']])test(`the real ${kind} watchdog exits a stuck launcher before the ${reserve} reserve`,async()=>{
  const runner=processRunner({jobStartedAt:Date.now(),activeMs:15_000,restoreMs:16_000})
  const module=new URL('./run-diagnostic.mjs',import.meta.url).href
  const budget=new URL('./diagnostic-process.mjs',import.meta.url).href
  const script=`import {${method}} from ${JSON.stringify(module)};import {JOB_BUDGET} from ${JSON.stringify(budget)};await ${method}(Date.now()-JOB_BUDGET.${cutoff}+JOB_BUDGET.killMs+100,{stop:async()=>{}},()=>new Promise(()=>{setInterval(()=>{},1000)}));`
  try {
    const result=await runner.run(process.execPath,['--input-type=module','-e',script],{timeoutMs:2000})
    assert.equal(result.exitCode,1)
    assert.equal(result.timedOut,false)
  } finally {await runner.stop()}
})

// Intent: the existing minute-10 active cutoff applies before generator installation or archive retrieval.
test('expired preparation starts neither generator setup nor artifact retrieval',async()=>{
  for(const check of ['arm64-bootstrap','windows-pre-services']) {
    const jobStartedAt=Date.now()-JOB_BUDGET.activeMs,actual=processRunner({jobStartedAt})
    let calls=0
    const runner={...actual,run:async(...args)=>{calls++;return actual.run(...args)}}
    await assert.rejects(prepareDiagnostic({check,jobStartedAt,runner,download:async()=>{calls++}}),/deadline expired/)
    assert.equal(calls,0)
    assert.equal(actual.pending,0)
  }
})

test('standalone archive retrieval refuses an expired provider clock before creating input files',async t=>{
  const temp=await modelHost(t,'win32','x64'),originalFetch=globalThis.fetch
  globalThis.fetch=async()=>{throw new Error('No external request is allowed by this fixture')}
  t.after(()=>{globalThis.fetch=originalFetch})
  await assert.rejects(downloadDiagnosticArtifact({...env,RUNNER_TEMP:temp,GITHUB_TOKEN:'stand-in',DIAGNOSTIC_JOB_STARTED_MS:String(Date.now()-JOB_BUDGET.activeMs)}),/active deadline expired/)
  assert.deepEqual(await readdir(temp),[])
})

// Intent: a useful clean inspection cannot report complete execution when disposable trust never ran.
test('a trust-not-run finding remains visible but its execution is partial',()=>{
  const summary=selectSummary('windows-pre-services',{finding:'trust-not-run',restoration:'not-applicable',privateCleanup:'complete',journal:'complete',inspect:{outcome:'exited-clean',launchFailed:false},trust:{outcome:'not-run'},stopped:null})
  assert.equal(summary.execution,'partial')
  assert.equal(summary.finding,'trust-not-run')
  assert.equal(summary.restoration,'not-applicable')
})

// Intent: the Mac generator caller is covered by the same portable desktop gate on Windows.
test('generator preparation requests Mac discovery through the supervisor on every test host',async()=>{
  const calls=[],jobStartedAt=Date.now()
  let stops=0
  const runner={run:async(program,args,options)=>{
    calls.push({program,args,timeoutMs:options.timeoutMs,noAutoUpdate:options.env.HOMEBREW_NO_AUTO_UPDATE})
    return {exitCode:0,timedOut:false}
  },stop:async()=>{stops++}}
  await prepareDiagnostic({check:'arm64-bootstrap',jobStartedAt,env:{},runner})
  assert.deepEqual(calls,[{program:'/bin/bash',args:['-c','command -v xcodegen || brew install xcodegen'],timeoutMs:120_000,noAutoUpdate:'1'}])
  assert.equal(stops,1)
})

// Intent: child inputs and partial extraction output stay owned until the extractor has a confirmed exit.
for(const confirmed of [false,true])test(`extraction staging cleanup requires a reported child exit: confirmed=${confirmed}`,async t=>{
  const temp=await modelHost(t,'win32','x64'),sourceRoot=fileURLToPath(new URL('../../../../',import.meta.url))
  const input=join(temp,'desktop-update-diagnostic-input'),archive=join(input,'candidates.zip')
  const bytes=execFileSync('git',['archive','--format=zip','HEAD','LICENSE'],{cwd:sourceRoot})
  const license=execFileSync('git',['show','HEAD:LICENSE'],{cwd:sourceRoot})
  await mkdir(input);await writeFile(archive,bytes)
  let destination,calls=0
  const runner={unconfirmed:!confirmed,stop:async()=>{},run:async(program,args,options)=>{
    calls++
    assert.equal(program,'powershell.exe')
    assert.deepEqual(args,['-NoProfile','-NonInteractive','-Command','Expand-Archive -LiteralPath $env.DIAGNOSTIC_ARCHIVE -DestinationPath $env.DIAGNOSTIC_DESTINATION'])
    assert.equal(options.env.DIAGNOSTIC_ARCHIVE,archive)
    destination=options.env.DIAGNOSTIC_DESTINATION
    await writeFile(join(destination,'LICENSE'),license)
    return {exitCode:confirmed?0:null,signal:null,timedOut:!confirmed,launchFailed:false}
  }}
  const result=await executeDiagnostic({check:'windows-pre-services',head,temp,sourceRoot,jobStartedAt:Date.now(),runner})
  assert.equal(calls,1)
  assert.equal(result.exitCode,1)
  assert.equal(result.receipt.completed,false)
  if(confirmed) {
    await assert.rejects(readFile(archive),{code:'ENOENT'})
    await assert.rejects(readFile(join(destination,'LICENSE')),{code:'ENOENT'})
    assert.equal(result.receipt.privateCleanup,'complete')
  } else {
    await assert.doesNotReject(async()=>assert.deepEqual(await readFile(archive),bytes))
    await assert.doesNotReject(async()=>assert.deepEqual(await readFile(join(destination,'LICENSE')),license))
    assert.equal(result.receipt.privateCleanup,'held-live-child')
  }
})
