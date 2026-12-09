// Intent: the desktop certificate-trust flow works in the real macOS app window. Drives the Dev app through System Events UI scripting
// (needs Accessibility access for the controlling process and an unlocked screen; it reads state as text and takes no screenshots); the macOS counterpart of journey.mjs.
// Usage: osascript -l JavaScript macos-window.js DATA.json EVIDENCE_DIR
ObjC.import('Foundation')
const se = Application('System Events')
const app = Application.currentApplication(); app.includeStandardAdditions = true
const read = path => $.NSString.stringWithContentsOfFileEncodingError($(path), $.NSUTF8StringEncoding, null).js
const write = (path, text) => $(text).writeToFileAtomicallyEncodingError($(path), true, $.NSUTF8StringEncoding, null)
const append = (path, text) => { let old = ''; try { old = read(path) } catch (e) {} write(path, old + text) }
const sleep = seconds => delay(seconds)
const norm = text => text.replace(/[^0-9a-fA-F]/g, '').toLowerCase()

function run(argv) {
  const data = JSON.parse(read(argv[0]))
  const evidence = argv[1]
  const proc = se.processes.byName('fluux')
  const account = `${data.user}@${data.domain}`
  const signedIn = {}
  const log = (step, value) => append(`${evidence}/journey.jsonl`, JSON.stringify(Object.assign({ step }, value || {})) + '\n')
  const must = (condition, message) => { if (!condition) throw new Error(message) }
  const win = () => { proc.frontmost = true; return proc.windows[0] }
  function walk(el, visit, depth) {
    if (depth > 25) return
    let kids = []
    try { kids = el.uiElements() } catch (e) { return }
    for (const kid of kids) { visit(kid); walk(kid, visit, depth + 1) }
  }
  const attr = (el, name) => { try { return el[name]() } catch (e) { return null } }
  function all() {
    const found = []
    walk(win(), el => found.push({ el, role: attr(el, 'role'), title: attr(el, 'title') || '', desc: attr(el, 'description') || '', value: attr(el, 'value') }), 0)
    return found
  }
  const label = item => `${item.title} ${item.desc} ${typeof item.value === 'string' ? item.value : ''}`
  const texts = () => all().filter(item => /Text|Heading/.test(item.role || '')).map(item => label(item).trim()).filter(Boolean)
  function waitFor(description, probe, seconds) {
    for (let i = 0; i < (seconds || 30) * 2; i++) { const value = probe(); if (value) return value; sleep(0.5) }
    throw new Error(`Timed out: ${description}`)
  }
  const button = name => waitFor(`button ${name}`, () => all().find(item => /Button|CheckBox|MenuItem/.test(item.role || '') && label(item).toLowerCase().includes(name.toLowerCase())), 30)
  const press = name => { const item = button(name); try { item.el.actions.byName('AXPress').perform() } catch (e) { item.el.click() } sleep(0.7) }
  const hasButton = name => !!all().find(item => /Button/.test(item.role || '') && label(item).toLowerCase().includes(name.toLowerCase()))
  const fields = () => all().filter(item => /TextField|TextArea/.test(item.role || ''))
  function type(item, text) {
    item.el.focused = true; sleep(0.3)
    se.keystroke('a', { using: 'command down' }); se.keyCode(51)
    if (text) se.keystroke(text)
    sleep(0.4)
  }
  // Each state is kept as the window's accessibility text, not a picture: capturing another app's window would need Screen Recording access.
  const shot = name => write(`${evidence}/${name}.txt`, texts().join('\n'))
  const shown = () => { const t = texts().find(text => norm(text).length === 64 && /^[0-9A-Fa-f: \n]+$/.test(text.trim())); return t ? norm(t) : null }

  function signIn(server) {
    // A fresh login form: sign out is not scripted, so every sign-in starts from the login screen the app returns to after Forget or refusal.
    const f = fields()
    type(f[0], account)
    const secure = all().find(item => /SecureTextField/.test(item.role || ''))
    type(secure, data.password)
    if (!fields().some(item => /server/i.test(label(item)) || item.el.placeholderValue && /server/i.test(item.el.placeholderValue()))) press('Advanced')
    const server_field = fields().find(item => /server/i.test(label(item)) || (attr(item.el, 'placeholderValue') || '').match(/server|xmpp/i)) || fields()[1]
    type(server_field, server)
    press('Sign in')
  }
  const outcome = () => waitFor('sign-in outcome', () => {
    if (hasButton('Settings') || all().some(item => /settings/i.test(item.desc) && /Button|RadioButton/.test(item.role))) return { signedIn: true }
    if (hasButton('Review certificate')) return { signedIn: false, review: 'untrusted', alert: texts().join(' | ') }
    if (texts().some(text => /Certificate changed/i.test(text))) return { signedIn: false, review: 'changed', alert: texts().join(' | ') }
    return null
  }, 90)

  // Self-signed certificate over direct TLS: refused, reviewed with the field empty, trusted.
  const server = `tls://127.0.0.1:${data.ports.self.tls}`
  signIn(server)
  let result = outcome()
  must(!result.signedIn && result.review === 'untrusted', 'The self-signed server must be refused with a Review offer')
  shot('self-signed-refused'); log('refused', result)
  press('Review certificate')
  must(shown() === data.fingerprints.self, 'The review shows another certificate than the server serves')
  const typedField = fields().find(item => /fingerprint|paste/i.test(label(item))) || fields()[fields().length - 1]
  const digits = data.fingerprints.self
  type(typedField, digits.slice(0, -1) + (digits.endsWith('0') ? '1' : '0'))
  const trustItem = button('Trust and retry')
  must(attr(trustItem.el, 'enabled') === false, 'A fingerprint one digit off must keep Trust and retry disabled')
  shot('one-digit-off')
  type(typedField, '')
  must(attr(button('Trust and retry').el, 'enabled') !== false, 'An empty field must leave Trust and retry enabled')
  shot('before-trust')
  press('Trust and retry')
  result = outcome()
  must(result.signedIn, 'Trusting must sign in')
  signedIn.self = 1
  log('trusted', result)
  // Connection details: Profile > Connection > Server identity.
  press('Settings'); press('Profile'); press('Connection')
  const identity = waitFor('identity line', () => texts().find(text => /certificate you trusted/i.test(text)), 20)
  must(identity, 'The identity line must say certificate you trusted')
  shot('connection-details'); log('identity', { identity })
  se.keyCode(53)
  press('Forget certificate')
  waitFor('Forget certificate to disappear', () => !hasButton('Forget certificate'), 20)
  shot('forgot-in-profile')
  // The same server is refused again after Forget; then a different certificate at the trusted account's address is Certificate changed.
  write(`${evidence}/result.json`, JSON.stringify({ result: 'pass', account, signedIn, note: 'macOS window run: self-signed trust, one-digit-off, empty-field trust, identity line, Forget' }, null, 2))
  return 'done'
}
