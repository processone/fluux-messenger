// Intent: the desktop minimum contract in docs/TLS_TRUST_POLICY.md requires refusal before sign-in data.
import assert from 'node:assert/strict'
import {appendFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'

export async function run(client,config,evidence,appPid,picture) {
  const {until}=await import(config.webdriver)
  const data=config.data
  assert.match(data.domain,/^[a-z0-9.-]+\.test$/)
  assert.ok(Number.isInteger(data.floor)&&data.floor>=0&&data.floor<=3)
  const control=new URL(data.controlUrl)
  assert.equal(control.protocol,'http:');assert.equal(control.hostname,'127.0.0.1')
  const websocket=new URL(data.wsUrl)
  assert.equal(websocket.protocol,'ws:');assert.equal(websocket.hostname,'127.0.0.1')
  const account=`alex@${data.domain}`
  const key=`fluux:tls-minimum:${encodeURIComponent(account)}`
  const controls=async(action='snapshot')=> {
    const response=await fetch(`${data.controlUrl}/${action}`,{method:action==='snapshot'?'GET':'POST',signal:AbortSignal.timeout(10000)})
    assert.equal(response.status,200)
    return response.json()
  }
  const snapshot=async()=>controls()
  const counts=events=>Object.fromEntries(['auth','resume','message'].map(kind=>[kind,events.filter(event=>event.event==='received-frame'&&event.kind===kind).length]))
  const record=async(step,value)=>appendFile(join(evidence,'minimum-journey.jsonl'),JSON.stringify({step,pid:await appPid(),...value})+'\n')
  const click=async selector=>client.command('POST',`/session/${client.id}/element/${await client.element(selector)}/click`,{})
  const fill=async(selector,text)=> {
    const id=await until(()=>client.element(selector),`${selector} did not appear`)
    await until(async()=>assert.equal(await client.execute('return document.querySelector(arguments[0]).disabled',[selector]),false),`${selector} stayed disabled`)
    await client.command('POST',`/session/${client.id}/element/${id}/clear`,{})
    await client.command('POST',`/session/${client.id}/element/${id}/value`,{text})
    assert.equal(await client.execute('return document.querySelector(arguments[0]).value',[selector]),text)
  }
  const textButton=async text=> {
    const value=await until(()=>client.command('POST',`/session/${client.id}/element`,{using:'xpath',value:`//button[normalize-space(.)='${text}']`}),`${text} did not appear`)
    await client.command('POST',`/session/${client.id}/element/${value['element-6066-11e4-a52e-4f735466cecf']}/click`,{})
  }
  const observe=async()=> {
    const value=await client.command('POST',`/session/${client.id}/execute/async`,{script:'const done=arguments[arguments.length-1];window.__minimumEvents=[];const api=window.__TAURI_INTERNALS__;const handler=api.transformCallback(event=>window.__minimumEvents.push(event.payload));api.invoke("plugin:event|listen",{event:"proxy-tls-status",target:{kind:"Any"},handler}).then(id=>done({id}),error=>done({error:String(error)}));',args:[]})
    assert.equal(value.error,undefined)
  }
  const stored=()=>client.execute('return localStorage.getItem(arguments[0])',[key])
  const row=()=>client.execute(`return [...document.querySelectorAll('button')].find(element=>element.querySelector('label')?.textContent.trim()==='Connection')?.innerText || ''`)
  const serverBelow="Server didn't meet your minimum level"
  const policyError=async title=> {
    await until(async()=>{
      assert.equal(await client.execute('return !!document.querySelector("#jid")&&!document.querySelector("#jid").disabled'),true)
      assert.ok((await client.execute('return document.querySelector("form [role=alert]")?.innerText || ""')).includes(title))
    },'Refusal did not expose a recoverable policy error',60000)
  }
  const verifyOffers=events=> {
    for(const prelude of events.filter(event=>event.event==='pre-tls-input'))assert.equal(prelude.controlOnly,true)
    const offers=events.filter(event=>event.event==='client-hello')
    assert.ok(offers.length)
    if(data.floor===0)return
    for(const offer of offers) {
      assert.equal(offer.earlyData,false);assert.equal(offer.preSharedKey,false)
      assert.ok(offer.versions.length&&offer.versions.every(id=>id===772||data.floor===1&&id===771))
      assert.ok(offer.groups.length&&offer.groups.every(id=>[4588,4587].includes(id)||data.floor<3&&[29,23,24].includes(id)))
      assert.ok(offer.ciphers.every(id=>[4865,4866,4867,255].includes(id)||data.floor===1&&[49195,49196,49199,49200,52392,52393].includes(id)))
    }
  }
  const profile=async()=> {
    await until(()=>client.element('[data-nav="settings"]'),'Authenticated navigation did not appear')
    await click('[data-nav="settings"]');await textButton('Profile')
    await until(()=>client.element('select'),'Account minimum did not appear')
    assert.equal(await client.execute('return document.querySelector("select").value'),String(data.floor))
  }
  const measured=async events=> {
    const report=(await client.execute('return window.__minimumEvents')).findLast(event=>event.phase==='connected')?.report
    const peer=events.findLast(event=>event.event==='negotiated')
    assert.ok(report&&peer)
    assert.equal(report.identity,'verified')
    assert.equal(report.status,data.level)
    assert.equal(report.version.id,peer.versionId)
    assert.equal(report.suite.id,peer.suiteId)
    assert.equal(report.group.name.toUpperCase(),peer.group.toUpperCase())
    assert.equal(report.group.id,data.groupId)
    return report
  }
  await client.execute('localStorage.setItem("i18nextLng","en")')
  await client.command('POST',`/session/${client.id}/refresh`,{})
  await until(()=>client.element('#jid'),'English fixture sign-in did not appear')
  await observe()
  const before=await snapshot()
  assert.equal(before.events.filter(event=>event.event==='accepted').length,0)
  assert.equal(before.websocket.filter(event=>event.event==='authenticated').length,1)
  await fill('#jid',account);await fill('#password','fixture-password')
  if(await client.execute('return document.querySelector("#remember").checked'))await click('#remember')
  if(await client.execute('return document.querySelector("#login-advanced-mode").getAttribute("aria-checked")')!=='true')await click('#login-advanced-mode')
  await fill('#server',data.kind==='websocket'?data.wsUrl:`${data.mode==='starttls'?'tcp':'tls'}://127.0.0.1:${data.port}`)
  if(data.kind!=='legacy') {
    await until(()=>client.element('select'),'Desktop minimum selector did not appear')
    await client.execute('const select=document.querySelector("select");select.value=String(arguments[0]);select.dispatchEvent(new Event("change",{bubbles:true}))',[data.floor])
    await until(async()=>assert.equal(await client.execute('return document.querySelector("select").value'),String(data.floor)),'Compiled selector did not retain the choice')
    assert.equal(await stored(),String(data.floor))
  }else assert.equal(await stored(),null)
  await picture('minimum-before-signin')
  await click('button[type="submit"]')
  if(!data.allowed) {
    if(data.kind==='certificate')await until(async()=>assert.ok((await client.execute('return document.querySelector("form [role=alert], form .text-fluux-error")?.innerText || ""')).length),'Certificate refusal did not appear',60000)
    else if(data.floor>0)await policyError(data.kind==='websocket'?'Minimum level needs a direct connection':serverBelow)
    else await until(async()=>{assert.equal(await client.execute('return !!document.querySelector("#jid")&&!document.querySelector("#jid").disabled'),true);assert.ok((await client.execute('return document.querySelector("form [role=alert], form .text-fluux-error")?.innerText || ""')).length)},'No minimum failure did not finish',60000)
    const final=await snapshot()
    assert.deepEqual(counts(final.events),{auth:0,resume:0,message:0})
    assert.equal(final.websocket.filter(event=>event.event==='authenticated').length,1)
    if(data.kind==='websocket')assert.equal(final.events.filter(event=>event.event==='accepted').length,0)
    else verifyOffers(final.events)
    assert.equal(await stored(),String(data.floor))
    await picture('minimum-refused')
    await record('refused',{data,final})
    await writeFile(join(evidence,'minimum-result.json'),JSON.stringify({result:'pass',data,final},null,2))
    return
  }
  let current=await until(async()=> {
    const value=await snapshot()
    if(data.kind==='websocket')assert.equal(value.websocket.filter(event=>event.event==='authenticated').length,2)
    else {assert.equal(value.events.filter(event=>event.event==='authenticated').length,1);assert.ok(value.events.some(event=>event.event==='sm-enabled'))}
    assert.equal(await client.execute('return !!document.querySelector("[data-nav=\\"settings\\"]")'),true)
    return value
  },'Compliant sign-in did not complete',60000)
  if(data.kind==='websocket') {
    assert.equal(current.events.filter(event=>event.event==='accepted').length,0)
    assert.ok(!(await client.execute('return window.__minimumEvents')).some(event=>event.phase==='connected'))
  }else {verifyOffers(current.events);await measured(current.events)}
  await profile()
  if(data.kind!=='websocket')await until(async()=>assert.ok((await row()).includes(`Level ${data.level.slice(-1)}`)),'Measured live level did not render')
  await picture('minimum-compliant')
  if(data.kind==='forced') {
    const sent=counts(current.events)
    const session=await until(async()=>{const value=await client.execute('return Object.fromEntries(Object.entries(sessionStorage).filter(([key])=>key==="xmpp-session"||key.startsWith("xmpp-session:")))');assert.ok(Object.keys(value).length);return value},'Accepted credentials did not reach session storage')
    await controls('drop-classical')
    await until(async()=>assert.ok((await snapshot()).events.filter(event=>event.event==='handshake-refused').length>=2),'Strict reconnects did not refuse classical TLS',90000)
    current=await snapshot();assert.deepEqual(counts(current.events),sent)
    assert.ok(!(await row()).includes('Level 3'),'Retired socket kept a stale Level 3')
    assert.equal(current.websocket.filter(event=>event.event==='authenticated').length,1)
    assert.deepEqual(await client.execute('return Object.fromEntries(Object.entries(sessionStorage).filter(([key])=>key==="xmpp-session"||key.startsWith("xmpp-session:")))'),session)
    const refused=current.events.filter(event=>event.event==='handshake-refused').length
    await client.command('POST',`/session/${client.id}/refresh`,{})
    await policyError(serverBelow)
    await until(async()=>assert.ok((await snapshot()).events.filter(event=>event.event==='handshake-refused').length>refused),'Saved-session reload did not retry the minimum')
    assert.deepEqual(counts((await snapshot()).events),sent)
    assert.deepEqual(await client.execute('return Object.fromEntries(Object.entries(sessionStorage).filter(([key])=>key==="xmpp-session"||key.startsWith("xmpp-session:")))'),session)
    assert.equal(await stored(),'3')
    await picture('minimum-forced-refusal')
    await controls('restore-hybrid');await controls('hold')
    await client.command('POST',`/session/${client.id}/refresh`,{});await observe();await controls('hold')
    current=await until(async()=>{const value=await snapshot();assert.ok(value.events.some(event=>event.event==='sm-resumed'));assert.equal(await client.execute('return !!document.querySelector("[data-nav=\\"settings\\"]")'),true);return value},'Recovery did not resume after compliant TLS',90000)
    assert.equal(current.events.filter(event=>event.event==='authenticated').length,2)
    assert.equal(current.websocket.filter(event=>event.event==='authenticated').length,1)
    verifyOffers(current.events);await measured(current.events)
    await profile();await until(async()=>assert.ok((await row()).includes('Level 3')),'Recovered hybrid level did not render');await picture('minimum-hybrid-recovered')
  }
  await record('complete',{data,current})
  await writeFile(join(evidence,'minimum-result.json'),JSON.stringify({result:'pass',data,current,observed:await client.execute('return window.__minimumEvents')},null,2))
}
