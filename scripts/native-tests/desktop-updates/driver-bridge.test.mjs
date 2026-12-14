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

test('Retained journals project scalar peer facts without copying labels, values, errors or malformed fields',async t=>{
  const key=token(),events=[],privateText=randomBytes(32).toString('base64url')
  const bridge=await createDriverBridge(key,{record:event=>events.push(event)})
  t.after(()=>bridge.close())
  const packets=[
    {op:'query',facts:{exists:false,enabled:false,checked:false,count:0,windowCount:7},expected:{exists:false,enabled:false,checked:false,count:0}},
    {op:'state',facts:{running:true,foreground:false,pid:process.pid,windowCount:0,webViewCount:0,textFieldCount:0,secureTextFieldCount:0,buttonCount:0},expected:{running:true,foreground:false,pid:process.pid,windowCount:0,webViewCount:0,textFieldCount:0,secureTextFieldCount:0,buttonCount:0}},
    {op:'query',facts:{exists:privateText,enabled:1,checked:{value:true},count:-1},expected:{}},
    {op:'state',facts:{running:privateText,foreground:1,pid:-1,windowCount:privateText,webViewCount:-1,textFieldCount:0.5,secureTextFieldCount:null,buttonCount:Number.MAX_SAFE_INTEGER+1},expected:{}},
    {op:'fill',facts:{exists:true,running:true,pid:process.pid,count:1},expected:{}},
  ]
  for(const {op,facts,expected} of packets) {
    const pending=bridge.issue({op})
    const command=await(await request(bridge,key,'/driver/next')).json()
    const packet={id:command.id,ok:true,...facts,label:privateText,value:privateText,error:privateText,extra:{text:privateText}}
    assert.equal((await request(bridge,key,'/driver/result',packet)).status,200)
    const result=await pending
    assert.equal(result.value,privateText)
    assert.deepEqual(events.at(-1),{event:'driver-result',id:command.id,ok:true,...expected})
  }
  assert.equal(JSON.stringify(events).includes(privateText),false)
})
