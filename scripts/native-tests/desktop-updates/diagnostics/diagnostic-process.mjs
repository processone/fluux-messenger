import {spawn} from 'node:child_process'

export function privateEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name])=>!/(TOKEN|PASSWORD|SECRET|PRIVATE_KEY|CREDENTIAL|AUTHORIZATION)/i.test(name)&&!['SSH_AUTH_SOCK','GIT_ASKPASS','SSH_ASKPASS'].includes(name)&&!name.startsWith('GIT_CONFIG_')))
}

// A timeout is a request to stop, not an exit report. Unconfirmed children must leave the
// probe's ownership/restoration checks failed, rather than permitting a later operation.
export const JOB_BUDGET=Object.freeze({activeMs:600_000,restoreMs:780_000,evidenceMs:810_000,jobMs:900_000,killMs:5000})

export function processRunner({jobStartedAt,now=Date.now,activeMs=JOB_BUDGET.activeMs,restoreMs=JOB_BUDGET.restoreMs,platform=process.platform,maxBytes=8*1024*1024}) {
  if(!Number.isSafeInteger(jobStartedAt)||jobStartedAt>now()||!Number.isSafeInteger(activeMs)||activeMs<=0||!Number.isSafeInteger(restoreMs)||restoreMs<=activeMs)throw new Error('Invalid diagnostic deadline')
  const children=new Set()
  let unconfirmed=false
  // Setup has already spent this clock. No phase or sweep can move either cutoff.
  const remaining=(restoration=false)=>Math.max(0,jobStartedAt+(restoration?restoreMs:activeMs)-now()-JOB_BUDGET.killMs)
  const run=(program,args,{cwd,env=process.env,timeoutMs,capture=false,onStart,restoration=false}={})=>new Promise(resolve=>{
    const budget=Math.min(timeoutMs,remaining(restoration))
    if(!Number.isFinite(budget)||budget<=0)return resolve({exitCode:null,signal:null,timedOut:true,launchFailed:true,stdout:'',stderr:''})
    const deadlineAt=performance.now()+budget
    let child,ended=false,stopping=false,timedOut=false,launchFailed=false,bytes=0,overflow=false
    const output={stdout:[],stderr:[]}
    let timer,killTimer
    const finish=(exitCode,signal)=>{
      if(ended)return
      ended=true
      if(child?.pid&&exitCode===null&&signal===null)unconfirmed=true
      clearTimeout(timer);clearTimeout(killTimer)
      children.delete(stop)
      child?.stdout?.destroy();child?.stderr?.destroy()
      resolve({exitCode,signal,timedOut,launchFailed,overflow,stdout:capture?Buffer.concat(output.stdout).toString('utf8'):'',stderr:capture?Buffer.concat(output.stderr).toString('utf8'):''})
    }
    const stop=()=>{
      if(ended||stopping)return
      stopping=true
      timedOut=true
      if(platform==='win32') {
        // The direct child remains parented to this process for the owned-window observer.
        const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true,env:privateEnvironment(process.env)})
        const cutoff=setTimeout(()=>{killer.kill();child.kill()},3000)
        killer.once('error',()=>{clearTimeout(cutoff);child.kill()})
        killer.once('close',()=>clearTimeout(cutoff))
      } else {
        try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}
      }
      killTimer=setTimeout(()=>finish(null,null),JOB_BUDGET.killMs)
    }
    try {
      child=spawn(program,args,{cwd,env:privateEnvironment(env),shell:false,detached:platform!=='win32',windowsHide:true,stdio:['ignore','pipe','pipe']})
      children.add(stop)
      child.once('error',()=>{if(!child.pid){launchFailed=true;finish(null,null)}})
      child.once('close',(code,signal)=>finish(code,signal))
      child.once('spawn',()=>{
        try{onStart?.({pid:child.pid,deadlineAt})}catch{stop()}
      })
      for(const name of ['stdout','stderr'])child[name]?.on('data',chunk=>{
        bytes+=chunk.length
        if(bytes>maxBytes){if(!overflow){overflow=true;stop()}return}
        if(capture)output[name].push(chunk)
      })
      timer=setTimeout(stop,budget)
    } catch {launchFailed=!child?.pid;finish(null,null)}
  })
  return {
    run,
    remainingMs:remaining,
    admit(duration,{restoration=false}={}){return Number.isFinite(duration)&&duration>=0&&remaining(restoration)>=duration},
    async stop(){for(const stop of [...children])stop();while(children.size)await new Promise(resolve=>setTimeout(resolve,10))},
    get pending(){return children.size},
    get unconfirmed(){return unconfirmed},
  }
}
