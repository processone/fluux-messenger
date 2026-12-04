import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const cancel = 'button[aria-label="Cancel reconnection"]'
const username = 'alex'
const snapshot = `
const account = document.querySelector('[data-testid="account-row"]');
return {
  origin: performance.timeOrigin,
  navigation: performance.getEntriesByType('navigation')[0]?.type ?? null,
  previousDocument: window.__cancelLabDocument ?? null,
  hasNativeIpc: !!window.__TAURI_INTERNALS__,
  login: !!document.querySelector('#jid'),
  cancel: !!document.querySelector('button[aria-label="Cancel reconnection"]'),
  account: account?.getAttribute('aria-label') ?? null,
  savedAccount: sessionStorage.getItem('xmpp-active-session-jid'),
  savedRecordKeyExists: sessionStorage.getItem('xmpp-active-session-jid') !== null &&
    Object.keys(sessionStorage).includes('xmpp-session:' + sessionStorage.getItem('xmpp-active-session-jid')),
  intent: localStorage.getItem('fluux:reconnect-intent'),
  cancelledStartup: sessionStorage.getItem('fluux:startup-reconnect-cancelled'),
  remember: localStorage.getItem('xmpp-remember-me'),
  wasOnline: sessionStorage.getItem('__wry_was_online'),
}`

