import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {rootCertificates} from 'node:tls'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {
  inspectionPackages,identitiesMatch,resourceArguments,helperArguments,parseAuthorityReport,parseOwnedWindows,parseResourceDiagnostic,
  safeEvent,classifyInspect,classifyStoreChange,firstDivergence,restorationState,requireHostedWindows,monitorOperation,runWindowsPreServices,
} from './windows-pre-services.mjs'

// package-identities.json exactly as hosted run 47085909725's inspect wrote it on its Windows job, CRLF layout kept.
const RECORDED_IDENTITIES="[\r\n    {\r\n        \"packageVersion\":  \"0.19.127\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.19.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.19.127\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.19.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.63\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.63\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.10\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0-beta.10\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.10\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0-beta.10\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.2\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0-beta.2\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.2\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0-beta.2\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.32\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0-rc.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.32\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0-rc.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.19.0\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.19.0\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.19.0\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.19.0\"\r\n    }\r\n]"
const RECORDED_ROWS=JSON.parse(RECORDED_IDENTITIES)
// Provenance sources of that archive: the run's head for built candidates, the workflow's baseline commit for the legacy fixture.
const RUN_HEAD='e378f9aa68f254cfbfa6ef0d10b7eba3abbd3924'
const BASELINE='904de3b3e9b4c75c7c908efa3b67b8b9f21e2421'
const ARCHIVE='D:\\a\\_temp\\desktop-update-candidates'

// Candidate rows in the shape candidateCatalog returns, in the order the hosted runner listed the archive folders.
function recordedCandidates() {
  return RECORDED_ROWS.map(row=>{
    const legacy=row.version==='0.19.0'
    const folder=`${ARCHIVE}\\${legacy?'legacy-':''}${row.version}`
    return {version:row.version,family:row.family,legacy,file:`${folder}\\Fluux Messenger_${row.packageVersion}_x64${row.family==='msi'?'_en-US.msi':'-setup.exe'}`,
      provenance:{...(legacy?{fixture:'recompiled-legacy-source'}:{}),source:legacy?BASELINE:RUN_HEAD,packageVersion:row.packageVersion,platform:'win32',arch:'x64'}}
  })
}

// The packages block the original resource setup writes for that archive: each installer's file, family,
// release version and the native version inspect must read from it.
const EXPECTED_CONFIGURATION=[
  {file:`${ARCHIVE}\\0.19.1\\Fluux Messenger_0.19.127_x64_en-US.msi`,family:'msi',version:'0.19.1',expected:'0.19.127'},
  {file:`${ARCHIVE}\\0.19.1\\Fluux Messenger_0.19.127_x64-setup.exe`,family:'nsis',version:'0.19.1',expected:'0.19.127'},
  {file:`${ARCHIVE}\\0.20.0\\Fluux Messenger_0.20.63_x64_en-US.msi`,family:'msi',version:'0.20.0',expected:'0.20.63'},
  {file:`${ARCHIVE}\\0.20.0\\Fluux Messenger_0.20.63_x64-setup.exe`,family:'nsis',version:'0.20.0',expected:'0.20.63'},
  {file:`${ARCHIVE}\\0.20.0-beta.10\\Fluux Messenger_0.20.10_x64_en-US.msi`,family:'msi',version:'0.20.0-beta.10',expected:'0.20.10'},
  {file:`${ARCHIVE}\\0.20.0-beta.10\\Fluux Messenger_0.20.10_x64-setup.exe`,family:'nsis',version:'0.20.0-beta.10',expected:'0.20.10'},
  {file:`${ARCHIVE}\\0.20.0-beta.2\\Fluux Messenger_0.20.2_x64_en-US.msi`,family:'msi',version:'0.20.0-beta.2',expected:'0.20.2'},
  {file:`${ARCHIVE}\\0.20.0-beta.2\\Fluux Messenger_0.20.2_x64-setup.exe`,family:'nsis',version:'0.20.0-beta.2',expected:'0.20.2'},
  {file:`${ARCHIVE}\\0.20.0-rc.1\\Fluux Messenger_0.20.32_x64_en-US.msi`,family:'msi',version:'0.20.0-rc.1',expected:'0.20.32'},
  {file:`${ARCHIVE}\\0.20.0-rc.1\\Fluux Messenger_0.20.32_x64-setup.exe`,family:'nsis',version:'0.20.0-rc.1',expected:'0.20.32'},
  {file:`${ARCHIVE}\\legacy-0.19.0\\Fluux Messenger_0.19.0_x64_en-US.msi`,family:'msi',version:'0.19.0',expected:'0.19.0'},
  {file:`${ARCHIVE}\\legacy-0.19.0\\Fluux Messenger_0.19.0_x64-setup.exe`,family:'nsis',version:'0.19.0',expected:'0.19.0'},
]

