import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {appendFileSync} from 'node:fs'
import {readFile,writeFile,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {until} from '../../linux-gui/webdriver.mjs'
import {wsControl} from './websocket-control.mjs'

const config=JSON.parse(await readFile(process.argv[2],'utf8'))
const evidence=process.argv[3]
await mkdir(evidence,{recursive:true})
const events=[]
let finish,failure
const done=new Promise(resolve=>{finish=resolve})
const fail=error=>{failure=error;finish()}
const fixture=spawn(config.fixture,[config.cert,config.key,config.version,config.group,config.mode,'0',config.domain],{stdio:['ignore','pipe','pipe']})
let buffer='',websocket,server
fixture.on('error',fail)
fixture.stdout.on('data',data=>{
 try {
  appendFileSync(join(evidence,'server.jsonl'),data);buffer+=data
  while(buffer.includes('\n')){const end=buffer.indexOf('\n');const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(line)events.push(JSON.parse(line))}
 }catch(error){fail(error)}
})
fixture.stderr.on('data',data=>appendFileSync(join(evidence,'server-errors.log'),data))
process.once('SIGTERM',finish);process.once('SIGINT',finish)
try {
 const port=await until(()=>{if(failure)throw failure;assert.equal(fixture.exitCode,null);const event=events.find(event=>event.event==='listening');assert.ok(event);return event.port},'XMPP fixture did not listen')
 websocket=await wsControl(evidence,config.domain)
 server=createServer(async(request,response)=>{
  try {
   const start=events.length
   if(request.method==='POST') {
    const signals={'/drop-classical':'SIGUSR1','/restore-hybrid':'SIGUSR2','/hold':'SIGURG'}
    const signal=signals[request.url];assert.ok(signal,'Unknown control action');assert.ok(fixture.kill(signal))
    if(signal==='SIGUSR2')await until(()=>assert.ok(events.slice(start).some(event=>event.event==='hybrid-restored')),'Hybrid restore was not acknowledged')
    if(signal==='SIGURG')await until(()=>assert.ok(events.slice(start).some(event=>event.event==='hold-on'||event.event==='hold-off')),'Handshake hold was not acknowledged')
   }else assert.equal(request.url,'/snapshot')
   response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({events,websocket:websocket.events}))
  }catch(error){response.writeHead(500,{'content-type':'application/json'});response.end(JSON.stringify({error:error.message}))}
 })
 server.listen(0,'127.0.0.1');await once(server,'listening')
 await writeFile(join(evidence,'fixture-ready.json'),JSON.stringify({port,controlUrl:`http://127.0.0.1:${server.address().port}`,wsUrl:websocket.url,domain:config.domain,mode:config.mode},null,2))
 await done
 if(failure)throw failure
}finally {
 const errors=[]
 const clean=async action=>{try{await action()}catch(error){errors.push(error.message)}}
 let websocketClosed=!websocket
 await clean(async()=>{if(server?.listening)await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))})
 await clean(async()=>{await websocket?.close();websocketClosed=true})
 await clean(async()=>{if(fixture.exitCode===null&&fixture.signalCode===null){fixture.kill('SIGTERM');await once(fixture,'exit',{signal:AbortSignal.timeout(10000)})}})
 await writeFile(join(evidence,'fixture-cleanup.json'),JSON.stringify({fixtureExited:fixture.exitCode!==null||fixture.signalCode!==null,controlClosed:!server?.listening,websocketClosed,errors}))
 assert.equal(errors.length,0,'Fixture cleanup failed; inspect retained evidence')
}
