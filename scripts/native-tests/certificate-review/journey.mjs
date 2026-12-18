// Intent: the desktop certificate-trust flow (Review certificate, Trust and retry, Server key changed, Forget server key,
// the connection details identity line) works in the real app window, on Linux and on Windows, against disposable servers.
// Used by linux-gui/run.mjs and windows-gui/wsl.mjs through their --journey option; see README.md.
import assert from 'node:assert/strict'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const normalize = text => text.replace(/[^0-9a-fA-F]/g, '').toLowerCase()

export async function run(client, config, evidence, appPid, picture) {
  const { until } = await import(config.webdriver)
  const data = config.data
  const account = `${data.user}@${data.domain}`
  const other = `${data.other}@${data.domain}`
  const steps = []
  const signedIn = {}
  const note = async (step, value = {}) => {
    const entry = { step, pid: await appPid(), ...value }
    steps.push(entry)
    await appendFile(join(evidence, 'journey.jsonl'), `${JSON.stringify(entry)}\n`)
    return entry
  }
  const find = selector => client.execute('return !!document.querySelector(arguments[0])', [selector])
  const text = selector => client.execute('const e = document.querySelector(arguments[0]); return e ? e.innerText : null', [selector])
  const click = async selector => client.command('POST', `/session/${client.id}/element/${await until(() => client.element(selector), `${selector} did not appear`)}/click`, {})
  async function fill(selector, value) {
    const id = await until(() => client.element(selector), `${selector} did not appear`)
    await until(async () => assert.equal(await client.execute('return document.querySelector(arguments[0]).disabled', [selector]), false), `${selector} stayed disabled`)
    const read = () => client.execute('return document.querySelector(arguments[0]).value', [selector])
    const type = text => client.command('POST', `/session/${client.id}/element/${id}/value`, { text })
    await client.command('POST', `/session/${client.id}/element/${id}/clear`, {})
    if (value !== '') await type(value)
    // WebView2 can leave a React input's old text after clear, and typing appends to it: select it all and type over it.
    // This runs only on a wrong value, because WebKitWebDriver loses the text typed after a Control chord.
    if (await read() !== value) {
      await type('\uE009a')
      await type(value === '' ? '\uE003' : value)
    }
    assert.equal(await client.execute('return document.querySelector(arguments[0]).value', [selector]), value)
  }
  const textButton = async label => {
    const found = await until(() => client.command('POST', `/session/${client.id}/element`, { using: 'xpath', value: `//button[normalize-space(.)='${label}']` }), `${label} did not appear`)
    await client.command('POST', `/session/${client.id}/element/${found['element-6066-11e4-a52e-4f735466cecf']}/click`, {})
  }
  const native = (command, args) => client.command('POST', `/session/${client.id}/execute/async`, {
    script: 'const [command, args, done] = [arguments[0], arguments[1], arguments[arguments.length - 1]]; window.__TAURI_INTERNALS__.invoke(command, args).then(done, e => done({ error: String(e) }));',
    args: [command, args],
  })

  // A new login screen without a saved session; the English text the selectors below rely on is set first.
  // The remembered address and server go too: on desktop the form restores them late, over what was just typed.
  async function freshLogin() {
    await client.execute('sessionStorage.clear(); localStorage.removeItem("xmpp-last-jid"); localStorage.removeItem("xmpp-last-server"); localStorage.setItem("i18nextLng", "en")')
    await client.command('POST', `/session/${client.id}/refresh`, {})
    await until(async () => assert.equal(await find('#jid'), true), 'The login form did not appear', 60000)
  }

  async function signIn(who, server, minimum = 0) {
    await freshLogin()
    await fill('#jid', who)
    await fill('#password', data.password)
    if (await client.execute('return document.querySelector("#remember").checked')) await click('#remember')
    if (await client.execute('return document.querySelector("#login-advanced-mode").getAttribute("aria-checked")') !== 'true') await click('#login-advanced-mode')
    await fill('#server', server)
    await until(() => client.element('select'), 'The minimum selector did not appear')
    await client.execute('const s = document.querySelector("select"); s.value = String(arguments[0]); s.dispatchEvent(new Event("change", { bubbles: true }))', [minimum])
    await click('button[type="submit"]')
    return outcome()
  }

  // Signed in, or back on a refusal with the reviewing panel (or without one) settled.
  async function outcome() {
    const state = await until(async () => {
      if (await find('[data-nav="settings"]')) return { signedIn: true }
      assert.equal(await find('#jid'), true)
      assert.equal(await client.execute('return !document.querySelector("button[type=submit]").disabled'), true, 'The sign-in attempt is still running')
      const alert = await text('form [role="alert"]')
      assert.ok(alert, 'No refusal shown yet')
      return { signedIn: false, alert }
    }, 'The sign-in neither finished nor failed', 90000)
    if (state.signedIn) return state
    // The review is read from the native side after the refusal; absence needs a bounded wait.
    await delay(3000)
    const kind = await client.execute('return document.querySelector("[data-testid=certificate-review]")?.getAttribute("data-kind") ?? null')
    return { ...state, review: kind, offered: await find('[data-testid="certificate-open"]') }
  }

  const oneOff = fingerprint => {
    const digits = normalize(fingerprint)
    return digits.slice(0, -1) + (digits.endsWith('0') ? '1' : '0')
  }

  async function review(expectedFingerprint) {
    await click('[data-testid="certificate-open"]')
    const shown = await until(async () => (await text('[data-testid="certificate-fingerprint"]')) || assert.fail('no fingerprint'), 'The fingerprint did not appear')
    assert.equal(normalize(shown), expectedFingerprint, 'The review shows a key different from the server’s SPKI')
    return shown
  }
  const trustButtonDisabled = () => client.execute('return document.querySelector("[data-testid=certificate-trust]").disabled')

  async function trust(expectedFingerprint, mode) {
    const shown = await review(expectedFingerprint)
    if (mode === 'typed') {
      await fill('[data-testid="certificate-typed"]', oneOff(shown))
      assert.equal(await trustButtonDisabled(), true, 'A fingerprint one digit off must keep Trust and retry disabled')
      await picture(`${mode}-one-digit-off`)
      await fill('[data-testid="certificate-typed"]', shown)
    } else {
      assert.equal(await client.execute('return document.querySelector("[data-testid=certificate-typed]").value'), '')
      assert.equal(await trustButtonDisabled(), false, 'An empty field must leave Trust and retry enabled')
    }
    await picture(`${mode}-before-trust`)
    await click('[data-testid="certificate-trust"]')
    // The old refusal stays up, with an enabled submit button, until the approval returns and the retry starts.
    await until(async () => assert.equal(await find('[data-testid="certificate-trust"]'), false), 'The retry did not start', 30000)
    return outcome()
  }

  async function identityLine() {
    await click('[data-nav="settings"]')
    await textButton('Profile')
    await click('[data-testid="connection-row"]')
    const line = await until(async () => (await text('[data-testid="tls-fact-identity"]')) || assert.fail('no identity line'), 'The identity line did not appear')
    await picture('connection-details')
    await client.command('POST', `/session/${client.id}/actions`, { actions: [{ type: 'key', id: 'k', actions: [{ type: 'keyDown', value: '' }, { type: 'keyUp', value: '' }] }] })
    await until(async () => assert.equal(await find('[data-testid="tls-fact-identity"]'), false), 'Connection details did not close')
    return line
  }
  const forgetInProfile = async () => {
    await click('[data-nav="settings"]')
    await textButton('Profile')
    await click('[data-testid="trusted-certificate-forget"]')
    await until(async () => assert.equal(await find('[data-testid="trusted-certificate-forget"]'), false), 'Forget certificate did not take effect')
    await picture('forgot-in-profile')
  }
  const stored = who => native('get_trusted_certificate', { account: who })
  const url = (route, port) => `${route}://127.0.0.1:${port}`
  const expectRefusedWithReview = async (label, result, kind = 'unknown-issuer') => {
    assert.equal(result.signedIn, false, `${label}: the app must not sign in`)
    assert.equal(result.offered, true, `${label}: Review certificate must be offered`)
    assert.equal(result.review, kind)
    await picture(`${label}-refused`)
    await note(label, { alert: result.alert, review: result.review })
  }

  // 1. Direct TLS and STARTTLS, typed and empty field: refused, reviewed, trusted, signed in as a pinned certificate, then forgotten.
  // The private-authority leaf over direct TLS is step 2.
  for (const [server, route, mode] of [['self', 'tls', 'typed'], ['self', 'tcp', 'typed'], ['self', 'tls', 'empty'], ['self', 'tcp', 'empty'], ['private', 'tcp', 'typed']]) {
    const port = data.ports[server][route]
    const label = `${server === 'self' ? 'self-signed' : server}-${route}-${mode}`
    await expectRefusedWithReview(`${label}-first`, await signIn(account, url(route, port)))
    const result = await trust(data.fingerprints[server], mode)
    assert.equal(result.signedIn, true, `${label}: trusting must sign in`)
    signedIn[server] = (signedIn[server] ?? 0) + 1
    const line = await identityLine()
    assert.match(line, /trusted server key/i)
    assert.equal((await stored(account))?.pinKind, 'spki-sha256', 'The fresh handshake did not save a key pin')
    await note(`${label}-trusted`, { identity: line })
    await forgetInProfile()
    assert.equal(await stored(account), null)
    await expectRefusedWithReview(`${label}-after-forget`, await signIn(account, url(route, port)))
  }

  // 2. Private-authority leaf with its chain: the typed fingerprint path, with a one-digit-off check on the way.
  await expectRefusedWithReview('private-first', await signIn(account, url('tls', data.ports.private.tls)))
  const privateResult = await trust(data.fingerprints.private, 'typed')
  assert.equal(privateResult.signedIn, true, 'The typed fingerprint must sign in')
  signedIn.private += 1
  await note('private-trusted', { identity: await identityLine() })
  const privateRecord = await stored(account)
  assert.ok(privateRecord)

  // 3. Another account on the same server is not trusted, and trusting for it leaves the first account's record alone.
  const second = await signIn(other, url('tls', data.ports.private.tls))
  await expectRefusedWithReview('other-account', second)
  assert.deepEqual(await stored(account), privateRecord, 'The first account record changed')
  assert.equal(await stored(other), null)
  const secondTrusted = await trust(data.fingerprints.private, 'empty')
  assert.equal(secondTrusted.signedIn, true)
  signedIn.private += 1
  assert.deepEqual(await stored(account), privateRecord, 'Trusting for the second account changed the first account record')
  assert.ok(await stored(other))
  await note('other-account-trusted-separately')
  await freshLogin()
  await native('forget_trusted_certificate', { account: other })

  // FLM-1853: change the certificate while keeping the private-authority leaf's key.
  for (const route of ['tls', 'tcp']) {
    const result = await signIn(account, url(route, data.ports.renewed[route]))
    assert.equal(result.signedIn, true, `${route}: renewal must sign in without review`)
    signedIn.renewed = (signedIn.renewed ?? 0) + 1
    assert.deepEqual(await stored(account), privateRecord, 'Renewal rewrote an already saved key')
    await note(`same-key-renewal-${route}`, { identity: await identityLine() })
  }

  // 4. Key rotation: no sign-in and no automatic retry.
  const changed = await signIn(account, url('tls', data.ports.changed.tls))
  assert.equal(changed.signedIn, false)
  assert.equal(changed.review, 'key-changed')
  assert.equal(normalize(await text('[data-testid="certificate-saved-fingerprint"]')), data.fingerprints.private)
  assert.equal(normalize(await text('[data-testid="certificate-sent-fingerprint"]')), data.fingerprints.changed)
  assert.equal(await find('[data-testid="certificate-forget"]'), true)
  await picture('server-key-changed')
  // An absence claim needs a bounded observation: a reconnect loop would show in the fixture's or Prosody's log.
  await delay(8000)
  assert.equal(await find('[data-nav="settings"]'), false)
  await note('server-key-changed', { alert: changed.alert })
  await click('[data-testid="certificate-forget"]')
  await until(async () => assert.equal(await stored(account), null), 'Forget certificate on the panel did not remove the record')
  await picture('changed-forgotten')

  // 5. Refusals that must offer no review: a certificate for another name, and an expired one.
  for (const name of ['wrongName', 'expired']) {
    const refused = await signIn(account, url('tls', data.ports[name]))
    assert.equal(refused.signedIn, false, `${name}: the app signed in`)
    assert.equal(refused.offered, false, `${name}: Review certificate must not be offered`)
    await picture(`${name}-refused`)
    await note(name, { alert: refused.alert })
  }

  // 6. A trusted certificate meets minimum 2 on TLS 1.3 and fails it on a TLS 1.2-only server presenting the same certificate.
  await expectRefusedWithReview('minimum-first', await signIn(account, url('tls', data.ports.self.tls), 2))
  const atTwo = await trust(data.fingerprints.self, 'empty')
  assert.equal(atTwo.signedIn, true, 'A trusted certificate must meet minimum 2 on TLS 1.3')
  signedIn.self += 1
  await note('minimum-2-signed-in', { identity: await identityLine() })
  const tooLow = await signIn(account, url('tls', data.ports.tls12), 2)
  assert.equal(tooLow.signedIn, false, 'A TLS 1.2-only server must fail minimum 2')
  assert.ok(/minimum/i.test(tooLow.alert), `Unexpected refusal: ${tooLow.alert}`)
  await picture('tls12-minimum-refused')
  await note('tls12-minimum', { alert: tooLow.alert })
  await native('forget_trusted_certificate', { account })

  // 7. Sign in by domain only: SRV lists a direct TLS and a STARTTLS endpoint presenting the same certificate, and one Trust and retry completes.
  if (data.srv) {
    // An empty server field and no minimum.
    await expectRefusedWithReview('srv-first', await signIn(account, ''))
    const trusted = await trust(data.fingerprints.self, 'empty')
    assert.equal(trusted.signedIn, true, 'Trust and retry by domain must complete on the first retry')
    signedIn.self += 1
    await note('srv-trusted', { identity: await identityLine() })
    await native('forget_trusted_certificate', { account })
  }
  await writeFile(join(evidence, 'result.json'), JSON.stringify({ result: 'pass', account, signedIn, steps: steps.map(step => step.step) }, null, 2))
}