// Probe requirement: construct the exact twelve-package inspection configuration from validated provenance.
test("Inspection configuration keeps the pinned run's twelve packages and accepts what that run's inspect wrote",()=>{
  const packages=inspectionPackages(recordedCandidates())
  assert.deepEqual(packages,EXPECTED_CONFIGURATION)
  assert.equal(identitiesMatch(RECORDED_IDENTITIES,packages),true)
})

test('Inspection configuration refuses an archive that is not the pinned package set',()=>{
  const variants={
    missingPackage:candidates=>candidates.slice(0,11),
    duplicatedPackage:candidates=>[...candidates,candidates[0]],
    wrongReleaseCandidateSlot:candidates=>{candidates[8].provenance.packageVersion='0.20.33';return candidates},
    otherBuildHead:candidates=>{candidates[0].provenance.source=BASELINE;return candidates},
    otherLegacySource:candidates=>{candidates[10].provenance.source=RUN_HEAD;return candidates},
    builtCandidateMarkedLegacy:candidates=>{candidates[0].legacy=true;candidates[0].provenance.fixture='recompiled-legacy-source';candidates[0].provenance.source=BASELINE;return candidates},
    macPackage:candidates=>{candidates[1].family='macos';return candidates},
  }
  for(const [name,change] of Object.entries(variants))assert.throws(()=>inspectionPackages(change(recordedCandidates())),Error,name)
})

// Probe requirement: distinguish an inspect that wrote its identities from one that did not, before trusting its exit.
test('Identities count only when every row matches the configuration in order',()=>{
  const rows=()=>JSON.parse(RECORDED_IDENTITIES)
  const changed=rows();changed[8].packageVersion='0.20.33'
  const swapped=rows();[swapped[0],swapped[1]]=[swapped[1],swapped[0]]
  const extra=rows();extra[3].file='C:\\private\\package.exe'
  for(const [name,text] of Object.entries({
    changed:JSON.stringify(changed),
    swapped:JSON.stringify(swapped),
    extra:JSON.stringify(extra),
    short:JSON.stringify(rows().slice(0,11)),
    partialWrite:RECORDED_IDENTITIES.slice(0,RECORDED_IDENTITIES.length/2),
    single:JSON.stringify(rows()[0]),
  }))assert.equal(identitiesMatch(text,EXPECTED_CONFIGURATION),false,name)
})

// Probe requirement: no claim, reset or uninstall; only inspect, trust and untrust run, invoked as the original setup invoked them.
test('Only inspect, trust and untrust reach the original resource script',()=>{
  const paths={script:'C:\\source\\windows-resources.ps1',configuration:'C:\\scratch\\resources.json',diagnostic:'C:\\scratch\\failure.json'}
  for(const action of ['inspect','trust','untrust'])
    assert.deepEqual(resourceArguments({...paths,action}),['-NoProfile','-NonInteractive','-File',paths.script,'-Configuration',paths.configuration,'-Action',action,'-Diagnostic',paths.diagnostic])
  for(const action of ['claim','reset','uninstall','Inspect','',undefined])assert.throws(()=>resourceArguments({...paths,action}),/outside the pre-services probe/)
})

test('Helper requests accept only an exact thumbprint or verified process identifiers',()=>{
  const helper='C:\\probe\\windows-pre-services.ps1'
  assert.deepEqual(helperArguments(helper,{action:'authority',thumbprint:'0123456789ABCDEF0123456789ABCDEF01234567'}),['-NoProfile','-NonInteractive','-File',helper,'-Action','authority','-Thumbprint','0123456789ABCDEF0123456789ABCDEF01234567'])
  assert.deepEqual(helperArguments(helper,{action:'owned-windows',ownerPid:6120,parentPid:5004,startMs:0}),['-NoProfile','-NonInteractive','-File',helper,'-Action','owned-windows','-OwnerPid','6120','-ParentPid','5004','-StartMs','0'])
  for(const request of [
    {action:'authority',thumbprint:'01:23'},
    {action:'authority',thumbprint:'0123456789abcdef0123456789abcdef01234567'},
    {action:'owned-windows',ownerPid:0,parentPid:5004,startMs:0},
    {action:'owned-windows',ownerPid:6120,parentPid:2147483648,startMs:0},
    {action:'owned-windows',ownerPid:6120,parentPid:5004,startMs:-1},
    {action:'trust',thumbprint:'0123456789ABCDEF0123456789ABCDEF01234567'},
  ])assert.throws(()=>helperArguments(helper,request),/Invalid pre-services helper request/)
})

