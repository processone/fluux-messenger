import { createServer as createHttpsServer } from 'node:https'
import { createServer } from 'node:http'
import { stat,open } from 'node:fs/promises'
import { timingSafeEqual } from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import xml from '@xmpp/xml'

const progressPhaseIntervalMs=200

const sasl = 'urn:ietf:params:xml:ns:xmpp-sasl'
const framing = 'urn:ietf:params:xml:ns:xmpp-framing'
const bind = 'urn:ietf:params:xml:ns:xmpp-bind'
const stanzaErrors = 'urn:ietf:params:xml:ns:xmpp-stanzas'
function rejectableSignature(signature) {
  const lines = Buffer.from(signature,'base64').toString('utf8').trimEnd().split('\n')
  const signed = Buffer.from(lines[1] ?? '', 'base64')
  if (signed.length !== 74) throw new Error('Expected native-compatible minisign signature')
  // Preserve the wire format so rejection reaches cryptographic verification.
  signed[10] ^= 1
  lines[1] = signed.toString('base64')
  return Buffer.from(`${lines.join('\n')}\n`).toString('base64')
}

const stablePath = '/processone/fluux-messenger/releases/latest/download/latest.json'
const betaPath = '/processone/fluux-messenger/desktop-update-metadata/beta.json'

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port) })
})
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
const json = (response, status, value) => {
  response.writeHead(status, {'content-type':'application/json', 'cache-control':'no-store'})
  response.end(JSON.stringify(value))
}

