import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { request } from 'node:https'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import {recordHeldDownload} from './native-recording.mjs'
import {nativeUI} from './native-ui.mjs'
import { createLocalServices } from './local-services.mjs'
import { createLocalCertificates } from './certificates.mjs'
import { verifyUpdaterSignature } from '../../update-channel-contract.mjs'
import { createDisposableSigner } from '../../fixtures/updater-signer.mjs'

async function fixture(t,{seedText}={}) {
  const directory = await mkdtemp(join(tmpdir(),'fluux-native-feed-'))
  let services
  let signer
  t.after(async () => { try { await services?.close() } finally { try { signer?.close() } finally { await rm(directory,{recursive:true,force:true}) } } })
  const {authority:certificatePath,certificate,key} = await createLocalCertificates(directory)
  const file = join(directory,'candidate.app.tar.gz')
  execFileSync('tar',['-czf',file,'-C',resolve('apps/fluux/src-tauri/icons'),'icon.png'],{stdio:'pipe'})
  const bytes = await readFile(file)
  signer = createDisposableSigner()
  const authority = await readFile(certificatePath)
  const account = {jid:'proof@proof.example',password:randomUUID(),seedText}
  const token = randomUUID()
  const events = []
  const signals = new EventEmitter()
  const signature = signer.sign(bytes,'0.19.1')
  const publicKey = signer.publicKey
  services = await createLocalServices({certificate,key,account,token,record:event=>{events.push(event);signals.emit(event.event,event)},candidates:[{version:'0.19.1',target:'darwin-aarch64',file,signature,urlPath:'/processone/fluux-messenger/releases/download/v0.19.1/Fluux-Messenger_0.19.1_macOS_arm64.app.tar.gz'}]})
  const control = async (value,authorization=token) => {
    const response = await fetch(`http://127.0.0.1:${services.controlPort}/state`,{method:value ? 'POST':'GET',headers:{authorization:`Bearer ${authorization}`},body:value ? JSON.stringify(value):undefined,signal:AbortSignal.timeout(5000)})
    return {status:response.status,body:await response.json()}
  }
  const get = (path,onChunk=()=>{},signal) => new Promise((resolve,reject) => {
    const call = request(`https://127.0.0.1:${services.port}${path}`,{ca:authority,timeout:5000,signal},response=>{
      const chunks=[]
      response.on('data',chunk=>{chunks.push(chunk);onChunk(chunk.length)})
      response.on('end',()=>resolve({status:response.statusCode,body:Buffer.concat(chunks)}))
      response.on('error',error=>{error.receivedBytes=Buffer.concat(chunks).length;reject(error)})
    })
    call.on('error',reject)
    call.on('timeout',()=>call.destroy(new Error('Fixture request deadline')))
    call.end()
  })
  return {services,certificatePath,account,events,signals,control,get,signature,publicKey,bytes}
}

async function probe({services,certificatePath,account}, password=account.password,mode='receipt') {
  const child = spawn(process.execPath,[resolve('scripts/native-tests/desktop-updates/xmpp-probe.mjs')],{env:{...process.env,NODE_EXTRA_CA_CERTS:certificatePath},stdio:['pipe','pipe','pipe'],signal:AbortSignal.timeout(10000)})
  const output=[]
  const errors=[]
  child.stdout.on('data',chunk=>output.push(chunk))
  child.stderr.on('data',chunk=>errors.push(chunk))
  const result = new Promise((resolve,reject)=>{
    child.once('error',reject)
    child.once('exit',code=>code===0 ? resolve(Buffer.concat(output).toString()) : reject(new Error(Buffer.concat(errors).toString())))
  })
  child.stdin.end(JSON.stringify({service:`wss://127.0.0.1:${services.port}/xmpp`,jid:account.jid,password,mode}))
  try { return JSON.parse(await result) } finally { if (child.exitCode === null) child.kill() }
}