// Probe requirement: keep only typed failure kinds and numeric results; native exception text stays private.
test('Resource diagnostics keep the script failure kind and HRESULT but no native text',()=>{
  // The claim diagnostic hosted run 47050349744 recorded.
  const claim=JSON.stringify({action:'claim',errors:[{type:'ProofResourceFailure',hresult:-2146233088,message:'Existing candidate MSI registration prevents qualification'}]})
  assert.deepEqual(parseResourceDiagnostic(claim,'claim'),{errorKind:'script-other',hresult:-2146233088})
  assert.deepEqual(parseResourceDiagnostic(claim,'trust'),{errorKind:'diagnostic-invalid',hresult:null})
  const trust=JSON.stringify({action:'trust',errors:[{type:'ProofResourceFailure',hresult:-2146233088,message:'Authority installation failed'}]})
  assert.deepEqual(parseResourceDiagnostic(trust,'trust'),{errorKind:'authority-install-failed',hresult:-2146233088})
  const secret='C:\\Users\\runneradmin\\AppData\\Local\\Temp\\private-value'
  // The managed types and HRESULTs are the captured ones the original result tests use, with a private message
  // added as those tests add one. No hosted run has recorded a COMException yet, so its row is built in the shape
  // the script's exception walk writes, with E_FAIL.
  const wrapped=JSON.stringify({action:'inspect',errors:[{type:'System.Management.Automation.MethodInvocationException',hresult:-2146233087,message:secret},{type:'System.Runtime.InteropServices.COMException',hresult:-2147467259,message:secret}]})
  const wrappedResult=parseResourceDiagnostic(wrapped,'inspect')
  assert.deepEqual(wrappedResult,{errorKind:'com-exception',hresult:-2147467259})
  assert.equal(JSON.stringify(wrappedResult).includes('private-value'),false)
  const missingFile=JSON.stringify({action:'untrust',errors:[{type:'System.IO.FileNotFoundException',hresult:-2147024894,message:secret}]})
  assert.deepEqual(parseResourceDiagnostic(missingFile,'untrust'),{errorKind:'managed-exception',hresult:-2147024894})
  for(const text of ['{broken',JSON.stringify({action:'trust',errors:[]}),JSON.stringify({action:'trust',errors:[{type:'X',hresult:'0x80004005'}]})])
    assert.deepEqual(parseResourceDiagnostic(text,'trust'),{errorKind:'diagnostic-invalid',hresult:null})
})

// Probe requirement: records carry only a fixed event and typed fields, never output, errors, paths or secret values.
test('Records accept only fixed events with enum, integer and boolean fields',()=>{
  const end={event:'operation-end',operation:'trust',exitCode:null,timedOut:true,signalled:true,launchFailed:false,childGone:true,elapsedMs:45012}
  assert.deepEqual(safeEvent(end),end)
  assert.deepEqual(safeEvent({event:'resource-error',operation:'inspect',errorKind:'com-exception',hresult:-2147467259}),{event:'resource-error',operation:'inspect',errorKind:'com-exception',hresult:-2147467259})
  for(const value of [
    {event:'stdout',operation:'trust'},
    {event:'operation-end',operation:'claim'},
    {event:'operation-end',operation:'trust',message:'Authority installation failed'},
    {event:'operation-end',operation:'C:\\scratch\\pre-services-resources.json'},
    {event:'operation-end',operation:'trust',exitCode:'1'},
    {event:'operation-end',operation:'trust',elapsedMs:12.5},
    {event:'owned-window',operation:'trust',dialogs:-1},
    {event:'operation-end',operation:'trust',timedOut:'true'},
    {event:'observer-summary',operation:'trust',atDeadline:'dialog-earlier'},
    [{event:'probe-begin'}],
  ])assert.throws(()=>safeEvent(value),/Unsafe diagnostic record/)
})

