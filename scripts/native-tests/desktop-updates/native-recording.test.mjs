import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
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
  },{milliseconds:1000})
  assert.ok(events.indexOf('advance-started')<events.indexOf('capture-3'))
  assert.ok(events.indexOf('capture-3')<events.indexOf('advance-completed'))
  assert.ok(result.frames.length>=3)
  assert.equal(result.frames[0].at,0)
  assert.ok(result.frames.at(-1).at>result.frames[1].at)
  t.diagnostic(JSON.stringify({boundary:'capture scheduling with real file reads',samples:result.frames.length,transferCompletedAfterThirdCapture:true}))
})
