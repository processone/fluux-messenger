import assert from 'node:assert/strict'
import { appendFile, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// The fixture accepts only this account; see linux-gui/cancel/xmpp-fixture.c.
const username = 'alex'
const password = 'fixture-password'
// Selectors and attributes only: the app follows the Windows display language.
const snapshot = `
const account = document.querySelector('[data-testid="account-row"]');
const submit = document.querySelector('button[type="submit"]');
return {
  login: !!document.querySelector('#jid'),
  account: !!account,
  submitEnabled: submit ? !submit.disabled : null,
  form: document.querySelector('form')?.innerText ?? null,
}`

// A launch that cannot protect its log writes the .kept.log name instead.
export async function readDailyLogs(daily) {
  // Regular files only: Fluux leaves a link at a log's name alone, and reading one can fail.
  const names = (await readdir(daily, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^fluux\.\d{4}-\d{2}-\d{2}(\.kept)?\.log$/.test(entry.name))
    .map(entry => entry.name)
  return (await Promise.all(names.map(name => readFile(join(daily, name), 'utf8')))).join('')
}

export async function run(client, config, evidence, appPid, picture) {
  const { until } = await import(config.webdriver)
  const { port, domain, expect } = config.data
  assert.ok(['signed-in', 'untrusted'].includes(expect), 'Choose the signed-in or untrusted expectation')
  const account = `${username}@${domain}`
  const server = `tls://127.0.0.1:${port}`
  const events = async () => (await readFile(config.paths.events, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  const count = (list, name) => list.filter(event => event.event === name).length
  const state = () => client.execute(snapshot)
  const record = async (step, value) => {
    const entry = { step, pid: await appPid(), ...value }
    await appendFile(join(evidence, 'journey.jsonl'), `${JSON.stringify(entry)}\n`)
    return entry
  }
  const logDirectory = await client.command('POST', `/session/${client.id}/execute/async`, {
    script: 'const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke("get_default_log_directory").then(done, e => done({error: String(e)}));', args: [],
  })
  assert.equal(typeof logDirectory, 'string')
  // The native proxy logs each refused handshake with its class; the profile is fresh, so every line belongs to this journey.
  const handshakeFailures = async () => {
    const text = await readDailyLogs(join(logDirectory, 'daily'))
    return text.split('\n').filter(line => line.includes('TLS handshake failed'))
  }
  const click = async selector => client.command('POST', `/session/${client.id}/element/${await client.element(selector)}/click`, {})
  async function fill(selector, text) {
    const id = await until(() => client.element(selector), `${selector} did not appear`)
    await client.command('POST', `/session/${client.id}/element/${id}/clear`, {})
    await client.command('POST', `/session/${client.id}/element/${id}/value`, { text })
  }

  const before = await events()
  assert.equal(count(before, 'listening'), 1)
  assert.equal(count(before, 'accepted'), 0, 'The fixture must be fresh for this journey')
  const initial = await record('fresh-login', await state())
  assert.equal(initial.login, true)
  await fill('#jid', account)
  await fill('#password', password)
  if (await client.execute('return document.querySelector("#remember").checked')) await click('#remember')
  if (await client.execute('return document.querySelector("#login-advanced-mode").getAttribute("aria-checked")') !== 'true') await click('#login-advanced-mode')
  await fill('#server', server)
  assert.deepEqual(await client.execute(`return {
    jid: document.querySelector('#jid').value, server: document.querySelector('#server').value,
    remember: document.querySelector('#remember').checked }`), { jid: account, server, remember: false })
  await click('button[type="submit"]')

  if (expect === 'signed-in') {
    const final = await until(async () => {
      const list = await events()
      assert.ok(count(list, 'authenticated') >= 1 && count(list, 'presence') >= 1)
      const current = await state()
      assert.equal(current.login, false)
      assert.equal(current.account, true)
      return { list, current }
    }, 'The Windows app did not sign in to the disposable fixture', 30000)
    const negotiated = final.list.find(event => event.event === 'negotiated')
    // The fixture offers only TLS 1.3 with X25519MLKEM768, so a session proves the app negotiated it.
    assert.deepEqual({ version: negotiated?.version, group: negotiated?.group }, { version: 'TLSv1.3', group: 'X25519MLKEM768' })
    const signedIn = await record('signed-in', { ...final.current, server: negotiated, authenticated: count(final.list, 'authenticated') })
    await picture('signed-in')
    await writeFile(join(evidence, 'result.json'), JSON.stringify({ expect, account, server, actual: 'signed-in', signedIn }, null, 2))
    return
  }

  const refused = await until(async () => {
    const list = await events()
    assert.ok(count(list, 'accepted') >= 1, 'The app has not reached the fixture yet')
    assert.equal(count(list, 'connection-ended'), count(list, 'accepted'), 'A fixture connection is still open')
    assert.ok((await handshakeFailures()).length, 'The native proxy has not logged a refused handshake yet')
    const current = await state()
    assert.equal(current.login, true)
    assert.equal(current.submitEnabled, true, 'The sign-in attempt is still running')
    return { list, current }
  }, 'The Windows app did not finish its refused sign-in attempt', 30000)
  await picture('untrusted-refused')
  // An absence claim needs a bounded observation; a late retry or other route would authenticate here.
  await delay(5000)
  const list = await events()
  const failures = await handshakeFailures()
  await writeFile(join(evidence, 'native-handshake-failures.log'), failures.join('\n'))
  const final = await record('untrusted-refused', {
    ...(await state()), accepted: count(list, 'accepted'), ended: count(list, 'connection-ended'),
    negotiated: count(list, 'negotiated'), authenticated: count(list, 'authenticated'), handshakeFailures: failures.length,
  })
  assert.equal(final.login, true)
  assert.equal(final.ended, final.accepted, 'A fixture connection is still open')
  assert.equal(final.negotiated, 0, 'The app completed a handshake with a server its trusted root did not issue')
  assert.equal(final.authenticated, 0, 'Credentials reached a server the app could not verify')
  // Another failure, such as an unreadable CA or a protocol mismatch, would also refuse; only this class shows the certificate check did.
  assert.ok(failures.length && failures.every(line => line.includes('certificate-untrusted')), 'The native refusal was not an untrusted certificate')
  await writeFile(join(evidence, 'result.json'), JSON.stringify({ expect, account, server, actual: 'refused', refused: refused.current, final }, null, 2))
}
