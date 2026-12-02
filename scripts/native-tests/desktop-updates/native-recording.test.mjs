import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {captureDownloadFrames} from './native-recording.mjs'

test('Native progress qualification captures during the transfer control, rather than awaiting its completion first', {timeout:3000},async t=>{
  const image=resolve('apps/fluux/src-tauri/icons/icon.png'),events=[]
  let captured=0,thirdFrame
  const third=new Promise(resolve=>{thirdFrame=resolve})
  const result=await captureDownloadFrames(async()=>{
    await readFile(image)
    captured+=1
    events.push(`capture-${captured}`)
    if(captured===3)thirdFrame()
    return image
  },async()=>{
    events.push('advance-started')
    await third
    events.push('advance-completed')
  },{milliseconds:1000,observe:async()=>true,verify:async()=>{
    assert.ok(events.indexOf('advance-completed')<events.lastIndexOf(`capture-${captured}`))
    events.push('verified-before-encoding')
  }})
  assert.equal(events.at(-1),'verified-before-encoding')
  assert.ok(events.indexOf('advance-started')<events.indexOf('capture-3'))
  assert.ok(events.indexOf('capture-3')<events.indexOf('advance-completed'))
  assert.ok(result.frames.length>=3)
  assert.equal(result.frames[0].at,0)
  assert.ok(result.frames.at(-1).at>result.frames[1].at)
  t.diagnostic(JSON.stringify({boundary:'capture scheduling with real file reads',samples:result.frames.length,transferCompletedAfterThirdCapture:true}))
})


test('Native capture does not return encodable frames when final validation cannot read its proof',async t=>{
  const root=await mkdtemp(join(tmpdir(),'fluux-recording-validation-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const image=resolve('apps/fluux/src-tauri/icons/icon.png')
  let returned=false
  await assert.rejects(async()=>{
    await captureDownloadFrames(async()=>{await readFile(image);return image},async()=>{}, {
      milliseconds:1000,observe:async()=>true,verify:()=>readFile(join(root,'required-proof.json')),
    })
    returned=true
  },error=>error.code==='ENOENT')
  assert.equal(returned,false)
})


test('Native capture refuses encodable frames without an observed rendered increase',async()=>{
  const image=resolve('apps/fluux/src-tauri/icons/icon.png')
  await assert.rejects(captureDownloadFrames(async()=>{await readFile(image);return image},async()=>{}, {
    milliseconds:1000,observe:async()=>false,verify:async()=>({}),
  }),/No later frame captured the verified download advancement/)
})