test('Native qualification requires an authenticated disposable account, echo receipt and rejected bad password', {timeout:15000}, async t=>{
  const f = await fixture(t)
  assert.deepEqual(await probe(f),{jid:'proof@proof.example/native-proof-probe',receipt:'Updater proof receipt: Disposable account continuity probe'})
  await assert.rejects(probe(f,'incorrect fixture password'),/not-authorized/)
  assert.equal((await f.control()).body.authenticated,1)
  assert.deepEqual(f.events.filter(event=>event.event==='xmpp-authenticated').map(event=>event.jid),['proof@proof.example'])
  assert.equal(JSON.stringify(f.events).includes(f.account.password),false)
})

test('Native qualification local feeds serve the selected signed bytes and reject unauthorized or invalid control changes', {timeout:15000}, async t=>{
  const f = await fixture(t)
  const stable='/processone/fluux-messenger/releases/latest/download/latest.json'
  assert.equal((await f.get(stable)).status,204)
  assert.equal((await f.control({stable:'0.19.1'},'wrong control token')).status,403)
  assert.equal((await f.control({stable:'0.20.0'})).status,400)
  assert.equal((await f.control()).body.stable,null)
  assert.equal((await f.control({stable:'0.19.1'})).status,200)
  const metadata=JSON.parse((await f.get(stable)).body)
  assert.equal(metadata.version,'0.19.1')
  assert.equal(metadata.platforms['darwin-aarch64'].url,'https://github.com/processone/fluux-messenger/releases/download/v0.19.1/Fluux-Messenger_0.19.1_macOS_arm64.app.tar.gz')
  const good=metadata.platforms['darwin-aarch64'].signature
  assert.equal(good,f.signature)
  assert.doesNotThrow(()=>verifyUpdaterSignature(f.bytes,good,f.publicKey,'0.19.1'))
  const transferred=once(f.signals,'package-transfer',{signal:AbortSignal.timeout(5000)})
  const received=await f.get(new URL(metadata.platforms['darwin-aarch64'].url).pathname)
  assert.deepEqual(received,{status:200,body:f.bytes})
  const [delivery]=await transferred
  const requested=f.events.find(event=>event.event==='package-request')
  assert.deepEqual(delivery,{event:'package-transfer',request:requested.request,version:'0.19.1',bytes:f.bytes.length,total:f.bytes.length,outcome:'complete'})
  t.diagnostic(JSON.stringify({boundary:'loopback HTTPS fixture',...delivery,receivedClientBytes:received.body.length}))
  await f.control({badSignature:true})
  const rejected=JSON.parse((await f.get(stable)).body).platforms['darwin-aarch64'].signature
  assert.notEqual(rejected,good)
  assert.throws(()=>verifyUpdaterSignature(f.bytes,rejected,f.publicKey,'0.19.1'),/Invalid updater signature/)
})

test('Native qualification can release a frozen obsolete feed without replacing it with the newer selection', {timeout:15000}, async t=>{
  const f = await fixture(t)
  await f.control({beta:'0.19.1',paused:['beta']})
  const observed = once(f.signals,'feed-request',{signal:AbortSignal.timeout(5000)})
  const response=f.get('/processone/fluux-messenger/desktop-update-metadata/beta.json')
  const [held]=await observed
  assert.ok(Number.isSafeInteger(held.request))
  assert.deepEqual((await f.control()).body.pendingRequests,[{channel:'beta',request:held.request}])
  await f.control({beta:null,paused:[]})
  const stale=await response
  assert.equal(stale.status,200)
  assert.equal(JSON.parse(stale.body).version,'0.19.1')
  assert.deepEqual(f.events.find(event=>event.event==='feed-response'&&event.request===held.request),{event:'feed-response',request:held.request,channel:'beta',version:'0.19.1',status:200})
  assert.equal((await f.control()).body.beta,null)
})

