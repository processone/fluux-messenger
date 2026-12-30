import {mkdir,cp,readdir,writeFile,readFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {createDriverBridge} from './driver-bridge.mjs'
import {nativeUI} from './native-ui.mjs'
import {setupRollbackFailure,readinessFailure} from './native-result.mjs'
import {privateProcess,hostedCommand,requireHostedDesktop} from './hosted-command.mjs'

const driverSignals=[
  ['config-invalid',/error: -\[ProofUITests\.ProofUITests testNativeCommands\] : failed - proof-driver-failure=config-invalid(?:\s|$)/],
  ['exchange-failed',/error: -\[ProofUITests\.ProofUITests testNativeCommands\] : failed - proof-driver-failure=exchange-failed(?:\s|$)/],
  ['runner-exited-before-start',/test runner exited before starting test execution/i],
  ['runner-never-bootstrapped',/operation never finished bootstrapping/i],
  ['runner-connection-timeout',/test runner hung before establishing connection/i],
  ['automation-mode-timeout',/timed out while enabling automation mode/i],
  ['ui-testing-initialization',/failed to initialize for UI testing/i],
]

export function driverReadinessFailure(result,log='') {
  const error=readinessFailure('driver-exit')
  Object.assign(error,{proofProcess:true,exitCode:result.code,signal:result.signal,spawnFailed:result.spawnFailed===true,errorCode:result.errorCode,driverDiagnostic:log===null?'log-unavailable':driverSignals.find(([,pattern])=>pattern.test(log))?.[0]??'unclassified'})
  return error
}

export async function waitForDriverReadiness(controlled,child,log) {
  let timer
  try {
    await Promise.race([controlled.connected(),child.exited.then(async result=>{let text='';if(log)try{text=await readFile(log,'utf8')}catch{text=null};throw driverReadinessFailure(result,text)}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(readinessFailure('driver-timeout')),120_000)})])
  } finally {clearTimeout(timer)}
}

export function injectMacDriverConfiguration(run,configuration) {
  const targets=run.TestConfigurations?.flatMap(configuration=>configuration.TestTargets)||Object.values(run).filter(value=>value&&typeof value==='object'&&value.TestBundlePath)
  if(targets.length!==1)throw new Error('Unexpected native UI test targets')
  for(const target of targets)target.EnvironmentVariables={...target.EnvironmentVariables,FLUUX_PROOF_CONFIG_JSON:JSON.stringify(configuration)}
}

export async function hostedRuntime({root,application,evidence,record,rendererPort}) {
  requireHostedDesktop()
  await mkdir(root)
  const configuration=join(root,'driver-config.json')
  const captures=join(root,'captures-private');await mkdir(captures)
  const token=randomBytes(32).toString('hex')
  const controlled=await createDriverBridge(token,{record})
  let child
  try {
    const settings={endpoint:controlled.endpoint,token,application,bundle:application,identifier:'net.processone.fluux',evidence,captures}
    if(process.platform==='darwin') {
      const source=join(root,'source'),derived=join(root,'derived')
      await cp(resolve('scripts/native-tests/desktop-updates/mac-ui'),source,{recursive:true})
      await hostedCommand('xcodegen',['generate','--spec',join(source,'project.yml')],{cwd:source,log:join(root,'generate-private.log')})
      await hostedCommand('xcodebuild',['build-for-testing','-project',join(source,'DesktopUpdateProof.xcodeproj'),'-scheme','DesktopUpdateProof','-destination','platform=macOS','-derivedDataPath',derived,'CODE_SIGN_IDENTITY=-','DEVELOPMENT_TEAM='],{log:join(root,'compile-private.log')})
      const products=join(derived,'Build','Products')
      const runs=(await readdir(products)).filter(name=>name.endsWith('.xctestrun'))
      if(runs.length!==1)throw new Error('Expected exactly one native test-run description')
      const original=join(products,runs[0]),modified=join(products,`configured-${runs[0]}`)
      const run=JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',original],{encoding:'utf8'}))
      injectMacDriverConfiguration(run,settings)
      await writeFile(modified,JSON.stringify(run),{mode:0o600})
      execFileSync('/usr/bin/plutil',['-convert','xml1',modified],{stdio:'pipe'})
      child=await privateProcess('xcodebuild',['test-without-building','-xctestrun',modified,'-destination','platform=macOS','-resultBundlePath',join(root,'private.xcresult')],{log:join(root,'driver-private.log')})
    } else {
      await writeFile(configuration,JSON.stringify(settings),{flag:'wx',mode:0o600})
      child=await privateProcess('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('scripts/native-tests/desktop-updates/windows-ui.ps1'),'-Configuration',configuration],{log:join(root,'driver-private.log'),env:{...process.env,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-address=127.0.0.1 --remote-debugging-port=${rendererPort}`}})
    }
    await waitForDriverReadiness(controlled,child,join(root,'driver-private.log'))
    return {
      captures,bridge:controlled,ui:nativeUI(controlled,{record,timeout:120_000}),
      async close(){try{await controlled.issue({op:'finish'});await child.wait()}finally{await controlled.close();await child.close()}},
    }
  } catch(error) {
    const errors=[]
    for(const action of [()=>controlled.close(),()=>child?.close()])try {await action()}catch(cleanup){errors.push(cleanup)}
    if(errors.length)throw setupRollbackFailure(error,errors)
    throw error
  }
}
