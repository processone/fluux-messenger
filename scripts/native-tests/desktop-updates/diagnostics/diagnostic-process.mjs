import {spawn} from 'node:child_process'

export function privateEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name])=>!/(TOKEN|PASSWORD|SECRET|PRIVATE_KEY|CREDENTIAL|AUTHORIZATION)/i.test(name)&&!['SSH_AUTH_SOCK','GIT_ASKPASS','SSH_ASKPASS'].includes(name)&&!name.startsWith('GIT_CONFIG_')))
}

// A timeout is a request to stop, not an exit report. Unconfirmed children must leave the
// probe's ownership/restoration checks failed, rather than permitting a later operation.
export function processRunner({activeMs,cleanupMs,platform=process.platform,maxBytes=8*1024*1024}) {
  if(!Number.isSafeInteger(activeMs)||activeMs<=0||!Number.isSafeInteger(cleanupMs)||cleanupMs<=0)throw new Error('Invalid diagnostic deadline')
  const start=performance.now(),children=new Set()
  let closing=false,unconfirmed=false
  const remaining=()=>Math.max(0,activeMs+(closing?cleanupMs:0)-(performance.now()-start))
  const run=(program,args,{cwd,env=process.env,timeoutMs,capture=false,onStart}={})=>new Promise(resolve=>{
    const budget=Math.min(timeoutMs,remaining())
    if(!Number.isFinite(budget)||budget<=0)return resolve({exitCode:null,signal:null,timedOut:true,launchFailed:true,stdout:'',stderr:''})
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
      killTimer=setTimeout(()=>finish(null,null),5000)
    }
    try {
      child=spawn(program,args,{cwd,env:privateEnvironment(env),shell:false,detached:platform!=='win32',windowsHide:true,stdio:['ignore','pipe','pipe']})
      children.add(stop)
      for(const name of ['stdout','stderr'])child[name].on('data',chunk=>{
        bytes+=chunk.length
        if(bytes>maxBytes){if(!overflow){overflow=true;stop()}return}
        if(capture)output[name].push(chunk)
      })
      child.once('error',()=>{launchFailed=true;if(!child.pid)finish(null,null)})
      child.once('close',(code,signal)=>finish(code,signal))
      child.once('spawn',()=>{
        try{onStart?.({pid:child.pid})}catch{stop()}
      })
      timer=setTimeout(stop,budget)
    } catch {launchFailed=true;finish(null,null)}
  })
  return {
    run,
    beginCleanup(){closing=true},
    async stop(){closing=true;for(const stop of [...children])stop();while(children.size)await new Promise(resolve=>setTimeout(resolve,10))},
    get pending(){return children.size},
    get unconfirmed(){return unconfirmed},
  }
}