test('Native continuity fixture seeds one original message across reconnects and resets only for a new profile', {timeout:15000},async t=>{
  const seedText='Fixture message retained'
  const f=await fixture(t,{seedText})
  const first=await probe(f,f.account.password,'seed')
  assert.equal(first.seed,seedText)
  assert.notEqual(first.receipt,seedText)
  const disconnected=once(f.signals,'xmpp-disconnected',{signal:AbortSignal.timeout(5000)})
  assert.notEqual((await probe(f,f.account.password,'reconnect')).receipt,seedText)
  await disconnected
  assert.equal((await f.control()).body.seedDeliveries,1)
  f.services.resetAccountFixture()
  assert.equal((await probe(f,f.account.password,'seed')).seed,seedText)
})

test('Native journey fixture holds signed package bytes at one quarter until authorized release', {timeout:15000},async t=>{
  const f=await fixture(t)
  await f.control({stable:'0.19.1',paused:['download']})
  const metadata=JSON.parse((await f.get('/processone/fluux-messenger/releases/latest/download/latest.json')).body)
  const path=new URL(metadata.platforms['darwin-aarch64'].url).pathname
  const authority=await readFile(f.certificatePath)
  let prefixReady,received=0
  const prefix=new Promise(resolve=>{prefixReady=resolve})
  const complete=new Promise((resolve,reject)=>{
    const call=request(`https://127.0.0.1:${f.services.port}${path}`,{ca:authority,timeout:5000},response=>{
      const chunks=[]
      response.on('data',chunk=>{chunks.push(chunk);received+=chunk.length;if(received>=Math.floor(f.bytes.length/4))prefixReady()})
      response.on('end',()=>resolve(Buffer.concat(chunks)))
      response.on('error',reject)
    })
    call.on('error',reject)
    call.on('timeout',()=>call.destroy(new Error('Held package request deadline')))
    call.end()
  })
  await Promise.race([prefix,complete.then(()=>{throw new Error('Package ended before installation locking could be observed')})])
  assert.equal(received,Math.floor(f.bytes.length/4))
  assert.equal((await f.control()).body.pending,1)
  await f.control({paused:[]})
  assert.deepEqual(await complete,f.bytes)
})

test('Native qualification distinguishes an offline transport from a successful empty feed', {timeout:15000},async t=>{
  const fixture_=await fixture(t)
  const path='/processone/fluux-messenger/desktop-update-metadata/beta.json'
  await fixture_.control({offline:true})
  await assert.rejects(fixture_.get(path),{code:'ECONNRESET'})
  await fixture_.control({offline:false})
  assert.equal((await fixture_.get(path)).status,204)
})

test('Native adverse-install proof correlates an interrupted transfer with its exact request and incomplete byte count', {timeout:15000},async t=>{
  const f=await fixture(t)
  await f.control({stable:'0.19.1',interruptDownload:true})
  const metadata=JSON.parse((await f.get('/processone/fluux-messenger/releases/latest/download/latest.json')).body)
  const transferred=once(f.signals,'package-transfer',{signal:AbortSignal.timeout(5000)})
  let receivedClientBytes
  await assert.rejects(f.get(new URL(metadata.platforms['darwin-aarch64'].url).pathname),error=>{receivedClientBytes=error.receivedBytes;return receivedClientBytes===Math.floor(f.bytes.length/2)})
  const [delivery]=await transferred
  const requested=f.events.find(event=>event.event==='package-request')
  assert.equal(requested.interrupted,true)
  assert.deepEqual(delivery,{event:'package-transfer',request:requested.request,version:'0.19.1',bytes:Math.floor(f.bytes.length/2),total:f.bytes.length,outcome:'interrupted'})
  t.diagnostic(JSON.stringify({boundary:'loopback HTTPS fixture',...delivery,receivedClientBytes}))
})

