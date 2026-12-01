import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'ltx'
import xml from '@xmpp/xml'
import { WebSocketServer } from 'ws'
import { WebDriver, until } from './webdriver.mjs'

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const peer = 'planner@localhost'
const bodies = [
  'Release checklist is ready for review.',
  'The packaging notes are in the release document.',
  'Please review the launch checklist before Friday.',
  'The Linux rehearsal starts after the build completes.',
  'The release checklist and draft notes are ready.',
]
const fixture = new WebSocketServer({ host: '127.0.0.1', port: 38991, path: '/xmpp' })
fixture.on('connection', socket => {
  let authenticated = false
  let seeded = false
  let full = 'demo@localhost/lab'
  const send = element => socket.send(String(element))
  socket.on('message', data => {
    const stanza = parse(data.toString())
    const child = stanza.getChildElements()[0]
    if (stanza.name === 'open') {
      send(xml('open', { xmlns: 'urn:ietf:params:xml:ns:xmpp-framing', from: 'localhost', id: 'lab', version: '1.0' }))
      send(xml('stream:features', { 'xmlns:stream': 'http://etherx.jabber.org/streams' }, authenticated
        ? xml('bind', { xmlns: 'urn:ietf:params:xml:ns:xmpp-bind' })
        : xml('mechanisms', { xmlns: 'urn:ietf:params:xml:ns:xmpp-sasl' }, xml('mechanism', {}, 'PLAIN'))))
    } else if (stanza.name === 'auth') {
      assert.equal(stanza.attrs.mechanism, 'PLAIN')
      assert.equal(Buffer.from(stanza.getText(), 'base64').toString(), '\0demo\0fixture-only')
      authenticated = true
      send(xml('success', { xmlns: 'urn:ietf:params:xml:ns:xmpp-sasl' }))
    } else if (stanza.name === 'iq' && ['get', 'set'].includes(stanza.attrs.type)) {
      const namespace = child?.getNS()
      let result
      if (namespace === 'urn:ietf:params:xml:ns:xmpp-bind') {
        full = `demo@localhost/${child.getChildText('resource') || 'lab'}`
        result = xml('bind', { xmlns: namespace }, xml('jid', {}, full))
      } else if (namespace === 'jabber:iq:roster') {
        result = xml('query', { xmlns: namespace }, xml('item', { jid: peer, name: 'Release planning', subscription: 'both' }, xml('group', {}, 'Demo')))
      } else if (namespace === 'http://jabber.org/protocol/disco#info') {
        result = xml('query', { xmlns: namespace }, xml('identity', { category: 'server', type: 'im' }))
      } else if (namespace === 'http://jabber.org/protocol/disco#items') {
        result = xml('query', { xmlns: namespace })
      } else if (namespace === 'urn:xmpp:mam:2') {
        result = xml('fin', { xmlns: namespace, complete: 'true' })
      }
      send(xml('iq', { xmlns: 'jabber:client', type: result ? 'result' : 'error', id: stanza.attrs.id, ...(stanza.attrs.to ? { from: stanza.attrs.to } : {}) }, result ?? xml('error', { type: 'cancel' }, xml('service-unavailable', { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' }))))
    } else if (stanza.name === 'presence' && !seeded && !stanza.attrs.to) {
      seeded = true
      send(xml('presence', { xmlns: 'jabber:client', from: `${peer}/lab`, to: full }))
      for (const [index, body] of bodies.entries()) send(xml('message', { xmlns: 'jabber:client', type: 'chat', id: `demo-${index}`, from: `${peer}/lab`, to: full }, xml('body', {}, body)))
    } else if (stanza.name === 'close') {
      send(xml('close', { xmlns: 'urn:ietf:params:xml:ns:xmpp-framing' }))
    }
  })
})
await once(fixture, 'listening')
const driver = spawn(config.driver, ['--port', '38217', '--native-port', '38218', '--native-host', '127.0.0.1', '--native-driver', '/usr/bin/WebKitWebDriver'], { stdio: 'inherit' })
const client = new WebDriver(38217, () => {})
const execute = (script, ...args) => client.execute(script, args)
const ready = (script, description) => until(async () => { const result = await execute(script); assert.ok(result, description); return result }, description, 12000)
const click = element => client.command('POST', `/session/${client.id}/element/${element}/click`, {})
const type = async (selector, text) => client.command('POST', `/session/${client.id}/element/${await client.element(selector)}/value`, { text })
const button = async text => {
  const value = await execute('return [...document.querySelectorAll("button")].find(el=>[el.title,el.getAttribute("aria-label"),el.innerText].includes(arguments[0]))', text)
  assert.ok(value, `Missing ${text} button`)
  return value['element-6066-11e4-a52e-4f735466cecf']
}
try {
  await until(async () => { assert.equal((await client.command('GET', '/status')).ready, true) }, 'Driver not ready', 12000)
  await client.session(config.app)
  await client.command('POST', `/session/${client.id}/window/rect`, { x: 10, y: 10, width: 1000, height: 700 })
  await ready('return !!document.querySelector("#jid:not(:disabled)")', 'Login not mounted')
  if (await execute('return document.querySelector("input[type=checkbox]")?.checked')) await click(await client.element('input[type=checkbox]'))
  assert.equal(await execute('return document.querySelector("input[type=checkbox]")?.checked'), false)
  if (!await execute('return !!document.querySelector("#server")')) {
    await execute('localStorage.setItem("fluux-advanced-mode","true");setTimeout(()=>location.reload(),0)')
    await ready('return !!document.querySelector("#server:not(:disabled)")', 'Advanced login not mounted')
  }
  await type('#jid', 'demo@localhost')
  await type('#password', 'fixture-only')
  await type('#server', 'ws://127.0.0.1:38991/xmpp')
  await click(await button('Connect'))
  await ready('return document.body.innerText.includes("Release planning")', 'Fixture chat absent')
  const chat = await execute('return [...document.querySelectorAll("[data-conv-id],button,[role=button]")].find(el=>el.clientWidth&&el.innerText.includes("Release planning"))')
  assert.ok(chat)
  await click(chat['element-6066-11e4-a52e-4f735466cecf'])
  await ready('return document.querySelectorAll(".message-row").length===5', 'Fixture messages absent')
  await click(await button('Search'))
  await ready(`return !!document.querySelector('input[role=combobox],input[placeholder*="Search messages"]')`, 'Search absent')
  const rows = []
  const load = () => Object.fromEntries(['stat', 'loadavg', 'pressure/cpu'].map(file => [file, readFileSync(`/proc/${file}`, 'utf8').split('\n')[0]]))
  for (let trial = 0; trial < 3; trial++) {
    await execute(`const input=document.querySelector('input[role=combobox],input[placeholder*="Search messages"]');input.focus();document.execCommand('selectAll');document.execCommand('delete');`)
    await ready('return document.querySelectorAll("[data-search-result-id]").length===0', 'Previous result retained')
    await execute(`const input=document.querySelector('input[role=combobox],input[placeholder*="Search messages"]');input.focus();document.execCommand('insertText',false,'documen');window.searchReading=null;
      let key;
      const hits=()=>[...document.querySelectorAll('[data-search-result-id]')].filter(el=>el.clientWidth&&el.clientHeight);
      const pressed=event=>{
        if(event.target!==input||event.key!=='t'||!event.isTrusted)return;
        key={time:performance.timeOrigin+event.timeStamp,trusted:event.isTrusted,queryBeforeKey:input.value,hitsBeforeKey:hits().length};
        if(key.hitsBeforeKey){window.searchReading={invalidTrial:'The prefix result arrived before the final native key'};observer.disconnect();document.removeEventListener('keydown',pressed,true);}
      };
      document.addEventListener('keydown',pressed,true);
      const observer=new MutationObserver(()=>{
        if(!key||key.hitsBeforeKey||input.value!=='document')return;
        const rows=hits();
        if(rows.length!==1)return;
        const mark=rows[0].querySelector('mark.search-match');
        const snippet=mark?.closest('p')?.textContent;
        if(mark?.textContent!=='document'||snippet!=='The packaging notes are in the release document.')return;
        window.searchReading={elapsed:performance.timeOrigin+performance.now()-key.time,trusted:key.trusted,queryBeforeKey:key.queryBeforeKey,hitsBeforeKey:key.hitsBeforeKey,query:input.value,count:rows.length,highlight:mark.textContent,snippet,body:rows[0].innerText};
        observer.disconnect();document.removeEventListener('keydown',pressed,true);
      });observer.observe(document.querySelector('aside'),{childList:true,subtree:true});`)
    const before = load()
    execFileSync('xdotool', ['key', '--clearmodifiers', 't'])
    const reading = await ready('return window.searchReading', 'Matching search result absent')
    assert.equal(reading.invalidTrial, undefined, reading.invalidTrial)
    rows.push({ ...reading, load: { before, after: load() } })
  }
  const screenshot = await client.command('GET', `/session/${client.id}/screenshot`)
  writeFileSync(join(config.evidence, `${config.label}.png`), Buffer.from(screenshot, 'base64'))
  writeFileSync(join(config.evidence, `${config.label}.json`), JSON.stringify(rows, null, 2))
} finally {
  try { await client.close() } finally {
    driver.kill()
    for (const socket of fixture.clients) socket.terminate()
    await new Promise(resolve => fixture.close(resolve))
    if (driver.exitCode === null && driver.signalCode === null) await once(driver, 'exit')
  }
}