test('Helper reports are read only in their exact shape',()=>{
  const thumbprint='0123456789ABCDEF0123456789ABCDEF01234567'
  assert.equal(parseAuthorityReport('{"thumbprint":"0123456789ABCDEF0123456789ABCDEF01234567","count":1}\r\n',thumbprint),'present')
  assert.equal(parseAuthorityReport('{"thumbprint":"0123456789ABCDEF0123456789ABCDEF01234567","count":0}\r\n',thumbprint),'absent')
  assert.throws(()=>parseAuthorityReport('{"thumbprint":"FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF","count":0}',thumbprint),/Invalid authority report/)
  assert.throws(()=>parseAuthorityReport('{"thumbprint":"0123456789ABCDEF0123456789ABCDEF01234567","count":0,"subject":"CN=x"}',thumbprint),/Invalid authority report/)
  assert.deepEqual(parseOwnedWindows('{"owner":"owned","startMs":1796400000123,"dialogs":1,"others":0}\r\n'),{owner:'owned',startMs:1796400000123,dialogs:1,others:0})
  assert.deepEqual(parseOwnedWindows('{"owner":"foreign","startMs":null,"dialogs":0,"others":0}'),{owner:'foreign',startMs:null,dialogs:0,others:0})
  assert.deepEqual(parseOwnedWindows('{"owner":"unknown","startMs":null,"dialogs":0,"others":0}'),{owner:'unknown',startMs:null,dialogs:0,others:0})
  for(const text of [
    '{"owner":"owned","startMs":1796400000123,"dialogs":1,"others":0,"title":"Security Warning"}',
    '{"owner":"owned","startMs":null,"dialogs":1,"others":0}',
    '{"owner":"absent","startMs":null,"dialogs":1,"others":0}',
    '{"owner":"owned","startMs":1796400000123,"dialogs":1.5,"others":0}',
    '{"owner":"other","startMs":null,"dialogs":0,"others":0}',
  ])assert.throws(()=>parseOwnedWindows(text),/Invalid owned-window report/)
})

// Probe requirement: distinguish inspect-write-before-child-exit, trust prompt or stall, and clean exits with the next mapping stage unresolved.
test('Outcomes separate a stalled inspect after its write, a trust prompt, a stall and confirmed clean exits',()=>{
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'valid',identitiesMs:41250}),'write-before-exit-timeout')
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'valid',identitiesMs:null}),'timeout-identities-unconfirmed')
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'invalid',identitiesMs:null}),'timeout-identities-unconfirmed')
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'missing',identitiesMs:null}),'timeout-before-identities')
  assert.equal(classifyInspect({exitCode:0,timedOut:false,identities:'valid',identitiesMs:null}),'exited-clean')
  assert.equal(classifyInspect({exitCode:0,timedOut:false,identities:'missing',identitiesMs:null}),'identities-invalid')
  assert.equal(classifyInspect({exitCode:0,timedOut:false,identities:'unreadable',identitiesMs:null}),'exited-unconfirmed')
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'unreadable',identitiesMs:null}),'timeout-identities-unconfirmed')
  assert.equal(classifyInspect({exitCode:1,timedOut:false,identities:'missing',identitiesMs:null}),'failed')
  const stalled={exitCode:null,timedOut:true,authority:'absent',expected:'present'}
  assert.equal(classifyStoreChange({...stalled,atDeadline:'owned-dialog'}),'prompt-stall')
  assert.equal(classifyStoreChange({...stalled,atDeadline:'owned-no-dialog'}),'stall-no-owned-dialog')
  assert.equal(classifyStoreChange({...stalled,atDeadline:'unverified'}),'stall-owner-unverified')
  assert.equal(classifyStoreChange({...stalled,atDeadline:'not-observed'}),'stall-owner-unverified')
  assert.equal(classifyStoreChange({exitCode:0,timedOut:false,atDeadline:'unverified',authority:'present',expected:'present'}),'exited-clean')
  assert.equal(classifyStoreChange({exitCode:0,timedOut:false,atDeadline:'unverified',authority:'absent',expected:'present'}),'exited-without-change')
  assert.equal(classifyStoreChange({exitCode:0,timedOut:false,atDeadline:'unverified',authority:'unknown',expected:'present'}),'exited-unconfirmed')
  assert.equal(classifyStoreChange({exitCode:0,timedOut:false,atDeadline:'unverified',authority:'absent',expected:'absent'}),'exited-clean')
  assert.equal(classifyStoreChange({exitCode:0,timedOut:false,atDeadline:'unverified',authority:'present',expected:'absent'}),'exited-without-change')
  assert.equal(classifyStoreChange({exitCode:0,timedOut:false,atDeadline:'unverified',authority:'unknown',expected:'absent'}),'exited-unconfirmed')
  assert.equal(classifyStoreChange({exitCode:1,timedOut:false,atDeadline:'unverified',authority:'absent',expected:'present'}),'failed')
  assert.equal(firstDivergence({inspect:'write-before-exit-timeout',trust:'prompt-stall'}),'inspect-write-before-child-exit')
  assert.equal(firstDivergence({inspect:'timeout-identities-unconfirmed',trust:'exited-clean'}),'inspect-stall-identities-unconfirmed')
  assert.equal(firstDivergence({inspect:'timeout-before-identities',trust:'prompt-stall'}),'inspect-stall-before-identities')
  assert.equal(firstDivergence({inspect:'identities-invalid',trust:'exited-clean'}),'inspect-failed')
  assert.equal(firstDivergence({inspect:'exited-unconfirmed',trust:'exited-clean'}),'inspect-exit-unconfirmed')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'prompt-stall'}),'trust-prompt-stall')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'stall-owner-unverified'}),'trust-stall-without-owned-prompt')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'exited-without-change'}),'trust-exit-without-authority')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'exited-unconfirmed'}),'trust-exit-unconfirmed')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'not-run'}),'trust-not-run')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'exited-clean'}),'clean-exits-next-stage-unresolved')
  assert.equal(firstDivergence({inspect:'not-run',trust:'not-run'}),'not-started')
})

