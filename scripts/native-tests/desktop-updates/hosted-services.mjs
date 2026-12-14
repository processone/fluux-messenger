import {readFile,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {randomBytes} from 'node:crypto'
import {privateProcess,requireHostedDesktop} from './hosted-command.mjs'
import {setupRollbackFailure} from './native-result.mjs'

export async function hostedServices({root,certificates,account,candidates,events}) {
  requireHostedDesktop()
  const token=randomBytes(32).toString('hex')
  await writeFile(events,'',{flag:'wx',mode:0o600})
  const log=join(root,'services-private.log')
  const script=resolve('scripts/native-tests/desktop-updates/services-runner.mjs')
  const input=JSON.stringify({httpsPort:443,certificate:certificates.files.certificate,key:certificates.files.key,account,candidates,token,events})
  const args=process.platform==='darwin'?['-n','--preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT','--',process.execPath,script]:[script]
  const child=await privateProcess(process.platform==='darwin'?'sudo':process.execPath,args,{log,input})
  let exited=false
  child.exited.then(()=>{exited=true})
  try {
    const deadline=performance.now()+20_000
    let ready
    while(!ready) {
      if(exited||performance.now()>=deadline)throw new Error('Fixed-feed services did not become ready')
      const line=(await readFile(log,'utf8')).split('\n')[0]
      if(line) {try{ready=JSON.parse(line)}catch{throw new Error('Invalid fixed-feed readiness response')}}
      if(!ready)await delay(100)
    }
    if(ready.ready!==true||ready.port!==443||!Number.isInteger(ready.controlPort))throw new Error('Invalid fixed-feed ports')
    const control=async(route,body)=>{
      const response=await fetch(`http://127.0.0.1:${ready.controlPort}${route}`,{method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(10_000)})
      if(!response.ok)throw new Error('Fixture control rejected the transition')
      return response.json()
    }
    return {
      state:()=>control('/state'),set:value=>control('/state',value),reset:()=>control('/reset-account',{}),
      async events(){const text=await readFile(events,'utf8');return text.trim()?text.trim().split('\n').map(line=>JSON.parse(line)):[]},
      async close(){try{if(!exited){await control('/shutdown',{});await child.wait()}}finally{await child.close()}},
    }
  } catch(error) {
    try {await child.close()}catch(cleanup){throw setupRollbackFailure(error,[cleanup])}
    throw error
  }
}
