import { client, xml } from '@xmpp/client'
import { once } from 'node:events'

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const {service,jid,password,mode='receipt'} = JSON.parse(Buffer.concat(chunks).toString())
const [username,domain] = jid.split('@')
const connection = client({service,domain,username,password,resource:'native-proof-probe'})
connection.reconnect.stop()
connection.timeout = 5000
let online = false
try {
  await connection.start()
  online = true
  let seed
  if(mode==='seed') {
    const initial=once(connection,'stanza',{signal:AbortSignal.timeout(5000)})
    await connection.send(xml('presence'))
    const [message]=await initial
    seed=message.getChildText('body')
  }
  const received = once(connection,'stanza',{signal:AbortSignal.timeout(5000)})
  if(mode!=='receipt')await connection.send(xml('presence'))
  await connection.send(xml('message',{to:`echo@${domain}`,type:'chat',id:'native-proof-receipt'},xml('body',{},'Disposable account continuity probe')))
  const [message] = await received
  process.stdout.write(JSON.stringify({jid:connection.jid.toString(),...(seed?{seed}:{}),receipt:message.getChildText('body')}))
} finally {
  if (online) await connection.stop()
  else connection.socket?.end()
}
