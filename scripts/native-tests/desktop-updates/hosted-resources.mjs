import {readFile,writeFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {join,resolve} from 'node:path'
import {randomUUID,X509Certificate} from 'node:crypto'
import {createHostedMacKeychain} from './mac-keychain.mjs'
import {hostedCommand,requireHostedDesktop} from './hosted-command.mjs'
import {windowsResourceAction} from './native-result.mjs'

export async function hostedResources({root,application,certificates,candidates,evidence}) {
  requireHostedDesktop()
  let sequence=0,trustAttempted=false,keychain,closed=false
  const fingerprint=new X509Certificate(await readFile(certificates.authority)).fingerprint.replaceAll(':','')
  const system='/Library/Keychains/System.keychain'
  const config=join(root,'resources-private.json')
  const windows={application,authority:certificates.authority,owner:randomUUID(),marker:join(root,'credential-owner'),identities:join(evidence,'package-identities.json'),packages:candidates.map(candidate=>({file:candidate.file,family:candidate.family,version:candidate.version,expected:candidate.provenance.packageVersion})),msis:candidates.filter(candidate=>candidate.family==='msi').map(candidate=>candidate.file)}
  await writeFile(config,JSON.stringify(windows),{flag:'wx',mode:0o600})
  const run=(program,args)=>hostedCommand(program,args,{log:join(root,`resource-${++sequence}-private.log`)})
  const windowsAction=action=>{
    const diagnostic=join(root,`resource-${sequence+1}-failure-private.json`)
    return windowsResourceAction(action,diagnostic,()=>run('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('scripts/native-tests/desktop-updates/windows-resources.ps1'),'-Configuration',config,'-Action',action,'-Diagnostic',diagnostic]))
  }
  const hasCertificate=()=>execFileSync('/usr/bin/security',['find-certificate','-a','-Z',system],{encoding:'utf8'}).includes(fingerprint)
  const untrust=async()=>{
    if(!trustAttempted)return
    if(process.platform==='darwin') {
      await run('sudo',['-n','/usr/bin/security','remove-trusted-cert','-d',certificates.authority])
      if(hasCertificate()) {
        await run('sudo',['-n','/usr/bin/security','delete-certificate','-Z',fingerprint,system])
        if(hasCertificate())throw new Error('Disposable certificate cleanup was incomplete')
      }
    } else await windowsAction('untrust')
    trustAttempted=false
  }
  try {
    if(process.platform==='darwin') {
      keychain=createHostedMacKeychain(root)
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
        else {keychain.close();keychain=createHostedMacKeychain(root)}
      },
      async uninstall(){if(process.platform==='win32')await windowsAction('uninstall')},
      async close(isStopped){
        if(closed)return
        if(await isStopped()!==true)throw new Error('Stop the fixture before restoring credentials and trust')
        const errors=[]
        if(process.platform==='win32')for(const action of ['uninstall','reset'])try{await windowsAction(action)}catch(error){errors.push(error)}
        try{await untrust()}catch(error){errors.push(error)}
        try{keychain?.close()}catch(error){errors.push(error)}
        if(errors.length)throw new AggregateError(errors,'Disposable resource restoration failed')
        closed=true
      },
    }
  } catch(error) {
    const errors=[error]
    try{await untrust()}catch(cleanup){errors.push(cleanup)}
    try{keychain?.close()}catch(cleanup){errors.push(cleanup)}
    throw new AggregateError(errors,'Disposable resource setup failed')
  }
}