// Probe requirement: removal must verify the exact owned thumbprint absent and report failures, not rely on VM disposal.
test('Restoration is verified only when the authority is absent and the launcher reported the trust child gone',()=>{
  assert.equal(restorationState({trustAttempted:true,trustGone:true,final:'absent'}),'verified-absent')
  assert.equal(restorationState({trustAttempted:true,trustGone:false,final:'absent'}),'unverified')
  assert.equal(restorationState({trustAttempted:true,trustGone:true,final:'present'}),'authority-present')
  assert.equal(restorationState({trustAttempted:true,trustGone:true,final:'unknown'}),'unverified')
  assert.equal(restorationState({trustAttempted:false,trustGone:false,final:'not-checked'}),'not-applicable')
})

// Probe requirement: native execution guards prevent accidental use on personal computers.
test('Only a GitHub-hosted Windows runner passes the probe guard',()=>{
  const hosted={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'}
  assert.doesNotThrow(()=>requireHostedWindows(hosted,'win32'))
  for(const [env,platform] of [[{},'win32'],[{...hosted,RUNNER_ENVIRONMENT:'self-hosted'},'win32'],[{...hosted,GITHUB_ACTIONS:'false'},'win32'],[hosted,'darwin'],[hosted,'linux']])
    assert.throws(()=>requireHostedWindows(env,platform),/disposable GitHub-hosted Windows runner/)
})

const owned=dialogs=>({owner:'owned',startMs:1796400000123,dialogs,others:0})
const reading=value=>({exited:true,reading:value})
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))

// Probe requirement: bounded child operations with persisted begin and end, observing only the owned child while it runs.
test('An operation records begin before its child starts, reads the owned dialog at the deadline and checks the child afterwards',async()=>{
  const journal=[]
  let ended=false,afterEnd=0,pollIndex=0
  const polls=[owned(0),owned(1)]
  const run=async(program,args,options)=>{
    journal.push({child:'started',timeoutMs:options.timeoutMs})
    options.onStart({pid:6120})
    await pause(150)
    ended=true
    return {exitCode:null,signal:'SIGTERM',timedOut:true,stdout:'',stderr:''}
  }
  const sample=async(pid,startMs)=>{
    assert.equal(pid,6120)
    if(ended){afterEnd++;return reading({owner:'absent',startMs:null,dialogs:0,others:0})}
    // After the first verified sample, every later one is bound to that start time.
    if(pollIndex>0)assert.equal(startMs,1796400000123)
    return reading(polls[Math.min(pollIndex++,polls.length-1)])
  }
  const result=await monitorOperation({run,record:async event=>{journal.push(safeEvent(event))},operation:'trust',program:'powershell.exe',args:[],cwd:'C:\\scratch',timeoutMs:45_000,sample,intervalMs:10})
  assert.deepEqual(journal[0],{event:'operation-begin',operation:'trust'})
  assert.deepEqual(journal[1],{child:'started',timeoutMs:45_000})
  assert.deepEqual(journal.filter(entry=>entry.event==='owned-window').map(({dialogs,others})=>({dialogs,others})),[{dialogs:1,others:0}])
  assert.equal(afterEnd,1,'Only the deliberate survival check may sample after the child ended')
  assert.deepEqual(journal.find(entry=>entry.event==='child-after-end'),{event:'child-after-end',operation:'trust',owner:'absent'})
  const end=journal.find(entry=>entry.event==='operation-end')
  assert.equal(end.timedOut,true)
  assert.equal(end.childGone,true)
  const observer=journal.find(entry=>entry.event==='observer-summary')
  assert.equal(observer.atDeadline,'owned-dialog')
  assert.equal(observer.helpersExited,true)
  assert.equal(classifyStoreChange({...result,authority:'absent',expected:'present'}),'prompt-stall')
  let started=false
  await assert.rejects(monitorOperation({run:async()=>{started=true},record:async()=>{},operation:'trust',program:'powershell.exe',args:[],timeoutMs:Infinity}),/finite deadline/)
  assert.equal(started,false)
})