export async function createLocalServices({certificate, key, account, candidates, token, record = () => {}, httpsPort = 0, controlPort = 0,onShutdown}) {
  const versions = new Map(candidates.map(candidate => [candidate.version, candidate]))
  const files = new Map(candidates.map(candidate => [candidate.urlPath, candidate]))
  if (versions.size !== candidates.length || files.size !== candidates.length) throw new Error('Duplicate fixture candidate')
  const state = {stable:null, beta:null, badSignature:false, interruptDownload:false, malformed:false, offline:false, paused:[]}
  let nextPackage=0,nextFeed=0
  const pending = new Set()
  const holdResponse=(response,channel,request)=>new Promise(resolve=>{
    if(response.destroyed){resolve();return}
    const closed=()=>{pending.delete(waiter);resolve()}
    const waiter={channel,request,resolve:()=>{response.off('close',closed);resolve()}}
    pending.add(waiter)
    response.once('close',closed)
  })
  const sockets = new Set()
  const credentials = Buffer.from(`\0${account.jid.split('@')[0]}\0${account.password}`)
  const domain = account.jid.split('@')[1]
  const receipt = text => `Updater proof receipt: ${text}`
  let authenticated = 0
  let epoch=0,seedDeliveries=0
  const resetAccountFixture=()=>{
    if([...webSockets.clients].some(socket=>socket.readyState===1))throw new Error('Stop the fixture app before resetting its account')
    epoch+=1;seedDeliveries=0
    return {epoch,seedDeliveries}
  }

  const webSockets = new WebSocketServer({noServer:true})
  webSockets.on('connection', socket => {
    let signedIn = false
    let bound = false
    let jid
    const parser = new xml.Parser()
    // WebSocket framing carries complete elements, not the TCP stream's opening root.
    parser.write('<stream xmlns="jabber:client">')
    parser.on('error', () => socket.close(1002, 'Invalid XMPP XML'))
    const send = element => socket.send(element.toString())
    parser.on('element', element => {
      if (element.is('open', framing)) {
        send(xml('open', {xmlns:framing, from:domain, version:'1.0', id:`proof-${authenticated}`}))
        send(xml('stream:features', {'xmlns:stream':'http://etherx.jabber.org/streams'}, signedIn
          ? xml('bind', {xmlns:bind})
          : xml('mechanisms', {xmlns:sasl}, xml('mechanism', {}, 'PLAIN'))))
      } else if (element.is('auth', sasl)) {
        const supplied = Buffer.from(element.getText(), 'base64')
        signedIn = element.attrs.mechanism === 'PLAIN' && supplied.length === credentials.length && timingSafeEqual(supplied, credentials)
        if (signedIn) {
          authenticated += 1
          record({event:'xmpp-authenticated', jid:account.jid, authentication:authenticated})
          send(xml('success', {xmlns:sasl}))
        } else send(xml('failure', {xmlns:sasl}, xml('not-authorized')))
      } else if (element.is('close', framing)) { send(xml('close',{xmlns:framing})); socket.close() }
      else if (element.is('iq') && signedIn) {
        const attrs = {xmlns:'jabber:client', type:'result', id:element.attrs.id, from:domain}
        const binding = element.getChild('bind', bind)
        if (binding) {
          jid = `${account.jid}/${binding.getChildText('resource') || 'native-proof'}`
          bound = true
          send(xml('iq', attrs, xml('bind', {xmlns:bind}, xml('jid', {}, jid))))
        } else if (!bound) send(xml('iq', {...attrs,type:'error'}, xml('error',{type:'auth'},xml('not-authorized',{xmlns:stanzaErrors}))))
        else if (element.getChild('query', 'jabber:iq:roster')) send(xml('iq', attrs, xml('query', {xmlns:'jabber:iq:roster'}, xml('item',{jid:`echo@${domain}`,name:'Updater proof echo',subscription:'both'}))))
        else if (element.getChild('query', 'http://jabber.org/protocol/disco#info')) send(xml('iq', attrs, xml('query',{xmlns:'http://jabber.org/protocol/disco#info'},xml('identity',{category:'server',type:'im',name:'Disposable native proof server'}),xml('feature',{'var':'urn:xmpp:ping'}))))
        else if (element.getChild('ping','urn:xmpp:ping') || element.getChild('session','urn:ietf:params:xml:ns:xmpp-session')) send(xml('iq', attrs))
        else send(xml('iq',{...attrs,type:'error'},xml('error',{type:'cancel'},xml('feature-not-implemented',{xmlns:stanzaErrors}))))
      } else if(element.is('presence')&&bound&&!element.attrs.type&&account.seedText&&seedDeliveries===0) {
        // Reconnecting must not imitate preserved history by delivering the original message again.
        send(xml('message',{xmlns:'jabber:client',type:'chat',from:`echo@${domain}`,to:jid,id:`proof-seed-${epoch}`},xml('body',{},account.seedText)))
        seedDeliveries+=1
        record({event:'xmpp-seed-delivered',epoch,id:`proof-seed-${epoch}`,text:account.seedText})
      } else if (element.is('message') && bound && element.attrs.to === `echo@${domain}`) {
        const body = element.getChildText('body')
        if (body) {
          send(xml('message',{xmlns:'jabber:client',type:'chat',from:`echo@${domain}`,to:jid,id:element.attrs.id},xml('body',{},receipt(body))))
          record({event:'xmpp-receipt', jid:account.jid, text:receipt(body)})
        }
      } else if (!signedIn) socket.close(1008, 'Authentication required')
    })
    socket.on('message', data => parser.write(data.toString()))
    socket.on('error', error => record({event:'xmpp-socket-error', message:error.message}))
    socket.on('close',()=>record({event:'xmpp-disconnected',jid:account.jid}))
  })

  const https = createHttpsServer({cert:certificate,key}, async (request, response) => {
    try {
      const path = new URL(request.url, 'https://localhost').pathname
      const channel = path === stablePath ? 'stable' : path === betaPath ? 'beta' : null
      if (channel) {
        const selected = state[channel] === null ? null : versions.get(state[channel])
        const malformed = state.malformed
        const offline = state.offline
        const badSignature = state.badSignature
        const feedRequest=++nextFeed
        record({event:'feed-request',request:feedRequest, channel, version:selected?.version ?? null})
        response.once('finish',()=>record({event:'feed-response',request:feedRequest,channel,version:selected?.version??null,status:response.statusCode}))
        // Freeze the response before holding it, so switching can release a genuinely stale result.
        if (state.paused.includes(channel)) await holdResponse(response,channel,feedRequest)
        if (response.destroyed) return
        if (offline) { response.destroy(); return }
        if (malformed) { response.writeHead(200, {'content-type':'application/json'}); response.end('{'); return }
        if (!selected) { response.writeHead(204, {'cache-control':'no-store'}); response.end(); return }
        const signature = badSignature ? rejectableSignature(selected.signature) : selected.signature
        json(response,200,{version:selected.version,notes:`Disposable candidate ${selected.version}`,platforms:{[selected.target]:{signature,url:`https://github.com${selected.urlPath}`}}})
      } else if (files.has(path)) {
        const candidate = files.get(path)
        const {size} = await stat(candidate.file)
        response.writeHead(200,{'content-length':size,'content-type':'application/octet-stream','cache-control':'no-store','connection':'close'})
        const paced=state.paused.includes('download')
        if(paced)response.flushHeaders()
        const interrupted=state.interruptDownload
        const packageRequest=++nextPackage
        record({event:'package-request',request:packageRequest,version:candidate.version,interrupted})
        let transferred=0
        response.once('close',()=>record({event:'package-transfer',request:packageRequest,version:candidate.version,bytes:transferred,total:size,outcome:response.writableFinished&&transferred===size?'complete':'interrupted'}))
        const file=await open(candidate.file,'r')
        const sendUntil=async limit=>{
          // Held phases outlast the renderer throttle; individual chunks may still be coalesced.
          if(paced)await delay(progressPhaseIntervalMs)
          while(transferred<limit&&!response.destroyed) {
            const chunk=Buffer.alloc(Math.min(65536,limit-transferred))
            const read=await file.read(chunk,0,chunk.length,transferred)
            if(read.bytesRead===0)throw new Error('Candidate changed during its download')
            await new Promise((resolve,reject)=>response.write(chunk.subarray(0,read.bytesRead),error=>error?reject(error):resolve()))
            transferred+=read.bytesRead
          }
        }
        const hold=async channel=>{
          record({event:'package-held',request:packageRequest,phase:channel,version:candidate.version,bytes:transferred,total:size})
          await holdResponse(response,channel,packageRequest)
        }
        try {
          if(state.paused.includes('download')) {
            await sendUntil(Math.floor(size/4))
            await hold('download')
          }
          if(response.destroyed)return
          const end=interrupted?Math.floor(size/2):size
          if(state.paused.includes('download-finish')) {
            // Withhold actual bytes, not just HTTP completion: a known-length body may install before EOF.
            await sendUntil(Math.min(end,Math.floor(size*3/4)))
            await hold('download-finish')
          }
          if(response.destroyed)return
          await sendUntil(end)
          response.end()
        } finally {await file.close()}
      } else { response.writeHead(404); response.end() }
    } catch (error) { record({event:'fixture-error',message:error.message}); response.destroy() }
  })
  https.on('connection', socket => { sockets.add(socket); socket.on('close',()=>sockets.delete(socket)) })
  https.on('upgrade',(request,socket,head) => {
    if (request.url !== '/xmpp') { socket.destroy(); return }
    webSockets.handleUpgrade(request,socket,head,connection => webSockets.emit('connection',connection,request))
  })
  const control = createServer(async (request,response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { json(response,403,{error:'Unauthorized control'}); return }
    if (request.method === 'GET' && request.url === '/state') { json(response,200,{...state,authenticated,epoch,seedDeliveries,connections:[...webSockets.clients].filter(socket=>socket.readyState===1).length,pending:pending.size,pendingRequests:[...pending].map(({channel,request})=>({channel,request}))}); return }
    if(request.method==='POST'&&request.url==='/reset-account') {
      try {json(response,200,resetAccountFixture())}catch(error){json(response,409,{error:error.message})}
      return
    }
    if(request.method==='POST'&&request.url==='/shutdown'&&onShutdown) {
      response.once('finish',()=>onShutdown())
      json(response,200,{closing:true})
      return
    }
    if (request.method !== 'POST' || request.url !== '/state') { json(response,404,{error:'Unknown control'}); return }
    try {
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 4096) throw new Error('Control payload too large')
        chunks.push(chunk)
      }
      const next = JSON.parse(Buffer.concat(chunks).toString())
      for (const [name,value] of Object.entries(next)) {
        if (!Object.hasOwn(state,name)) throw new Error('Unknown fixture state')
        if (['stable','beta'].includes(name) && value !== null && !versions.has(value)) throw new Error('Unknown fixture version')
        if (['badSignature','interruptDownload','malformed','offline'].includes(name) && typeof value !== 'boolean') throw new Error('Expected boolean fixture control')
        if (name === 'paused' && (!Array.isArray(value) || value.some(channel => !['stable','beta','download','download-finish'].includes(channel)))) throw new Error('Invalid held channel')
      }
      Object.assign(state,next)
      for (const waiter of pending) if (!state.paused.includes(waiter.channel)) { pending.delete(waiter); waiter.resolve() }
      json(response,200,{...state,authenticated,pending:pending.size})
    } catch (error) { json(response,400,{error:error.message}) }
  })
  try {
    const port = await listen(https,httpsPort)
    const controlBoundPort = await listen(control,controlPort)
    return {port,controlPort:controlBoundPort,resetAccountFixture,async close() {
      for (const waiter of pending) waiter.resolve()
      pending.clear()
      for (const socket of webSockets.clients) socket.terminate()
      for (const socket of sockets) socket.destroy()
      control.closeAllConnections()
      await Promise.all([close(https),close(control)])
    }}
  } catch (error) {
    for (const socket of sockets) socket.destroy()
    if (https.listening) await close(https)
    if (control.listening) await close(control)
    throw error
  }
}
