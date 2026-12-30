import {readFile,writeFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {join,resolve} from 'node:path'
import {randomUUID,X509Certificate} from 'node:crypto'
import {createHostedMacKeychain} from './mac-keychain.mjs'
import {hostedCommand,requireHostedDesktop} from './hosted-command.mjs'
import {windowsResourceAction,setupRollbackFailure} from './native-result.mjs'

export async function restoreMacTrust({run,hasCertificate,record,authority,fingerprint,system}) {
  record('security-remove-trusted-cert')
  await run('sudo',['-n','/usr/bin/security','remove-trusted-cert','-d',authority],{timeoutMs:20_000})
  record('security-find-certificate')
  if(hasCertificate()) {
    record('security-delete-certificate')
    await run('sudo',['-n','/usr/bin/security','delete-certificate','-Z',fingerprint,system],{timeoutMs:20_000})
    record('security-find-certificate-after-delete')
    if(hasCertificate())throw new Error('Disposable certificate cleanup was incomplete')
  }
}

export async function hostedResources({root,application,certificates,candidates,evidence,recordRollback=()=>{}}) {
  requireHostedDesktop()
  let sequence=0,trustAttempted=false,keychain,closed=false
  const fingerprint=new X509Certificate(await readFile(certificates.authority)).fingerprint.replaceAll(':','')
  const system='/Library/Keychains/System.keychain'
  const config=join(root,'resources-private.json')
  const windows={application,authority:certificates.authority,owner:randomUUID(),marker:join(root,'credential-owner'),identities:join(evidence,'package-identities.json'),packages:candidates.map(candidate=>({file:candidate.file,family:candidate.family,version:candidate.version,expected:candidate.provenance.packageVersion})),msis:candidates.filter(candidate=>candidate.family==='msi').map(candidate=>candidate.file)}
  await writeFile(config,JSON.stringify(windows),{flag:'wx',mode:0o600})
  const run=(program,args,options={})=>hostedCommand(program,args,{...options,...(options.timeoutMs&&process.platform==='darwin'?{stopGroup:async pid=>{
    if(!Number.isSafeInteger(pid)||pid<=1)throw new Error('Invalid owned process group')
    await hostedCommand('sudo',['-n','/bin/kill','-KILL','--',`-${pid}`],{timeoutMs:5_000,log:join(root,`resource-${++sequence}-termination-private.log`)})
  }}:{}),log:join(root,`resource-${++sequence}-private.log`)})
  const windowsAction=action=>{
    const diagnostic=join(root,`resource-${sequence+1}-failure-private.json`)
    return windowsResourceAction(action,diagnostic,()=>run('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('scripts/native-tests/desktop-updates/windows-resources.ps1'),'-Configuration',config,'-Action',action,'-Diagnostic',diagnostic]))
  }
  const hasCertificate=()=>execFileSync('/usr/bin/security',['find-certificate','-a','-Z',system],{encoding:'utf8',timeout:20_000,killSignal:'SIGKILL'}).includes(fingerprint)
  const untrust=async(record=()=>{})=>{
    if(!trustAttempted)return
    if(process.platform==='darwin') {
      await restoreMacTrust({run,hasCertificate,record,authority:certificates.authority,fingerprint,system})
    } else {record('windows-resource-untrust');await windowsAction('untrust')}
    trustAttempted=false
  }
  try {
    if(process.platform==='darwin') {
      keychain=createHostedMacKeychain(root,undefined,recordRollback)
      if(hasCertificate())throw new Error('Disposable certificate unexpectedly exists')
      trustAttempted=true
      await run('sudo',['-n','/usr/bin/security','add-trusted-cert','-d','-r','trustRoot','-k',system,certificates.authority])
      await run('/usr/bin/security',['verify-cert','-c',certificates.files.certificate,'-p','ssl','-s','github.com','-q'])
    } else {
      await windowsAction('claim')
      await windowsAction('inspect')
      trustAttempted=true
      await windowsAction('trust')
    }
    return {
      async reset(isStopped){
        if(await isStopped()!==true)throw new Error('Stop the fixture before resetting owned credentials')
        if(process.platform==='win32')await windowsAction('reset')
        else {keychain.close();keychain=createHostedMacKeychain(root,undefined,recordRollback)}
      },
      async uninstall(){if(process.platform==='win32')await windowsAction('uninstall')},
      async close(isStopped,record=()=>{}){
        if(closed)return
        if(await isStopped(record)!==true)throw new Error('Stop the fixture before restoring credentials and trust')
        const errors=[]
        if(process.platform==='win32')for(const action of ['uninstall','reset'])try{record(`windows-resource-${action}`);await windowsAction(action)}catch(error){errors.push(error)}
        try{await untrust(record)}catch(error){errors.push(error)}
        try{keychain?.close(record)}catch(error){errors.push(error)}
        if(errors.length)throw new AggregateError(errors,'Disposable resource restoration failed')
        closed=true
      },
    }
  } catch(error) {
    const errors=[]
    try{await untrust(recordRollback)}catch(cleanup){errors.push(cleanup)}
    try{keychain?.close(recordRollback)}catch(cleanup){errors.push(cleanup)}
    throw setupRollbackFailure(error,errors)
  }
}
