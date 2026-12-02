import { createServer } from 'node:http'

export async function createDriverBridge(token,{ record=()=>{},commandTimeout=60_000 }={}) {
  if (typeof token!=='string'||token.length<32) throw new Error('Native driver needs a private control token')
  let nextId=0,pending=null,poll=null,closed=false,connected=false
  let resolveConnection
  const connection=new Promise(resolve=>{resolveConnection=resolve})
  const reply=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value))}
  const deliver=()=>{
    if (!pending||pending.delivered||!poll) return
    const response=poll;poll=null
    pending.delivered=true
    record({event:'driver-command',id:pending.command.id,op:pending.command.op,...(pending.command.name?{name:pending.command.name}:{})})
    reply(response,200,pending.command)
  }
  const fail=reason=>{
    closed=true
    if (pending) {clearTimeout(pending.timer);pending.reject(reason);pending=null}
    if (poll) {reply(poll,410,{error:'Driver session closed'});poll=null}
  }
  const server=createServer(async(req,res)=>{
    try {
      if (req.headers.authorization!==`Bearer ${token}`) return reply(res,403,{error:'Forbidden'})
      if (closed) return reply(res,410,{error:'Driver session closed'})
      if (req.method==='GET'&&req.url==='/driver/next') {
        if (poll) return reply(res,409,{error:'Only one native driver may poll'})
        if (!connected) {connected=true;resolveConnection()}
        poll=res
        res.on('close',()=>{if(poll===res)poll=null})
        deliver()
        return
      }
      if (req.method==='POST'&&req.url==='/driver/result') {
        const chunks=[];let size=0
        for await(const chunk of req) {size+=chunk.length;if(size>65536)return reply(res,413,{error:'Result is too large'});chunks.push(chunk)}
        let result
        try {result=JSON.parse(Buffer.concat(chunks).toString('utf8'))} catch {return reply(res,400,{error:'Invalid result'})}
        if(!result||Array.isArray(result)||typeof result!=='object')return reply(res,400,{error:'Invalid result'})
        if (!pending||!pending.delivered||result.id!==pending.command.id||typeof result.ok!=='boolean') return reply(res,409,{error:'No matching native command'})
        const completed=pending;pending=null;clearTimeout(completed.timer)
        record({event:'driver-result',id:result.id,ok:result.ok})
        reply(res,200,{accepted:true})
        if(result.ok)completed.resolve(result)
        else completed.reject(new Error(`Native ${completed.command.op} failed${completed.command.name?` for ${completed.command.name}`:''}`))
        return
      }
      reply(res,404,{error:'Unknown driver route'})
    } catch {if(!res.headersSent)reply(res,500,{error:'Driver request failed'});else res.destroy()}
  })
  server.requestTimeout=35_000
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  return {
    endpoint:`http://127.0.0.1:${server.address().port}`,
    connected:()=>connection,
    issue(command) {
      if(closed)return Promise.reject(new Error('Native driver is closed; an unknown outcome is never replayed'))
      if(pending)return Promise.reject(new Error('A native command is already pending'))
      if(!command||typeof command.op!=='string'||'id'in command)return Promise.reject(new Error('Invalid native command'))
      return new Promise((resolve,reject)=>{
        const id=++nextId
        pending={command:{...command,id},delivered:false,resolve,reject,timer:setTimeout(()=>fail(new Error(`Native ${command.op} outcome is unknown; stop without replay`)),commandTimeout)}
        deliver()
      })
    },
    async close() {
      fail(new Error('Native driver closed'))
      server.closeAllConnections()
      await new Promise(resolve=>server.close(resolve))
    },
  }
}