test('A dialog seen earlier, or only after the child settled, does not make a prompt stall',async()=>{
  let polls=0,releaseRun
  const runMayEnd=new Promise(resolve=>{releaseRun=resolve})
  const sample=async()=>{
    polls++
    if(polls===1)return reading(owned(1))
    // A helper the launcher stopped at its own deadline: its exit is reported, its reading failed.
    if(polls===2)return reading(null)
    // This reading is still in flight when the child settles and only then reports a dialog.
    if(polls===3){releaseRun();await pause(30)}
    return reading(owned(1))
  }
  const run=async(program,args,options)=>{
    options.onStart({pid:6120})
    await runMayEnd
    return {exitCode:null,signal:null,timedOut:true,stdout:'',stderr:''}
  }
  const result=await monitorOperation({run,record:async event=>{safeEvent(event)},operation:'trust',program:'powershell.exe',args:[],timeoutMs:45_000,sample,intervalMs:10})
  assert.equal(result.dialogsMax,1)
  assert.equal(result.atDeadline,'unverified')
  assert.equal(result.childGone,false)
  assert.equal(classifyStoreChange({...result,authority:'absent',expected:'present'}),'stall-owner-unverified')
})

// The operation's monotonic clock, moved by hand so a reading can finish on either side of the deadline.
function handClock(t) {
  const clock={now:0}
  t.mock.method(performance,'now',()=>clock.now)
  return clock
}

// Probe requirement: trust prompt or stall is judged at the launcher's deadline, not while the launcher stops the child,
// and no routine window helper starts once that deadline has passed.
test('A dialog that appears only after the deadline, while the launcher stops the child, does not make a prompt stall',async t=>{
  const clock=handClock(t)
  let routine=0,survival=0,returned=false,lateSeen
  const lateReading=new Promise(resolve=>{lateSeen=resolve})
  const sample=async()=>{
    if(returned){survival++;return reading({owner:'absent',startMs:null,dialogs:0,others:0})}
    routine++
    if(routine===1){clock.now=10;return reading(owned(0))}
    // This helper starts before the 100 ms deadline and reports only after it, while the launcher stops the child.
    clock.now=150
    return reading(owned(1))
  }
  const record=async event=>{
    safeEvent(event)
    if(event.event==='owned-window'&&event.dialogs===1)lateSeen()
  }
  const run=async(program,args,options)=>{
    options.onStart({pid:6120,deadlineAt:performance.now()+100})
    await lateReading
    // Several observation intervals of real time pass before the exit report, so a poll loop that ignored the
    // deadline would start more helpers here.
    await pause(60)
    clock.now=300
    returned=true
    return {exitCode:null,signal:'SIGTERM',timedOut:true,stdout:'',stderr:''}
  }
  const result=await monitorOperation({run,record,operation:'trust',program:'powershell.exe',args:[],timeoutMs:45_000,sample,intervalMs:10})
  assert.equal(routine,2,'no routine helper starts after the deadline')
  assert.equal(survival,1,'the survival check still reads once after the exit report')
  assert.equal(result.dialogsMax,1,'the late dialog was seen')
  assert.equal(result.atDeadline,'owned-no-dialog')
  assert.equal(classifyStoreChange({...result,authority:'absent',expected:'present'}),'stall-no-owned-dialog')
})

