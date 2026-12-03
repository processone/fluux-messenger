import assert from 'node:assert/strict'
import {readinessFailure} from './native-result.mjs'
import {setTimeout as delay} from 'node:timers/promises'

export function nativeUI(bridge,{record=()=>{},timeout=30_000}={}) {
  const command=value=>bridge.issue(value)
  const query=(role,name)=>command({op:'query',role,name})
  const until=async(read,predicate,description,reasonCode)=>{
    const deadline=performance.now()+timeout
    for(;;) {
      const observed=await read()
      if(predicate(observed))return observed
      if(performance.now()>=deadline) {
        const error=reasonCode?readinessFailure(reasonCode):new Error(`Native readiness deadline: ${description}`)
        if(reasonCode==='account-readiness')try {await command({op:'state',diagnostics:true})}catch(cause){error.cause=cause}
        throw error
      }
      // Only observations repeat; a UI action with an uncertain outcome is never issued again.
      await delay(100)
    }
  }
  const control=async(role,name)=>until(()=>query(role,name),value=>value.exists&&value.enabled,`${role} ${name}`)
  return {
    query,
    until,
    state:()=>command({op:'state'}),
    async launch() {
      const before=await command({op:'state'})
      assert.equal(before.running,false,'The exact fixture app must be stopped before a deliberate launch')
      await command({op:'launch'})
      const after=await until(()=>command({op:'state'}),value=>value.running,'fixture launch')
      record({event:'native-launch',pid:after.pid})
      return after
    },
    async click(role,name) {
      await control(role,name)
      await command({op:'click',role,name})
    },
    async fill(role,name,text) {
      await control(role,name)
      await command({op:'fill',role,name,text})
    },
    async select(name,text) {
      await control('select',name)
      await command({op:'select',role:'select',name,text})
    },
    text:name=>until(()=>query('text',name),value=>value.exists,`text ${name}`),
    async restartObserved(previousPid) {
      const after=await until(()=>command({op:'state'}),value=>value.running&&value.pid!==previousPid&&(!Object.hasOwn(value,'window')||value.window!==0),'native updater relaunch with a replacement window')
      assert.notEqual(after.pid,previousPid)
      await command({op:'activate'})
      record({event:'native-updater-relaunch',previousPid,pid:after.pid})
      return after
    },
    async quit() {
      const before=await command({op:'state'})
      if(!before.running)return
      await command({op:'activate'})
      await command({op:'press',key:'quit'})
      await until(()=>command({op:'state'}),value=>!value.running,'graceful fixture quit')
      record({event:'native-quit',pid:before.pid})
    },
    async screenshot(filename) {
      await command({op:'screenshot',filename})
      record({event:'native-screenshot',filename})
    },
  }
}
