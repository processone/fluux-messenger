// Intent: the desktop certificate-trust flow works in the real macOS app window. Drives the lab app through System Events UI scripting
// (needs Accessibility access for the controlling process and an unlocked screen; it reads state as text and takes no screenshots); the macOS counterpart of journey.mjs.
// Usage: osascript -l JavaScript macos-window.js DATA.json EVIDENCE_DIR LOCALES_DIR APP_BINARY APP_HOME
// LOCALES_DIR is apps/fluux/src/i18n/locales: labels match the English and French text, as the app follows the system language. The script
// starts APP_BINARY itself with APP_HOME as its home, once for every sign-in.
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
  const account = `${data.user}@${data.domain}`
  const [binary, home] = [argv[3], argv[4]]
  const records = `${home}/Library/Application Support/net.processone.fluux.startup-lab/trusted-certificates.json`
  const other = `${data.other}@${data.domain}`
  const signedIn = {}
  let reconnects = 0
  const log = (step, value) => append(`${evidence}/journey.jsonl`, JSON.stringify(Object.assign({ step }, value || {})) + '\n')
  const must = (condition, message) => { if (!condition) throw new Error(message) }
  const win = () => {
    const proc = se.applicationProcesses.whose({ unixId: Number(instance.pid) })[0]
    proc.frontmost = true
    return proc.windows[0]
  }
  const attr = (el, name) => { try { return el[name]() } catch (e) { return null } }
  // Batch Apple events so reading a large accessibility tree does not spend the driver's deadline on per-attribute round trips.
  function walk(el, found, depth) {
    if (depth > 25) return
    const kids = el.uiElements
    let roles
    try { roles = kids.role() } catch (e) { return }
    const batch = name => { try { return kids[name]() } catch (e) { return roles.map((_, index) => attr(el.uiElements[index], name)) } }
    if (!roles.length) return
    const titles = batch('title'), descriptions = batch('description'), values = batch('value')
    roles.forEach((role, index) => {
      const child = el.uiElements[index]
      found.push({ el: child, role, title: titles[index] || '', desc: descriptions[index] || '', value: values[index] })
      walk(child, found, depth + 1)
    })
  }
  function all() {
    const found = []
    try { walk(win(), found, 0) } catch (e) {}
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
  const REFUSAL = /Connection error:|handshake failed/
  const T = {
    jid: L('login.jidLabel'), connect: L('login.connect'), advanced: L('login.advancedMode'), remember: L('login.rememberMe'), review: L('login.certificate.review'),
    trust: L('login.certificate.trust'), forget: L('login.certificate.forgetKey'), trusted: L('profile.tls.identity_pinned'),
    changed: L('login.certificate.keyChangedTitle'), fingerprint: L('login.certificate.fingerprint'), saved: L('login.certificate.trustedKey'),
    sent: L('login.certificate.fingerprint'), settings: L('sidebar.settings'), profile: L('settings.categories.profile'),
    connection: L('profile.connection'), savedRow: [data.domain],
    noMinimum: L('connectionMinimum.none'), atLeast: L('connectionMinimum.atLeast'), belowMinimum: L('connectionMinimum.refusal.server.title'),
  }
  // A fingerprint can wrap between any two bytes, so the window may expose one field as several neighbouring texts. A field ends at
  // the first following text holding anything but hex digits, colons and spaces, and counts only as exactly 32 bytes.
  const fieldFrom = (list, at, value) => {
    for (let i = at + 1; i < list.length && /^[0-9A-Fa-f:\s]+$/.test(list[i]); i++) value += ` ${list[i]}`
    return /^\s*(?:[0-9A-Fa-f]{2}:\s*){31}[0-9A-Fa-f]{2}\s*$/.test(value) ? norm(value) : null
  }
  const fingerprintUnder = (list, name) => {
    const at = list.findIndex(text => names(name).includes(text.trim().toLowerCase()))
    return at < 0 ? null : fieldFrom(list, at, '')
  }
  // The Account row is one sentence, with the value after "SHA-256:".
  const fingerprintInRow = (list, sentence) => {
    const at = list.findIndex(text => has(text, sentence) && /SHA-256\s*:/.test(text))
    const rest = at < 0 ? undefined : list[at].split(/SHA-256\s*:/)[1]
    return rest === undefined ? null : fieldFrom(list, at, rest)
  }
  // A field is found by its own name, never by its position: a form that is still rendering can be missing one for a moment, and the
  // field then in its place would receive the text.
  const hinted = pattern => item => pattern.test(label(item) + (attr(item.el, 'placeholderValue') || ''))
  const accountField = () => fields().find(item => named(item, T.jid))
  const passwordField = () => fields().find(item => attr(item.el, 'subrole') === 'AXSecureTextField')
  const serverField = () => fields().find(hinted(/server|serveur/i))
  const typedField = () => fields().find(hinted(/fingerprint|empreinte/i))
  const awaited = (what, find) => waitFor(`${what} field`, find, 20)
  const shell = command => app.doShellScript(command)
  const quoted = value => `'${value.replace(/'/g, `'\\''`)}'`
  const appLog = () => { try { return shell(`cat ${quoted(`${home}/Library/Logs/net.processone.fluux/daily`)}/*.log`).split('\r') } catch (e) { return [] } }
  const logged = pattern => appLog().filter(line => pattern.test(line)).length
  const reloads = () => logged(/\[Auth\] Reconnecting on page reload/)
  const record = who => { try { return JSON.stringify(JSON.parse(read(records)).entries[who] || null) } catch (e) { return 'null' } }

  // The log marks attempts, not completed sign-ins. Include them in the expected count so verification still catches missing
  // server authentications.
  let instance = null
  function quit() {
    if (!instance) return
    shell(`kill ${instance.pid}; for i in $(seq 100); do kill -0 ${instance.pid} 2>/dev/null || break; sleep 0.1; done`)
    const extra = reloads() - instance.reloads
    if (extra && instance.server) { signedIn[instance.server] += extra; reconnects += extra; log('reload-reconnect', { server: instance.server, count: extra }) }
    instance = null
  }
  // A new instance is the macOS counterpart of the journey's fresh login screen.
  function launch() {
    quit()
    const pid = shell(`HOME=${quoted(home)} CFFIXED_USER_HOME=${quoted(home)} FLUUX_STARTUP_LAB_HOME=${quoted(home)} ${quoted(binary)} >>${quoted(`${evidence}/app-stdout.log`)} 2>&1 & echo $!`)
    instance = { pid, reloads: reloads(), server: null, started: Date.now() }
    waitFor('login form', () => hasButton(T.connect), 60)
  }
  // On older builds the first heartbeat could reload the page after a late sign-in. Let that finish before driving the next step.
  const countSignIn = name => {
    signedIn[name] = (signedIn[name] || 0) + 1
    instance.server = name
    if (Date.now() - instance.started < 165000) return
    sleep(15)
    waitFor('signed in after a reload', () => isSignedIn() && !hasButton(T.connect), 60)
  }

  function chooseMinimum(level) {
    const wanted = level ? L(`connectionMinimum.level${level}Option`) : T.noMinimum
    const typeAhead = level ? T.atLeast.map(text => text.replace('{{level}}', String(level))) : wanted
    const select = waitFor('minimum selector', () => all().find(item => /PopUpButton/.test(item.role || '')), 10).el
    const current = () => String(attr(select, 'value') || '').toLowerCase()
    if (wanted.includes(current())) return
    // The popup is outside WebKit's window tree. Type the level-name prefix to avoid sending the localized TLS suffix as keystrokes.
    const language = hasButton([T.connect[0]]) ? 0 : 1
    select.actions.byName('AXPress').perform(); sleep(0.7)
    se.keystroke(typeAhead[language]); sleep(0.3); se.keyCode(36); sleep(0.7)
    must(wanted.includes(current()), `The minimum selector reads ${current()}`)
  }

  function signIn(who, address, minimum) {
    launch()
    type(awaited('password', passwordField), data.password)
    const remember = all().find(item => /CheckBox/.test(item.role || '') && named(item, T.remember) && attr(item.el, 'subrole') !== 'AXSwitch')
    if (remember && Number(attr(remember.el, 'value')) === 1) { remember.el.actions.byName('AXPress').perform(); sleep(0.4) }
    const advanced = all().find(item => attr(item.el, 'subrole') === 'AXSwitch' && named(item, T.advanced))
    if (advanced && Number(attr(advanced.el, 'value')) !== 1) { advanced.el.actions.byName('AXPress').perform(); sleep(0.6) }
    // The form restores the remembered account and server after it appears, which can overwrite what was just typed.
    waitFor('typed account and server to stay', () => {
      const name = awaited('account', accountField)
      if (name.value !== who) type(name, who)
      const field = awaited('server', serverField)
      if (field.value !== address) type(field, address)
      sleep(1)
      return accountField()?.value === who && serverField()?.value === address
    }, 20)
    chooseMinimum(minimum || 0)
    instance.errors = logged(REFUSAL)
    press(T.connect)
    const result = outcome()
    // Both routes of a server present the same certificate, so only the log shows which address was reached.
    const reached = appLog().filter(line => /Proxy connection handling started/.test(line)).pop() || ''
    must(`${reached} `.includes(`server_input=${address} `), `The app did not connect to ${address}: ${reached}`)
    return result
  }
  const isSignedIn = () => all().some(item => /Button|RadioButton|CheckBox/.test(item.role || '') && named(item, T.settings))
  // A refusal is waited for in the app's log first, then read from the window once the review has had time to appear.
  function outcome() {
    const first = waitFor('sign-in outcome', () => {
      if (logged(REFUSAL) > instance.errors) return 'refused'
      return isSignedIn() && !hasButton(T.connect) ? 'signed-in' : null
    }, 60)
    if (first === 'signed-in') return { signedIn: true }
    sleep(3)
    must(!isSignedIn() && hasButton(T.connect), 'A refused sign-in must stay on the sign-in screen')
    const shown = texts()
    const review = shown.some(text => has(text, T.changed)) ? 'changed' : hasButton(T.review) ? 'untrusted' : null
    return { signedIn: false, review, alert: shown.join(' | ') }
  }

  const oneOff = digits => digits.slice(0, -1) + (digits.endsWith('0') ? '1' : '0')
  function trust(name, mode, picture) {
    press(T.review)
    must(fingerprintUnder(texts(), T.fingerprint) === data.fingerprints[name], 'The review shows a key different from the server’s SPKI')
    if (mode === 'typed') {
      type(awaited('fingerprint', typedField), oneOff(data.fingerprints[name]))
      must(attr(button(T.trust).el, 'enabled') === false, 'A fingerprint one digit off must keep Trust and retry disabled')
      shot(`${picture}-one-digit-off`)
      type(awaited('fingerprint', typedField), data.fingerprints[name])
    }
    must(attr(button(T.trust).el, 'enabled') !== false, `Trust and retry must be enabled with the field ${mode}`)
    shot(`${picture}-before-trust`)
    instance.errors = logged(REFUSAL)
    press(T.trust)
    const result = outcome()
    must(result.signedIn, `${picture}: trusting must sign in`)
    countSignIn(name)
  }

  // Connection details and the Account settings row of the signed-in account.
  function profile(picture) {
    press(T.settings); press(T.profile)
    const row = waitFor('Trusted certificate row', () => fingerprintInRow(texts(), T.savedRow), 20)
    shot(`${picture}-account`)
    press(T.connection)
    const identity = waitFor('identity line', () => texts().find(text => has(text, T.trusted)), 20)
    shot(`${picture}-connection-details`)
    se.keyCode(53)
    return { identity, row, level: texts().join(' | ') }
  }
  function forgetInProfile(picture) {
    press(T.forget)
    waitFor('Forget certificate to disappear', () => !hasButton(T.forget), 20)
    shot(`${picture}-forgotten`)
  }
  function refusedWithReview(label, result, review) {
    must(!result.signedIn && result.review === (review || 'untrusted'), `${label}: expected a refusal with Review, got ${JSON.stringify(result).slice(0, 300)}`)
    shot(`${label}-refused`); log(label, result)
  }
  const url = (route, port) => `${route}://127.0.0.1:${port}`

  // 1. Direct TLS and STARTTLS, typed and empty field: refused, reviewed, trusted, signed in as a pinned certificate, then forgotten.
  for (const [name, route, mode] of [['self', 'tls', 'typed'], ['self', 'tcp', 'typed'], ['self', 'tls', 'empty'], ['self', 'tcp', 'empty'], ['private', 'tcp', 'typed']]) {
    const step = `${name === 'self' ? 'self-signed' : name}-${route}-${mode}`
    const address = url(route, data.ports[name][route])
    refusedWithReview(`${step}-first`, signIn(account, address))
    trust(name, mode, step)
    must(record(account) !== 'null', 'The certificate was not saved after the fresh handshake')
    const seen = profile(step)
    must(seen.row === data.fingerprints[name], 'Account settings show another certificate')
    log(`${step}-trusted`, { identity: seen.identity })
    forgetInProfile(step)
    must(record(account) === 'null', 'Forget certificate left the record')
    refusedWithReview(`${step}-after-forget`, signIn(account, address))
  }

  // 2. Private-authority leaf over direct TLS, typed.
  const privateAddress = url('tls', data.ports.private.tls)
  refusedWithReview('private-first', signIn(account, privateAddress))
  trust('private', 'typed', 'private')
  log('private-trusted')
  const first = record(account)
  must(first !== 'null', 'The certificate was not saved')

  // 3. A second account on the same server is not trusted; trusting for it leaves the first account's record alone.
  refusedWithReview('other-account', signIn(other, privateAddress))
  must(record(account) === first && record(other) === 'null', 'A refused second account changed the records')
  trust('private', 'empty', 'other-account')
  must(record(account) === first && record(other) !== 'null', 'Trusting for the second account changed the first account record')
  must(profile('other-account').row === data.fingerprints.private, 'The second account\'s settings show another certificate')
  const kept = record(other)
  // The first account still signs in with no new review.
  must(signIn(account, privateAddress).signedIn, 'The first account must still be trusted')
  countSignIn('private')
  must(profile('first-account').row === data.fingerprints.private, 'The first account\'s settings show another certificate')
  must(record(account) === first, 'The first account record changed')
  log('other-account-trusted-separately')

  // FLM-1853: both routes accept a fresh certificate with the same key and keep the saved record.
  for (const route of ['tls', 'tcp']) {
    must(signIn(account, url(route, data.ports.renewed[route])).signedIn, `${route}: valid same-key renewal should not prompt`)
    countSignIn('renewed')
    must(record(account) === first, 'A same-key renewal rewrote the pin')
    log(`same-key-renewal-${route}`, { identity: profile(`renewal-${route}`).identity })
  }

  // 4. A different certificate where the trusted one was: Certificate changed, both fingerprints, no sign-in and no automatic retry.
  const changed = signIn(account, url('tls', data.ports.changed.tls))
  must(!changed.signedIn && changed.review === 'changed', 'A different key must read Server key changed')
  const panel = texts()
  must(fingerprintUnder(panel, T.saved) === data.fingerprints.private && fingerprintUnder(panel, T.sent) === data.fingerprints.changed,
    'Certificate changed must show the trusted and the sent fingerprint under their labels')
  shot('certificate-changed'); log('certificate-changed', changed)
  // One line per connection: a reconnect to the same server reuses the listener, so "Starting proxy" would not show it.
  const connections = () => logged(/Proxy connection handling started/)
  const attempts = connections()
  must(attempts > 0, 'The app log shows no connection')
  sleep(8)
  must(!isSignedIn() && texts().some(text => has(text, T.changed)) && connections() === attempts, 'The app must not sign in or reconnect after Server key changed')
  press(T.forget)
  waitFor('Forget on the changed panel', () => !hasButton(T.forget), 20)
  shot('changed-forgotten')
  must(record(account) === 'null' && record(other) === kept, 'Forget must remove only this account\'s record')

  // 5. Refusals that must offer no review: a certificate for another name, and an expired one.
  for (const name of ['wrongName', 'expired']) {
    const refused = signIn(account, url('tls', data.ports[name]))
    must(!refused.signedIn && refused.review === null, `${name}: refused with no Review offer`)
    shot(`${name}-refused`); log(name, refused)
  }

  // 6. A trusted certificate meets minimum 2 on TLS 1.3 and fails it on a TLS 1.2-only server presenting the same certificate.
  refusedWithReview('minimum-first', signIn(account, url('tls', data.ports.self.tls), 2))
  trust('self', 'empty', 'minimum-2')
  const atTwo = profile('minimum-2')
  log('minimum-2-signed-in', { identity: atTwo.identity })
  const tooLow = signIn(account, url('tls', data.ports.tls12), 2)
  must(!tooLow.signedIn && has(tooLow.alert, T.belowMinimum), `A TLS 1.2-only server must fail minimum 2: ${tooLow.alert.slice(0, 300)}`)
  shot('tls12-minimum-refused'); log('tls12-minimum', tooLow)
  quit()
  write(`${evidence}/app.log`, appLog().join('\n'))
  write(`${evidence}/result.json`, JSON.stringify({ result: 'pass', account, signedIn, reconnects }, null, 2))
  return 'done'
}