// Probe requirement: a trust prompt is judged at the launcher's deadline; a slow exit report after it changes nothing.
test('A dialog read before the deadline still makes a prompt stall when the exit report arrives long after it',async t=>{
  const clock=handClock(t)
  let dialogSeen
  const dialogRecorded=new Promise(resolve=>{dialogSeen=resolve})
  const sample=async()=>{
    if(clock.now>=100)return reading({owner:'absent',startMs:null,dialogs:0,others:0})
    clock.now=50
    return reading(owned(1))
  }
  const record=async event=>{
    safeEvent(event)
    if(event.event==='owned-window')dialogSeen()
  }
  const run=async(program,args,options)=>{
    options.onStart({pid:6120})
    await dialogRecorded
    // The deadline was 100 ms; the launcher reports the stopped child 30 s later, beyond one observation cycle.
    clock.now=30_100
    return {exitCode:null,signal:'SIGTERM',timedOut:true,stdout:'',stderr:''}
  }
  const result=await monitorOperation({run,record,operation:'trust',program:'powershell.exe',args:[],timeoutMs:100,sample,intervalMs:10})
  assert.equal(result.elapsedMs,30_100)
  assert.equal(result.atDeadline,'owned-dialog')
  assert.equal(classifyStoreChange({...result,authority:'absent',expected:'present'}),'prompt-stall')
})

// Probe requirement: bounded child operations with cleanup apply to every child, observation helpers included.
test('An observation helper without a reported exit ends observation and marks the operation as holding a child',async()=>{
  const observed=async samples=>{
    const journal=[],state={calls:0,ended:false}
    const run=async(program,args,options)=>{
      options.onStart({pid:6120})
      await pause(100)
      state.ended=true
      return {exitCode:null,signal:'SIGTERM',timedOut:true,stdout:'',stderr:''}
    }
    const result=await monitorOperation({run,record:async event=>{journal.push(safeEvent(event))},operation:'trust',program:'powershell.exe',args:[],timeoutMs:45_000,sample:async()=>samples(++state.calls,state),intervalMs:10})
    return {result,journal,calls:state.calls}
  }
  const during=await observed(call=>call===1?reading(owned(0)):{exited:false,reading:null})
  assert.equal(during.calls,2,'no helper starts after one whose exit was not reported, not even the survival check')
  assert.equal(during.result.helpersExited,false)
  assert.equal(during.result.afterEnd,'not-checked')
  assert.equal(during.journal.find(entry=>entry.event==='observer-summary').helpersExited,false)
  const survival=await observed((call,state)=>state.ended?{exited:false,reading:null}:reading(owned(0)))
  assert.equal(survival.result.helpersExited,false,'the survival check helper follows the same exit rule')
  assert.equal(survival.result.afterEnd,'unknown')
  assert.equal(survival.journal.find(entry=>entry.event==='observer-summary').helpersExited,false)
})

test('Only a launcher report or a launch that never started counts as the child being gone',async()=>{
  const outcome=async run=>{
    const {childGone,launchFailed}=await monitorOperation({run,record:async()=>{},operation:'inspect',program:'powershell.exe',args:[],timeoutMs:45_000})
    return {childGone,launchFailed}
  }
  assert.deepEqual(await outcome(async()=>{throw new Error('spawn powershell.exe ENOENT')}),{childGone:true,launchFailed:true})
  assert.deepEqual(await outcome(async(program,args,options)=>{options.onStart({pid:6120});throw new Error('launcher lost the child')}),{childGone:false,launchFailed:false})
  assert.deepEqual(await outcome(async()=>({exitCode:0,signal:null,timedOut:false})),{childGone:true,launchFailed:false})
  assert.deepEqual(await outcome(async()=>({exitCode:null,signal:null,timedOut:true})),{childGone:false,launchFailed:false})
})

