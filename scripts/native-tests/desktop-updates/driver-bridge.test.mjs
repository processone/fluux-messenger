import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {createDriverBridge} from './driver-bridge.mjs'

const token=()=>randomBytes(32).toString('hex')
const request=(bridge,key,route,body)=>fetch(bridge.endpoint+route,{headers:{authorization:`Bearer ${key}`,...(body?{'content-type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})})

test('Hosted native proof keeps fixture passwords out of its retained command journal',async t=>{
  const key=token(),events=[],password=randomUUID()
  const bridge=await createDriverBridge(key,{record:event=>events.push(event)})
  t.after(()=>bridge.close())
  const completed=bridge.issue({op:'fill',role:'password',name:'Password',text:password})
  const command=await(await request(bridge,key,'/driver/next')).json()
  assert.equal(command.text,password)
  const response=await request(bridge,key,'/driver/result',{id:command.id,ok:true})
  assert.equal(response.status,200)
  await completed
  assert.equal(events.length,2)
  assert.equal(JSON.stringify(events).includes(password),false)
})

test('Hosted native proof requires authorization and a matching outstanding command before advancing',async t=>{
  const key=token(),bridge=await createDriverBridge(key)
  t.after(()=>bridge.close())
  assert.equal((await request(bridge,token(),'/driver/next')).status,403)
  const completed=bridge.issue({op:'query',role:'select',name:'Update channel'})
  const command=await(await request(bridge,key,'/driver/next')).json()
  assert.equal(command.id,1)
  assert.equal((await request(bridge,key,'/driver/result',{id:2,ok:true})).status,409)
  await assert.rejects(bridge.issue({op:'click',role:'button',name:'Install update'}),/already pending/)
  assert.equal((await request(bridge,key,'/driver/result',{id:1,ok:true})).status,200)
  await completed
  assert.equal((await request(bridge,key,'/driver/result',{id:1,ok:true})).status,409)
})

for(const phase of ['driver-command','driver-result']) {
  test(`Native journal failure during ${phase} settles the command and poll without replay`,{timeout:5000},async t=>{
    const key=token(),bridge=await createDriverBridge(key,{record:event=>{if(event.event===phase)throw new Error('Retained command journal unavailable')}})
    t.after(()=>bridge.close())
    const poll=request(bridge,key,'/driver/next')
    await bridge.connected()
    const completed=bridge.issue({op:'query',role:'select',name:'Update channel'})
    const rejected=assert.rejects(completed,/Native journal failed/)
    if(phase==='driver-command') {
      await Promise.all([rejected,poll.then(response=>assert.equal(response.status,410))])
    } else {
      const command=await(await poll).json()
      await Promise.all([rejected,request(bridge,key,'/driver/result',{id:command.id,ok:true}).then(response=>assert.equal(response.status,503))])
    }
    await assert.rejects(bridge.issue({op:'query',role:'select',name:'Update channel'}),/closed/)
  })
}

test('Native idle responses keep the driver polling without delivering or replaying a command',{timeout:5000},async t=>{
  const key=token(),events=[]
  const bridge=await createDriverBridge(key,{idleTimeout:10,record:event=>events.push(event)})
  t.after(()=>bridge.close())
  assert.deepEqual(await(await request(bridge,key,'/driver/next')).json(),{op:'idle'})
  const completed=bridge.issue({op:'query',role:'select',name:'Update channel'})
  const command=await(await request(bridge,key,'/driver/next')).json()
  assert.equal(command.op,'query')
  assert.equal((await request(bridge,key,'/driver/result',{id:command.id,ok:true})).status,200)
  await completed
  assert.equal(events.filter(event=>event.event==='driver-command').length,1)
})
