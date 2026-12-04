import {test} from 'node:test'
import assert from 'node:assert/strict'
import {
  inspectionPackages,identitiesMatch,resourceArguments,helperArguments,parseAuthorityReport,parseOwnedWindows,parseResourceDiagnostic,
  safeEvent,classifyInspect,classifyStoreChange,firstDivergence,restorationState,requireHostedWindows,monitorOperation,
} from './windows-pre-services.mjs'

// package-identities.json exactly as hosted run 47085909725's inspect wrote it on its Windows job, CRLF layout kept.
const RECORDED_IDENTITIES="[\r\n    {\r\n        \"packageVersion\":  \"0.19.127\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.19.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.19.127\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.19.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.63\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.63\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.10\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0-beta.10\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.10\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0-beta.10\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.2\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0-beta.2\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.2\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0-beta.2\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.32\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.20.0-rc.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.20.32\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.20.0-rc.1\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.19.0\",\r\n        \"family\":  \"msi\",\r\n        \"version\":  \"0.19.0\"\r\n    },\r\n    {\r\n        \"packageVersion\":  \"0.19.0\",\r\n        \"family\":  \"nsis\",\r\n        \"version\":  \"0.19.0\"\r\n    }\r\n]"
const RECORDED_ROWS=JSON.parse(RECORDED_IDENTITIES)
// Provenance sources of that archive: the run's head for built candidates, the workflow's baseline commit for the legacy fixture.
const RUN_HEAD='e378f9aa68f254cfbfa6ef0d10b7eba3abbd3924'
const BASELINE='904de3b3e9b4c75c7c908efa3b67b8b9f21e2421'

// Candidate rows in the shape candidateCatalog returns, in the order the hosted runner listed the archive folders.
function recordedCandidates() {
  return RECORDED_ROWS.map(row=>{
    const legacy=row.version==='0.19.0'
    const folder=`D:\\a\\_temp\\desktop-update-candidates\\${legacy?'legacy-':''}${row.version}`
    return {version:row.version,family:row.family,legacy,file:`${folder}\\Fluux Messenger_${row.packageVersion}_x64${row.family==='msi'?'_en-US.msi':'-setup.exe'}`,
      provenance:{...(legacy?{fixture:'recompiled-legacy-source'}:{}),source:legacy?BASELINE:RUN_HEAD,packageVersion:row.packageVersion,platform:'win32',arch:'x64'}}
  })
}

// Probe requirement: construct the exact twelve-package inspection configuration from validated provenance.
test("Inspection configuration keeps the pinned run's twelve packages and accepts what that run's inspect wrote",()=>{
  const candidates=recordedCandidates()
  const packages=inspectionPackages(candidates)
  assert.deepEqual(packages,candidates.map(candidate=>({file:candidate.file,family:candidate.family,version:candidate.version,expected:candidate.provenance.packageVersion})))
  assert.equal(packages.length,12)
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
  const packages=inspectionPackages(recordedCandidates())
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
  }))assert.equal(identitiesMatch(text,packages),false,name)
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
  const end={event:'operation-end',operation:'trust',exitCode:null,timedOut:true,signalled:true,launchFailed:false,elapsedMs:45012}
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
  for(const text of [
    '{"owner":"owned","startMs":1796400000123,"dialogs":1,"others":0,"title":"Security Warning"}',
    '{"owner":"owned","startMs":null,"dialogs":1,"others":0}',
    '{"owner":"absent","startMs":null,"dialogs":1,"others":0}',
    '{"owner":"owned","startMs":1796400000123,"dialogs":1.5,"others":0}',
    '{"owner":"other","startMs":null,"dialogs":0,"others":0}',
  ])assert.throws(()=>parseOwnedWindows(text),/Invalid owned-window report/)
})

// Probe requirement: distinguish inspect-write-before-child-exit, trust prompt or stall, and clean exits with the next mapping stage unresolved.
test('Outcomes separate a written-but-stalled inspect, a trust prompt, a stall and clean exits',()=>{
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'valid'}),'write-before-exit-timeout')
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'missing'}),'timeout-before-identities')
  assert.equal(classifyInspect({exitCode:null,timedOut:true,identities:'invalid'}),'timeout-before-identities')
  assert.equal(classifyInspect({exitCode:0,timedOut:false,identities:'valid'}),'exited-clean')
  assert.equal(classifyInspect({exitCode:0,timedOut:false,identities:'missing'}),'identities-invalid')
  assert.equal(classifyInspect({exitCode:1,timedOut:false,identities:'missing'}),'failed')
  assert.equal(classifyStoreChange({exitCode:null,timedOut:true,ownerSeen:true,dialogsMax:1}),'prompt-stall')
  assert.equal(classifyStoreChange({exitCode:null,timedOut:true,ownerSeen:true,dialogsMax:0}),'stall-no-owned-dialog')
  assert.equal(classifyStoreChange({exitCode:null,timedOut:true,ownerSeen:false,dialogsMax:0}),'stall-owner-unverified')
  assert.equal(classifyStoreChange({exitCode:0,timedOut:false,ownerSeen:true,dialogsMax:0}),'exited-clean')
  assert.equal(classifyStoreChange({exitCode:1,timedOut:false,ownerSeen:true,dialogsMax:0}),'failed')
  assert.equal(firstDivergence({inspect:'write-before-exit-timeout',trust:'exited-clean'}),'inspect-write-before-child-exit')
  assert.equal(firstDivergence({inspect:'timeout-before-identities',trust:'prompt-stall'}),'inspect-stall-before-identities')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'prompt-stall'}),'trust-prompt-stall')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'stall-owner-unverified'}),'trust-stall-without-owned-prompt')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'not-run'}),'trust-not-run')
  assert.equal(firstDivergence({inspect:'exited-clean',trust:'exited-clean'}),'clean-exits-next-stage-unresolved')
  assert.equal(firstDivergence({inspect:'not-run',trust:'not-run'}),'not-started')
})