test('Identities count as written before a stall only when the complete set appears before the deadline',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'windows-pre-services-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const watchInspect=async({timeoutMs,writes})=>{
    const file=join(folder,`identities-${timeoutMs}.json`)
    const journal=[]
    const run=async()=>{
      for(const [at,text] of writes)setTimeout(()=>writeFile(file,text),at)
      await pause(1000)
      return {exitCode:null,signal:'SIGTERM',timedOut:true,stdout:'',stderr:''}
    }
    const result=await monitorOperation({run,record:async event=>{journal.push(safeEvent(event))},operation:'inspect',program:'powershell.exe',args:[],timeoutMs,identities:{file,matches:text=>identitiesMatch(text,EXPECTED_CONFIGURATION)}})
    return {result,journal}
  }
  const partial=RECORDED_IDENTITIES.slice(0,RECORDED_IDENTITIES.length/2)
  const onTime=await watchInspect({timeoutMs:45_000,writes:[[0,partial],[400,RECORDED_IDENTITIES]]})
  assert.ok(onTime.result.identitiesMs>=400,'the partial file read before then must not count')
  assert.deepEqual(onTime.journal.filter(entry=>entry.event==='identities-complete').length,1)
  assert.equal(classifyInspect({...onTime.result,identities:'valid'}),'write-before-exit-timeout')
  const late=await watchInspect({timeoutMs:100,writes:[[150,RECORDED_IDENTITIES]]})
  assert.equal(late.result.identitiesMs,null)
  assert.equal(late.journal.some(entry=>entry.event==='identities-complete'),false)
  assert.equal(classifyInspect({...late.result,identities:'valid'}),'timeout-identities-unconfirmed')
})

// Intent: the diagnostic safety contract stops trust at the first inspect divergence. OS children
// are stand-ins; the public certificate comes from Node's bundled roots, never a person's store.
for(const mode of ['failed-inspect','timed-out-inspect','cutoff-after-store-read','clean-inspect'])test(`first-failure trust ordering and admission: ${mode}`,async t=>{
  const root=await mkdtemp(join(tmpdir(),'windows-first-failure-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const sourceRoot=join(root,'source'),privateRoot=join(root,'private'),scripts=join(sourceRoot,'scripts/native-tests/desktop-updates')
  await mkdir(scripts,{recursive:true});await mkdir(privateRoot)
  await writeFile(join(scripts,'windows-resources.ps1'),'')
  await writeFile(join(scripts,'candidate-catalog.mjs'),`export async function candidateCatalog(){return ${JSON.stringify(recordedCandidates())}}`)
  const savedPlatform=Object.getOwnPropertyDescriptor(process,'platform'),savedEnv={...process.env}
  Object.defineProperty(process,'platform',{...savedPlatform,value:'win32'})
  Object.assign(process.env,{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'})
  t.after(()=>{
    Object.defineProperty(process,'platform',savedPlatform)
    for(const name of Object.keys(process.env))if(!Object.hasOwn(savedEnv,name))delete process.env[name]
    Object.assign(process.env,savedEnv)
  })
  const actions=[],records=[]
  let storeReads=0,trusted=false
  const ok=stdout=>({exitCode:0,signal:null,timedOut:false,stdout:stdout??'',stderr:''})
  const run=async(program,args)=>{
    if(args[0]==='req') {await writeFile(args[args.indexOf('-out')+1],rootCertificates[0]);return ok()}
    const action=args[args.indexOf('-Action')+1]
    if(action==='authority') {
      storeReads++
      return ok(JSON.stringify({thumbprint:args[args.indexOf('-Thumbprint')+1],count:trusted?1:0}))
    }
    actions.push(action)
    if(action==='inspect') {
      const config=JSON.parse(await readFile(args[args.indexOf('-Configuration')+1],'utf8'))
      await writeFile(config.identities,RECORDED_IDENTITIES)
      return mode==='timed-out-inspect'?{exitCode:null,signal:'SIGTERM',timedOut:true,stdout:'',stderr:''}:mode==='failed-inspect'?{exitCode:1,signal:null,timedOut:false,stdout:'',stderr:''}:ok()
    }
    if(action==='trust')trusted=true
    else if(action==='untrust')trusted=false
    else assert.fail('Unexpected native action')
    return ok()
  }
  const summary=await runWindowsPreServices({root:privateRoot,evidence:root,artifactRoot:root,sourceRoot,record:async event=>{records.push(event)},run,admit:()=>mode!=='cutoff-after-store-read'||storeReads===0})
  assert.deepEqual(actions,mode==='clean-inspect'?['inspect','trust','untrust']:['inspect'])
  assert.equal(summary.trust.outcome,mode==='clean-inspect'?'exited-clean':'not-run')
  assert.equal(summary.restoration,mode==='clean-inspect'?'verified-absent':'not-applicable')
  assert.equal(summary.privateCleanup,'complete')
  assert.equal(summary.stopped,mode==='cutoff-after-store-read'?'job-deadline':null)
  assert.equal(records.some(event=>event.event==='operation-begin'&&event.operation==='trust'),mode==='clean-inspect')
})