for(const interrupted of [false,true]) {
  test(`Native recording holds ${interrupted?'interrupted':'complete'} transfer bytes until scoped capture ends, before replacement`, {timeout:15000},async t=>{
    const f=await fixture(t)
    await f.control({stable:'0.19.1',interruptDownload:interrupted,paused:['download']})
    const metadata=JSON.parse((await f.get('/processone/fluux-messenger/releases/latest/download/latest.json')).body)
    let received=0,ended=false,recording=false
    const bytes=new EventEmitter()
    const waitReceived=async minimum=>{while(received<minimum)await once(bytes,'received',{signal:AbortSignal.timeout(5000)})}
    const result=f.get(new URL(metadata.platforms['darwin-aarch64'].url).pathname,count=>{received+=count;bytes.emit('received')}).then(value=>{ended=true;assert.equal(recording,false);return value},error=>{ended=true;assert.equal(recording,false);throw error})
    const observed=interrupted?assert.rejects(result,error=>error.receivedBytes===Math.floor(f.bytes.length/2)):result
    await waitReceived(Math.floor(f.bytes.length/4))
    const services={state:async()=>(await f.control()).body,set:async value=>(await f.control(value)).body,events:async()=>f.events}
    const textRequests=[]
    const ui={...nativeUI({}),text:async name=>{textRequests.push(name)}}
    await recordHeldDownload({ui,services,movie:async(name,advance,verify)=>{
      assert.equal(name,'owned-transfer')
      recording=true
      const held=once(f.signals,'package-held',{signal:AbortSignal.timeout(5000)})
      await advance()
      const [finish]=await held
      assert.equal(finish.phase,'download-finish')
      const expected=interrupted?Math.floor(f.bytes.length/2):Math.floor(f.bytes.length*3/4)
      await waitReceived(expected)
      assert.equal(received,expected)
      assert.equal(ended,false,'The installer must not receive a complete body during capture')
      assert.equal((await services.state()).pendingRequests[0].channel,'download-finish')
      t.diagnostic(JSON.stringify({boundary:'loopback HTTPS fixture',phase:'download-finish',interrupted,receivedClientBytes:received,total:f.bytes.length,completedDuringCapture:ended}))
      assert.deepEqual(textRequests,['25%',interrupted?'50%':'75%'])
      await verify()
      recording=false
    }},'owned-transfer')
    assert.deepEqual(textRequests,['25%',interrupted?'50%':'75%',interrupted?'50%':'75%'])
    await observed
    assert.equal(ended,true)
    if(!interrupted)assert.equal(received,f.bytes.length)
  })
}


test('Native recording rejects a replacement request after capture before publishing', {timeout:15000},async t=>{
  const f=await fixture(t)
  await f.control({stable:'0.19.1',paused:['download']})
  const metadata=JSON.parse((await f.get('/processone/fluux-messenger/releases/latest/download/latest.json')).body)
  const path=new URL(metadata.platforms['darwin-aarch64'].url).pathname
  const abort=new AbortController()
  const firstHeld=once(f.signals,'package-held',{signal:AbortSignal.timeout(5000)})
  const first=assert.rejects(f.get(path,undefined,abort.signal),error=>error.name==='AbortError')
  const [original]=await firstHeld
  const polling=nativeUI({})
  const services={state:async()=>(await f.control()).body,set:async value=>(await f.control(value)).body,events:async()=>f.events}
  let published=false,second
  const operation=recordHeldDownload({ui:{...polling,text:async()=>{}},services,movie:async(name,advance,verify)=>{
    await advance()
    abort.abort()
    await first
    await polling.until(()=>services.state(),state=>state.pendingRequests.length===0,'disconnected download removed')
    const nextHeld=once(f.signals,'package-held',{signal:AbortSignal.timeout(5000)})
    second=f.get(path).then(value=>({value}),error=>({error}))
    const [replacement]=await nextHeld
    assert.notEqual(replacement.request,original.request)
    await verify()
    published=true
  }},'replaced-request')
  try {
    await assert.rejects(operation,/lost its live download request/)
    assert.equal(published,false)
  } finally {
    await services.set({paused:[]})
    const completed=await second
    if(completed)assert.ifError(completed.error)
  }
})