// Probe requirement: removal must verify the exact owned thumbprint absent and report failures, not rely on VM disposal.
test('Restoration is verified only when the authority is absent and the trust child is gone',()=>{
  assert.equal(restorationState({trustAttempted:true,trustChild:'exited',final:'absent'}),'verified-absent')
  assert.equal(restorationState({trustAttempted:true,trustChild:'absent',final:'absent'}),'verified-absent')
  assert.equal(restorationState({trustAttempted:true,trustChild:'owned',final:'absent'}),'unverified')
  assert.equal(restorationState({trustAttempted:true,trustChild:'not-checked',final:'absent'}),'unverified')
  assert.equal(restorationState({trustAttempted:true,trustChild:'exited',final:'present'}),'authority-present')
  assert.equal(restorationState({trustAttempted:true,trustChild:'exited',final:'unknown'}),'unverified')
  assert.equal(restorationState({trustAttempted:false,trustChild:'not-checked',final:'not-checked'}),'not-applicable')
})

// Probe requirement: native execution guards prevent accidental use on personal computers.
test('Only a GitHub-hosted Windows runner passes the probe guard',()=>{
  const hosted={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'}
  assert.doesNotThrow(()=>requireHostedWindows(hosted,'win32'))
  for(const [env,platform] of [[{},'win32'],[{...hosted,RUNNER_ENVIRONMENT:'self-hosted'},'win32'],[{...hosted,GITHUB_ACTIONS:'false'},'win32'],[hosted,'darwin'],[hosted,'linux']])
    assert.throws(()=>requireHostedWindows(env,platform),/disposable GitHub-hosted Windows runner/)
})

// Probe requirement: bounded child operations with persisted begin and end, observing only the owned child while it runs.
test('An operation records begin before its child starts, observes only while it runs and checks the child after a deadline',async()=>{
  const journal=[]
  let ended=false,afterEnd=0,pollIndex=0
  const polls=[
    {owner:'owned',startMs:1796400000123,dialogs:0,others:0},
    {owner:'owned',startMs:1796400000123,dialogs:1,others:0},
  ]
  const run=async(program,args,options)=>{
    journal.push({child:'started',timeoutMs:options.timeoutMs})
    options.onStart({pid:6120})
    await new Promise(resolve=>setTimeout(resolve,150))
    ended=true
    return {exitCode:null,signal:'SIGTERM',timedOut:true,stdout:'',stderr:''}
  }
  const sample=async(pid,startMs)=>{
    assert.equal(pid,6120)
    if(ended){afterEnd++;return {owner:'absent',startMs:null,dialogs:0,others:0}}
    // After the first verified sample, every later one is bound to that start time.
    if(pollIndex>0)assert.equal(startMs,1796400000123)
    return polls[Math.min(pollIndex++,polls.length-1)]
  }
  const result=await monitorOperation({run,record:async event=>{journal.push(safeEvent(event))},operation:'trust',program:'powershell.exe',args:[],cwd:'C:\\scratch',timeoutMs:45_000,sample,intervalMs:10})
  assert.deepEqual(journal[0],{event:'operation-begin',operation:'trust'})
  assert.deepEqual(journal[1],{child:'started',timeoutMs:45_000})
  assert.deepEqual(journal.filter(entry=>entry.event==='owned-window').map(({dialogs,others})=>({dialogs,others})),[{dialogs:1,others:0}])
  assert.equal(afterEnd,1,'Only the deliberate survival check may sample after the child ended')
  assert.deepEqual(journal.at(-1),{event:'child-after-end',operation:'trust',owner:'absent'})
  const end=journal.find(entry=>entry.event==='operation-end')
  assert.equal(end.timedOut,true)
  assert.equal(end.exitCode,null)
  assert.equal(classifyStoreChange(result),'prompt-stall')
  let started=false
  await assert.rejects(monitorOperation({run:async()=>{started=true},record:async()=>{},operation:'trust',program:'powershell.exe',args:[],timeoutMs:Infinity}),/finite deadline/)
  assert.equal(started,false)
})
