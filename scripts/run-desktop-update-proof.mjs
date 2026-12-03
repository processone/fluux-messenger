import assert from 'node:assert/strict'
import {appendFileSync} from 'node:fs'
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {randomBytes,randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:net'
import {candidateSequence} from './disposable-update-candidates.mjs'
import {candidateCatalog} from './native-tests/desktop-updates/candidate-catalog.mjs'
import {createLocalCertificates} from './native-tests/desktop-updates/certificates.mjs'
import {createHostedProfiles} from './native-tests/desktop-updates/owned-profiles.mjs'
import {installHostedFeedMapping} from './native-tests/desktop-updates/host-mapping.mjs'
import {hostedInstallation} from './native-tests/desktop-updates/hosted-installation.mjs'
import {hostedResources} from './native-tests/desktop-updates/hosted-resources.mjs'
import {hostedServices} from './native-tests/desktop-updates/hosted-services.mjs'
import {hostedRuntime} from './native-tests/desktop-updates/hosted-runtime.mjs'
import {nativeRecording} from './native-tests/desktop-updates/native-recording.mjs'
import {nativeJourneys} from './native-tests/desktop-updates/native-journeys.mjs'
import {privateProcess,requireHostedDesktop} from './native-tests/desktop-updates/hosted-command.mjs'
import {nativeFailure,writeNativeResult} from './native-tests/desktop-updates/native-result.mjs'

requireHostedDesktop()
assert.equal(process.arch,process.env.EXPECTED_PROOF_ARCH,'The hosted architecture must match its assigned proof runner')
if(!process.env.RUNNER_TEMP||!process.env.CANDIDATE_OUTPUT||!process.env.PROOF_OUTPUT)throw new Error('Missing isolated native proof folders')
execFileSync('git',['diff','--exit-code'],{stdio:'pipe'})
const head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
assert.match(process.env.EXPECTED_PROOF_HEAD??'',/^[a-f0-9]{40}$/,'An exact reviewed proof commit is required')
assert.equal(head,process.env.EXPECTED_PROOF_HEAD,'The fixture source must be the reviewed commit before resource setup')
const versions=candidateSequence(JSON.parse(process.env.CANDIDATE_VERSIONS)).map(identity=>identity.version)
const candidates=await candidateCatalog(resolve(process.env.CANDIDATE_OUTPUT),{head})
const evidence=resolve(process.env.PROOF_OUTPUT)
await mkdir(evidence)
const root=await mkdtemp(join(process.env.RUNNER_TEMP,'fluux-native-proof-'))
const labels=JSON.parse(await readFile('apps/fluux/src/i18n/locales/en.json','utf8'))
const account={jid:`native-${randomUUID()}@updater-proof.invalid`,password:randomBytes(32).toString('base64url'),seedText:'Updater proof history preserved across replacements'}
const journal=join(evidence,'native-events.jsonl')
await writeFile(journal,'',{flag:'wx',mode:0o600})
const record=event=>appendFileSync(journal,JSON.stringify(event)+'\n')
const outcome={head,platform:process.platform,arch:process.arch,scenarios:[],limitations:['Recompiled legacy source, not the publicly signed production binary.','Disposable updater signing, ad-hoc Mac signing and unsigned Windows packages do not qualify production Gatekeeper, notarization or Authenticode.'],cleanup:'pending',result:'incomplete'}
let installation,profiles,resources,mapping,services,runtime,failure
const port=async()=>{
  const server=createServer()
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const value=server.address().port
  await new Promise(resolve=>server.close(resolve))
  return value
}
try {
  const certRoot=join(root,'certificates');await mkdir(certRoot)
  const certificates=await createLocalCertificates(certRoot)
  installation=await hostedInstallation(root,record)
  profiles=await createHostedProfiles()
  resources=await hostedResources({root,application:installation.application,certificates,candidates,evidence})
  mapping=await installHostedFeedMapping()
  for(const family of process.platform==='win32'?['msi','nsis']:['macos']) {
   for(let round=1;round<=3;round++) {
    const mediaFamily=`${family}-round-${round}`
    const familyRoot=join(root,mediaFamily);await mkdir(familyRoot)
    const chosen=candidates.filter(candidate=>candidate.family===family)
    const legacy=chosen.find(candidate=>candidate.legacy)
    assert.ok(legacy,'The same-key legacy candidate is required')
    const rendererPort=process.platform==='win32'?await port():undefined
    services=await hostedServices({root:familyRoot,certificates,account,candidates:chosen,events:join(evidence,`${mediaFamily}-service-events.jsonl`)})
    runtime=await hostedRuntime({root:join(familyRoot,'runtime'),application:installation.application,evidence,record,rendererPort})
    const movie=await nativeRecording(familyRoot,evidence,runtime,record)
    const fresh=async(version,choice)=>{
      await installation.stop()
      await resources.uninstall()
      await resources.reset(installation.isStopped)
      await profiles.resetWhileStopped(installation.isStopped)
      await services.set({stable:null,beta:null,badSignature:false,interruptDownload:false,malformed:false,offline:false,paused:[]})
      await runtime.ui.until(()=>services.state(),value=>value.connections===0,'closed fixture account connections')
      await services.reset()
      if(choice!==undefined)await writeFile(join(profiles.config,'update-channel.json'),choice==='corrupt'?'{broken':JSON.stringify(choice),{flag:'wx',mode:0o600})
      const candidate=chosen.find(candidate=>candidate.version===version)
      assert.ok(candidate,'The exact candidate must exist')
      await installation.install(candidate)
      record({event:'fixture-fresh-install',family,version,preference:choice??'absent'})
    }
    const foregroundProbe=async()=>{
      const before=await runtime.ui.state(),configuration=join(familyRoot,'foreign-window-private.json'),log=join(familyRoot,'foreign-window-private.log')
      assert.ok(before.running&&before.window)
      await writeFile(configuration,JSON.stringify({...before,application:installation.application}),{flag:'wx',mode:0o600})
      const child=await privateProcess('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('scripts/native-tests/desktop-updates/windows-foreground-probe.ps1'),'-Configuration',configuration],{log})
      try {
        const foreign=await runtime.ui.until(async()=>{
          const line=(await readFile(log,'utf8')).split(/\r?\n/)[0]
          if(!line)return null
          try{return JSON.parse(line)}catch{throw new Error('The foreign foreground window did not become ready')}
        },value=>value?.ready===true,'foreign foreground window')
        assert.notEqual(foreign.pid,before.pid);assert.equal(foreign.ownerWindow,before.window)
        const rejected=await runtime.bridge.issue({op:'assert-foreground'})
        assert.equal(rejected.rejected,true)
        assert.equal(rejected.fixturePid,before.pid);assert.equal(rejected.fixtureWindow,before.window)
        assert.equal(rejected.foregroundPid,foreign.pid);assert.equal(rejected.foregroundWindow,foreign.window)
        record({event:'native-foreign-foreground-rejected',fixturePid:before.pid,foreignPid:foreign.pid,ownedPopup:true})
      } finally {await child.close();await runtime.bridge.issue({op:'activate'})}
    }
    const context={runtime,services,profiles,account,labels,versions,fresh,record,movie,evidence,family:mediaFamily,root:familyRoot,rendererPort,legacy,foregroundProbe}
    const journeys=nativeJourneys(context)
    for(const [id,method] of [['channel-ui','channelUI'],['updater-authority','authority'],['signed-upgrade-journeys','signedJourneys'],['fresh-beta-installer-seeding','freshBeta']]) {
      context.scenario=id
      record({event:'native-scenario-start',family,round,id})
      await journeys[method]()
      outcome.scenarios.push({family,round,id,result:'pass',scope:'Disposable native updater and account continuity; production OS signing remains outside this run'})
      record({event:'native-scenario-pass',family,round,id})
    }
    await installation.stop();await runtime.close();runtime=undefined
    await services.close();services=undefined
    await resources.uninstall()
   }
  }
} catch(error) {
  failure=error
  outcome.reason=error.message
  outcome.failure=nativeFailure(error)
  record({event:'native-proof-stopped',reason:error.message})
} finally {
  const errors=[]
  const clean=async action=>{try{await action()}catch(error){errors.push(error)}}
  await clean(()=>writeNativeResult(evidence,root,outcome))
  await clean(async()=>{await installation?.stop()})
  await clean(async()=>{await runtime?.close()})
  await clean(async()=>{await services?.close()})
  await clean(async()=>{await profiles?.close(installation.isStopped)})
  await clean(async()=>{await resources?.close(installation.isStopped)})
  await clean(async()=>{await installation?.close()})
  await clean(async()=>{mapping?.close()})
  outcome.cleanup=errors.length?'failed':'complete'
  outcome.result=failure||errors.length?'incomplete':'disposable-functional-pass'
  if(errors.length)outcome.cleanupErrors=errors.map(error=>nativeFailure(error,1))
  await writeNativeResult(evidence,root,outcome,{discard:!errors.length})
  if(failure||errors.length)process.exitCode=1
}
