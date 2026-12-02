import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {observeNativeUpdater} from './renderer-probe.mjs'

function observer() {
  const callbacks=new Map(),sent=[]
  const internals={}
  Object.defineProperty(internals,'callbacks',{value:callbacks})
  Object.defineProperty(internals,'invoke',{value:()=>{throw new Error('Do not replace native invoke')}})
  const window={location:{href:'tauri://localhost/'},fetch:(url,options)=>{sent.push({url,options});return Promise.resolve()}}
  Object.defineProperty(window,'__TAURI_INTERNALS__',{value:internals})
  const calls=runInNewContext(`(${observeNativeUpdater.toString()})()`,{window,URL})
  const invoke=(command,payload={})=>new Promise((resolve,reject)=>{
    callbacks.set(10,resolve);callbacks.set(11,reject)
    void window.fetch(`ipc://localhost/${command}`,{headers:new Headers({'Tauri-Callback':'10','Tauri-Error':'11'}),body:JSON.stringify(payload)})
  })
  return {calls,invoke,callbacks,sent,fetch:window.fetch}
}

test('Late-Stable qualification observes original native callback settlement, including obsolete rejection, with immutable invoke',async()=>{
  const observed=observer()
  const check=observed.invoke('desktop_update_check')
  assert.equal(observed.sent.length,1)
  assert.equal(observed.calls.length,1)
  assert.equal(observed.calls[0].settled,false)
  assert.equal(observed.calls[0].callback,10)
  observed.callbacks.get(11)('Obsolete update check')
  await assert.rejects(check,error=>error==='Obsolete update check')
  assert.equal(observed.calls[0].settled,true)
  assert.equal(observed.calls[0].ok,false)
  assert.equal(observed.calls[0].obsolete,true)
})

test('Adverse-transfer qualification observes received native bytes and forwards each progress callback before signature rejection',async()=>{
  const observed=observer(),forwarded=[]
  observed.callbacks.set(12,event=>forwarded.push(event))
  const install=observed.invoke('desktop_update_install',{onEvent:'__CHANNEL__:12'})
  observed.callbacks.get(12)({index:0,message:{event:'Started',data:{contentLength:65553}}})
  observed.callbacks.get(12)({index:1,message:{event:'Progress',data:{chunkLength:65536}}})
  observed.callbacks.get(12)({index:2,message:{event:'Progress',data:{chunkLength:17}}})
  assert.equal(observed.calls[0].settled,false)
  assert.equal(observed.calls[0].bytes,65553)
  assert.equal(forwarded.length,3)
  assert.equal(forwarded[2].message.data.chunkLength,17)
  assert.equal(observed.sent[0].options.body,'{"onEvent":"__CHANNEL__:12"}')
  observed.callbacks.get(11)('Signature verification failed')
  await assert.rejects(install,error=>error==='Signature verification failed')
  assert.equal(observed.calls[0].signatureRejected,true)
  assert.equal(observed.calls[0].ok,false)
})

test('Native observation forwards unrelated renderer fetches unchanged without retaining their payloads',async()=>{
  const observed=observer(),options={body:'private account data',method:'POST'}
  await observed.fetch('/avatar',options)
  assert.equal(observed.sent.length,1)
  assert.equal(observed.sent[0].url,'/avatar')
  assert.equal(observed.sent[0].options,options)
  assert.equal(observed.calls.length,0)
})