export async function run(client, config, evidence, appPid, picture) {
  const { until } = await import(config.webdriver)
  const events = []
  let connection = null
  const elapsedStart = performance.now()
  const elapsed = () => Math.round(performance.now() - elapsedStart)
  const journal = (file, event) => appendFileSync(join(evidence, file), `${JSON.stringify({ elapsedMs: elapsed(), ...event })}\n`)
  const service = spawn('stdbuf', ['-oL', config.fixture, config.cert, config.key, config.domain], { stdio: ['ignore', 'pipe', 'pipe'] })
  const serviceExit = once(service, 'exit')
  let buffer = ''
  service.stdout.setEncoding('utf8').on('data', data => {
    buffer += data
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      if (!line) continue
      const event = JSON.parse(line)
      if (event.event === 'accepted') connection = event.connection
      const item = { connection, ...event }
      events.push(item)
      journal('server.jsonl', item)
    }
  })
  service.stderr.on('data', data => appendFileSync(join(evidence, 'server-errors.log'), data))
  const saw = (name, number) => events.some(event => event.event === name && event.connection === number)
  const authCount = () => events.filter(event => event.event === 'authenticated').length
  const account = `${username}@${config.domain}`
  const state = () => client.execute(snapshot)
  async function record(step, current) {
    const value = { pid: await appPid(), ...(current ?? await state()), authenticated: authCount() }
    journal('journey.jsonl', { step, ...value })
    return value
  }
  async function clickID(id) { return client.command('POST', `/session/${client.id}/element/${id}/click`, {}) }
  async function click(selector) { return clickID(await client.element(selector)) }
  async function fill(selector, text) {
    const id = await client.element(selector)
    await client.command('POST', `/session/${client.id}/element/${id}/clear`, {})
    await client.command('POST', `/session/${client.id}/element/${id}/value`, { text })
  }
  async function hold(enabled) {
    const name = enabled ? 'hold-on' : 'hold-off'
    const before = events.filter(event => event.event === name).length
    assert.ok(service.kill('SIGUSR2'))
    await until(() => assert.equal(events.filter(event => event.event === name).length, before + 1), `Server did not acknowledge ${name}`, 3000)
  }
  async function dropAndHold(number) {
    await hold(true)
    assert.ok(service.kill('SIGUSR1'))
    await until(() => assert.ok(saw('handshake-held', number)), `No held native TLS handshake for connection ${number}`, 25000)
    await until(async () => assert.equal((await state()).cancel, true), 'Cancel reconnection button did not appear')
  }
  async function ready(number) {
    await until(async () => {
      assert.ok(saw('authenticated', number) && saw('presence', number))
      const current = await state()
      assert.equal(current.login, false)
      assert.match(current.account ?? '', /\bOnline\b/)
      assert.equal(current.savedAccount, account)
      assert.equal(current.savedRecordKeyExists, true)
      assert.equal(current.wasOnline, '1')
    }, `Connection ${number} did not authenticate and reach Online`, 25000)
  }
  try {
    const port = await until(() => {
      const listening = events.find(event => event.event === 'listening')
      assert.ok(listening)
      assert.equal(service.exitCode, null)
      return listening.port
    }, 'Disposable server did not start')
    const initial = await record('fresh-login')
    assert.equal(initial.login, true)
    assert.equal(initial.savedAccount, null)
    assert.equal(initial.intent, null)
    await fill('#jid', account)
    await fill('#password', 'fixture-password')
    if (await client.execute('return document.querySelector("#remember").checked')) await click('#remember')
    const { 'element-6066-11e4-a52e-4f735466cecf': advanced } = await client.command('POST', `/session/${client.id}/element`, {
      using: 'xpath', value: '//button[normalize-space(.)="Advanced mode"]',
    })
    await clickID(advanced)
    await fill('#server', `tls://127.0.0.1:${port}`)
    await click('button[type="submit"]')
    await ready(1)
    const first = await record('signed-in')
    assert.equal(first.remember, 'false')
    assert.equal(first.intent, 'active')

    // The control distinguishes a broken retry path from explicit cancellation.
    await dropAndHold(2)
    await record('control-handshake-held')
    await hold(false)
    await ready(2)
    const control = await record('control-reconnected-without-reload')
    assert.equal(control.origin, first.origin)
    assert.equal(control.pid, first.pid)
    assert.equal(authCount(), 2)
    await dropAndHold(3)
    await client.execute('window.__cancelLabDocument = "before-cancel"')
    const before = await record('before-cancel-click')
    assert.equal(before.origin, control.origin)
    assert.equal(before.authenticated, 2)
    assert.equal(before.intent, 'active')
    assert.equal(before.cancel, true)
    await picture('before-cancel')
    journal('journey.jsonl', { step: 'clicking-cancel-reconnection' })
    await click(cancel)
    journal('journey.jsonl', { step: 'webdriver-cancel-click-completed' })
    const postClick = await until(async () => {
      const current = await state()
      assert.equal(current.hasNativeIpc, true)
      assert.notEqual(current.origin, before.origin, 'Desktop reload has not happened')
      assert.equal(current.navigation, 'reload')
      assert.equal(current.previousDocument, null)
      assert.ok(current.account || current.login, 'Fresh document has not mounted the app')
      return record('after-click-while-server-still-held', current)
    }, 'No post-cancel UI outcome', 15000)
    assert.equal(postClick.pid, before.pid)
    assert.equal(postClick.authenticated, before.authenticated)
    await hold(false)
    await until(() => assert.ok(saw('connection-ended', 3) || saw('presence', 3)), 'Previously held socket did not settle', 20000)

    // An absence claim needs a bounded observation after releasing the held socket.
    // Twelve seconds exceeds the fixture's previously observed automatic sign-in.
    const deadline = Date.now() + 12000
    while (!saw('authenticated', 4) && Date.now() < deadline) await delay(100)
    if (saw('authenticated', 4)) await ready(4)
    const final = await record('final-ui-and-server-outcome')
    await picture('after-cancel')
    const actual = { login: final.login, additionalAuthentications: final.authenticated - before.authenticated }
    const expected = { login: true, additionalAuthentications: 0 }
    await writeFile(join(evidence, 'result.json'), JSON.stringify({
      before, postClick, final, actual, expected,
      oldHeldConnectionAuthenticated: saw('authenticated', 3),
      freshConnectionAuthenticated: saw('authenticated', 4),
      freshConnectionSentPresence: saw('presence', 4),
      first, control,
    }, null, 2))
    // Regression intent: Cancel must survive the desktop reload without a sign-in or logout.
    assert.deepEqual(actual, expected, 'Cancel reconnection must leave the app at login without another authentication')
    assert.notEqual(final.origin, before.origin, 'The desktop reload must actually occur')
    assert.equal(final.navigation, 'reload')
    assert.equal(final.previousDocument, null)
    assert.equal(final.pid, before.pid)
    assert.equal(final.intent, 'active')
    assert.equal(final.cancelledStartup, '1')
    assert.equal(final.savedAccount, before.savedAccount)
    assert.equal(final.savedRecordKeyExists, true)
    assert.equal(saw('authenticated', 3), false)

    await fill('#password', 'fixture-password')
    try {
      await until(async () => {
        const form = await client.execute(`
          return {
            jid: document.querySelector('#jid')?.value,
            server: document.querySelector('#server')?.value,
            passwordMatches: document.querySelector('#password')?.value === arguments[0],
            submitEnabled: document.querySelector('button[type="submit"]')?.disabled === false,
          }
        `, ['fixture-password'])
        journal('manual-form.jsonl', form)
        assert.deepEqual(form, {
          jid: account, server: `tls://127.0.0.1:${port}`,
          passwordMatches: true, submitEnabled: true,
        })
      }, 'Retained login form was not ready for explicit submission')
    } catch (readinessError) {
      try {
        await picture('manual-form-input')
      } catch (screenshotError) {
        throw new AggregateError([readinessError, screenshotError],
          `Manual readiness: ${String(readinessError)}\nDiagnostic screenshot: ${String(screenshotError)}`)
      }
      throw readinessError
    }
    await picture('manual-form-input')
    await click('button[type="submit"]')
    await record('manual-submit-click-completed')
    await ready(4)
    const manual = await record('manual-sign-in-after-cancel')
    assert.equal(manual.intent, 'active')
    await dropAndHold(5)
    await hold(false)
    await ready(5)
    const recovered = await record('ordinary-retry-after-manual-sign-in')
    assert.equal(recovered.intent, 'active')
    assert.equal(recovered.origin, manual.origin)
    assert.equal(recovered.pid, before.pid)
    assert.equal(authCount(), 4)
    await picture('after-manual-recovery')
    await writeFile(join(evidence, 'recovery.json'), JSON.stringify({ manual, recovered }, null, 2))
  } finally {
    if (service.exitCode === null && service.signalCode === null) {
      service.kill('SIGTERM')
      await serviceExit
    }
  }
}
