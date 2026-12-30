import {spawn} from 'node:child_process'
import {open} from 'node:fs/promises'

export function requireHostedDesktop() {
  if(process.env.GITHUB_ACTIONS!=='true'||process.env.RUNNER_ENVIRONMENT!=='github-hosted'||!['darwin','win32'].includes(process.platform))throw new Error('Native qualification requires a disposable hosted desktop runner')
}

export async function privateProcess(program,args,{input,log,cwd,env=process.env}={}) {
  const output=await open(log,'wx',0o600)
  let child
  const environment=Object.fromEntries(Object.entries(env).filter(([name])=>!/(TOKEN|PASSWORD|SECRET|PRIVATE_KEY|CREDENTIAL|AUTHORIZATION)/i.test(name)&&!['SSH_AUTH_SOCK','GIT_ASKPASS','SSH_ASKPASS'].includes(name)&&!name.startsWith('GIT_CONFIG_')))
  try{child=spawn(program,args,{cwd,env:environment,detached:process.platform==='darwin',stdio:['pipe',output.fd,output.fd]})}
  catch(cause){await output.close();throw new Error('Could not start the owned proof process',{cause})}
  const exited=new Promise(resolve=>{
    child.once('error',error=>resolve({code:null,spawnFailed:true,errorCode:error.code}))
    child.once('exit',(code,signal)=>resolve({code,signal}))
  })
  let inputFailed=false
  child.stdin.on('error',()=>{inputFailed=true})
  child.stdin.end(input)
  let closed=false
  return {
    pid:child.pid,
    exited,
    async wait({timeoutMs,stopGroup}={}){
      let timer
      const result=timeoutMs===undefined?await exited:await Promise.race([exited,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),timeoutMs)})])
      clearTimeout(timer)
      if(result===null) {
        let stopError
        if(stopGroup&&child.pid)try{await stopGroup(child.pid)}catch(error){stopError=error}
        try{await this.close()}catch(error){stopError=stopError?new AggregateError([stopError,error],'Owned process termination failed'):error}
        const error=new Error('The owned proof process exceeded its deadline',{cause:stopError})
        Object.assign(error,{proofProcess:true,code:'PROOF_TIMEOUT',errorCode:'PROOF_TIMEOUT',restorationIncomplete:!!stopError})
        throw error
      }
      await output.close()
      if(result.code!==0||inputFailed&&input!==undefined) {
        const error=new Error('An owned proof process or private input delivery failed; inspect its private log')
        Object.assign(error,{proofProcess:true,exitCode:result.code,signal:result.signal,spawnFailed:result.spawnFailed===true,errorCode:result.errorCode,inputFailed})
        throw error
      }
      return result
    },
    async close(){
      if(closed)return
      closed=true
      try {
        if(child.exitCode===null&&child.signalCode===null&&child.pid) {
          if(process.platform==='darwin') {
            try{process.kill(-child.pid,'SIGTERM')}catch(error){if(error.code!=='ESRCH')throw error}
          } else child.kill()
          let timer
          const stopped=await Promise.race([exited.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),10_000)})])
          clearTimeout(timer)
          if(process.platform==='darwin') {
            try{process.kill(-child.pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw error}
          } else if(!stopped) child.kill('SIGKILL')
          if(!stopped) {
            let forceTimer
            const forced=await Promise.race([exited.then(()=>true),new Promise(resolve=>{forceTimer=setTimeout(()=>resolve(false),5_000)})])
            clearTimeout(forceTimer)
            if(!forced) {
              throw new Error('Owned proof process termination could not be confirmed')
            }
          }
        }
      } finally {
        if(child.exitCode===null&&child.signalCode===null)child.unref()
        await output.close()
      }
    },
  }
}

export async function hostedCommand(program,args,options) {
  requireHostedDesktop()
  const child=await privateProcess(program,args,options)
  try{return await child.wait({timeoutMs:options?.timeoutMs,stopGroup:options?.stopGroup})}finally{await child.close()}
}
