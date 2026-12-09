// Intent: the desktop certificate-trust flow works in the real macOS app window. Drives the Dev app through System Events UI scripting
// (needs Accessibility access for the controlling process and an unlocked screen; it reads state as text and takes no screenshots); the macOS counterpart of journey.mjs.
// Usage: osascript -l JavaScript macos-window.js DATA.json EVIDENCE_DIR LOCALES_DIR   (LOCALES_DIR is apps/fluux/src/i18n/locales: labels match the English and French text, as the app follows the system language)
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
  const locales = ['en', 'fr'].map(code => JSON.parse(read(`${argv[2]}/${code}.json`)))
  // A label is every language's text for one locale key, lower-cased; a name given as a plain string matches itself.
  const L = key => locales.map(tree => key.split('.').reduce((node, part) => node && node[part], tree)).filter(Boolean).map(text => text.toLowerCase())
  const names = name => Array.isArray(name) ? name : [name.toLowerCase()]
  // Controls are matched on their whole label (or the label followed by punctuation or space, for rows that add a value), because
  // "Connect" is inside "Connection" and "Disconnect". Body text is matched by substring.
  const has = (text, name) => names(name).some(candidate => text.toLowerCase().includes(candidate))
  const isLabel = (text, name) => names(name).some(candidate => { const value = text.trim().toLowerCase(); return value.startsWith(candidate) && !/\p{L}/u.test(value.slice(candidate.length, candidate.length + 1)) })
  const named = (item, name) => [item.title, item.desc].some(text => isLabel(text, name))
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
  const button = name => waitFor(`button ${names(name)[0]}`, () => all().find(item => /Button|CheckBox|MenuItem/.test(item.role || '') && named(item, name)), 30)
  const press = name => { const item = button(name); try { item.el.actions.byName('AXPress').perform() } catch (e) { item.el.click() } sleep(0.7) }
  const hasButton = name => !!all().find(item => /Button/.test(item.role || '') && named(item, name))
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

  const T = {
    connect: L('login.connect'), advanced: L('login.advancedMode'), remember: L('login.rememberMe'), review: L('login.certificate.review'),
    trust: L('login.certificate.trust'), forget: L('login.certificate.forget'), trusted: L('login.certificate.trusted').concat(L('profile.tls.identity_pinned')),
    changed: L('login.certificate.changedTitle'), settings: L('sidebar.settings'), profile: L('settings.categories.profile'),
    connection: L('profile.connection'), logOut: L('menu.logOut'), disconnect: L('menu.disconnect'),
  }
  const server = name => fields().find(item => /server|serveur/i.test(label(item) + (attr(item.el, 'placeholderValue') || ''))) || fields()[1]

  // A login form: the first one is the launch screen; later ones come from Log out. "Remember me" stays off; the lab build's in-memory
  // secret store is what keeps the system keychain untouched.
  function signIn(address) {
    waitFor('login form', () => hasButton(T.connect), 30)
    type(fields()[0], account)
    type(all().find(item => attr(item.el, 'subrole') === 'AXSecureTextField'), data.password)
    const remember = all().find(item => /CheckBox/.test(item.role || '') && named(item, T.remember) && attr(item.el, 'subrole') !== 'AXSwitch')
    if (remember && Number(attr(remember.el, 'value')) === 1) { remember.el.actions.byName('AXPress').perform(); sleep(0.4) }
    const advanced = all().find(item => attr(item.el, 'subrole') === 'AXSwitch' && named(item, T.advanced))
    if (advanced && Number(attr(advanced.el, 'value')) !== 1) { advanced.el.actions.byName('AXPress').perform(); sleep(0.6) }
    type(waitFor('server field', () => server(), 10), address)
    press(T.connect)
  }
  const isSignedIn = () => all().some(item => /Button|RadioButton|CheckBox/.test(item.role || '') && named(item, T.settings))
  const outcome = () => waitFor('sign-in outcome', () => {
    if (isSignedIn() && !hasButton(T.connect)) return { signedIn: true }
    // The changed panel also offers Review certificate, so its title is read first.
    if (texts().some(text => has(text, T.changed))) return { signedIn: false, review: 'changed', alert: texts().join(' | ') }
    if (hasButton(T.review)) return { signedIn: false, review: 'untrusted', alert: texts().join(' | ') }
    return null
  }, 90)
  // Log out is an item of the account menu, and asks for confirmation.
  const logOut = () => {
    const menu = waitFor('account menu', () => all().find(item => /PopUpButton|MenuButton/.test(item.role || '')), 30)
    menu.el.actions.byName('AXPress').perform(); sleep(0.7)
    press(T.logOut)
    press(T.disconnect)
    waitFor('login form after Log out', () => hasButton(T.connect), 30)
  }
  const must2 = (result, signed, review, message) => must(result.signedIn === signed && result.review === review, message)

  // 1. Self-signed certificate: refused, reviewed, a one-digit-off fingerprint keeps Trust off, an empty field trusts and signs in.
  const selfAddress = `tls://127.0.0.1:${data.ports.self.tls}`
  signIn(selfAddress)
  let result = outcome()
  must2(result, false, 'untrusted', 'The self-signed server must be refused with a Review offer')
  shot('self-signed-refused'); log('refused', result)
  press(T.review)
  must(shown() === data.fingerprints.self, 'The review shows another certificate than the server serves')
  shot('review')
  const typedField = fields().find(item => /fingerprint|empreinte/i.test(label(item) + (attr(item.el, 'placeholderValue') || ''))) || fields()[fields().length - 1]
  const digits = data.fingerprints.self
  type(typedField, digits.slice(0, -1) + (digits.endsWith('0') ? '1' : '0'))
  must(attr(button(T.trust).el, 'enabled') === false, 'A fingerprint one digit off must keep Trust and retry disabled')
  shot('one-digit-off')
  type(typedField, '')
  must(attr(button(T.trust).el, 'enabled') !== false, 'An empty field must leave Trust and retry enabled')
  press(T.trust)
  result = outcome()
  must(result.signedIn, 'Trusting must sign in')
  signedIn.self = (signedIn.self || 0) + 1
  log('trusted', result)

  // Connection details, then Forget certificate in Profile.
  press(T.settings); press(T.profile); press(T.connection)
  const identity = waitFor('identity line', () => texts().find(text => has(text, T.trusted)), 20)
  shot('connection-details'); log('identity', { identity })
  se.keyCode(53)
  press(T.forget)
  waitFor('Forget certificate to disappear', () => !hasButton(T.forget), 20)
  shot('forgot-in-profile')

  // 2. After Forget the same server is refused again.
  se.keyCode(53); logOut()
  signIn(selfAddress)
  result = outcome()
  must2(result, false, 'untrusted', 'After Forget the server must be refused again')
  shot('refused-after-forget'); log('refused-after-forget', result)

  // 3. Trust again, then a different certificate at the trusted account's address: Certificate changed, both fingerprints, no sign-in, no reconnect.
  press(T.review); press(T.trust)
  result = outcome()
  must(result.signedIn, 'Trusting again must sign in')
  signedIn.self = (signedIn.self || 0) + 1
  logOut()
  signIn(`tls://127.0.0.1:${data.ports.changed.tls}`)
  result = outcome()
  must2(result, false, 'changed', 'A different certificate must read Certificate changed')
  const both = norm(texts().join(''))
  must(both.includes(data.fingerprints.self) && both.includes(data.fingerprints.changed), 'Certificate changed must show both fingerprints')
  shot('certificate-changed'); log('certificate-changed', result)
  sleep(8)
  must(!isSignedIn() && texts().some(text => has(text, T.changed)), 'The app must not sign in or reconnect after Certificate changed')
  press(T.forget)
  waitFor('Forget on the changed panel', () => !hasButton(T.forget), 20)
  shot('changed-forgotten')
  write(`${evidence}/result.json`, JSON.stringify({ result: 'pass', account, signedIn, note: 'macOS window run: refusal, review, one digit off, empty-field trust, identity line, Forget in Profile, refusal after Forget, certificate changed with both fingerprints and no reconnect, Forget on the panel' }, null, 2))
  return 'done'
}
