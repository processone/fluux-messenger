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
    async wait(){
      const result=await exited;await output.close()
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
      if(child.exitCode===null&&child.signalCode===null&&child.pid) {
        if(process.platform==='darwin') {
          try{process.kill(-child.pid,'SIGTERM')}catch(error){if(error.code!=='ESRCH')throw error}
        } else child.kill()
        let timer
        const stopped=await Promise.race([exited.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),10_000)})])
        clearTimeout(timer)
        if(!stopped) {
          if(process.platform==='darwin') {try{process.kill(-child.pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw error}}
          else child.kill('SIGKILL')
          await exited
        }
      }
      await output.close()
    },
  }
}

export async function hostedCommand(program,args,options) {
  requireHostedDesktop()
  const child=await privateProcess(program,args,options)
  try{return await child.wait()}finally{await child.close()}
}
