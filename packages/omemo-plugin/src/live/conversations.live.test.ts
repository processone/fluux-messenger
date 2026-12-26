import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { WebSocket, WebSocketServer } from 'ws'
import { parse } from 'ltx'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { liveMessagingFixture, loopbackWebSocket, unlockBurst, type LivePeer } from './messagingFixture'
import { desktopWindow } from './desktopWindow'
import { download, upload } from './conversationsFiles'

const ws = loopbackWebSocket(process.env.OMEMO_LIVE_WS)
const desktopUI = process.env.OMEMO_ANDROID === 'desktop'
const retirement = desktopUI || process.env.OMEMO_ANDROID === 'retirement'
const to = 'legacy@localhost'
const driver = fileURLToPath(new URL('./conversations.py', import.meta.url))

const drive = (...args: string[]) => promisify(execFile)('python3', [driver, ...args], {
  timeout: args[0] === 'reinstall' ? 180_000 : 120_000,
})

const deliveryIds = (stateRoot: string) => async (kind: string, user: string) => {
  const prefix = kind + ' ' + user + ' '
  const log = await readFile(join(stateRoot, 'delivery.ids'), 'utf8')
  return log.split('\n').filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length))
}

async function exchange(fluux: LivePeer, first: boolean, options: { archived?: string; replacement?: { previousPhone: number; stateRoot: string } } = {}) {
  const { archived, replacement } = options
  const body = 'Fluux' + randomUUID().replaceAll('-', '')
  const reply = 'Android' + randomUUID().replaceAll('-', '')
  const sent = await fluux.send({ to, body, inspectExchange: true })
  expect(sent.code).toBeUndefined()
  const { identities: all } = await fluux.trust(to)
  const identities = replacement ? all.filter(row => row.usedForEncryption) : all
  expect(identities).toHaveLength(1)
  expect(sent.outgoing).toMatchObject([{
    format: ['legacy'], hasClearContent: false,
    recipients: { legacy: [{ device: Number(identities[0].deviceId), keyExchange: first }] },
  }])

  // The Android driver reads the exact incoming bubble before typing its own nonce.
  await drive('reply', body, reply, ...(archived ? ['--archived', archived] : []))
  const incoming = () => fluux.incomingId({ from: to, body: reply })
  await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
  const id = (await incoming())!
  const observed = await fluux.observe({ id, body: reply, inspectExchange: true })
  expect(observed).toMatchObject({
    events: 1, delivered: 1, outgoing: 0,
    wire: [{ carbon: null, format: ['legacy'], hasClearContent: false }],
  })
  // A reinstalled phone can address its own previous installation while it is
  // still listed. The sender's local refusal applies only to Fluux's sends.
  const recipients = observed.wire[0].recipients.legacy
  expect(recipients).toContainEqual({ device: fluux.device, keyExchange: false })
  if (replacement && (retirement || recipients.length === 2)) {
    expect(recipients).toHaveLength(2)
    expect(replacement.previousPhone).not.toBe(fluux.device)
    expect(recipients).toContainEqual({ device: replacement.previousPhone, keyExchange: true })
  } else {
    expect(recipients).toHaveLength(1)
  }
  if (replacement) {
    await writeFile(join(replacement.stateRoot, 'reply-recipients'), recipients.length === 2 ? 'sender and previous phone' : 'sender only')
  }
  return identities[0]
}

it.runIf(ws && process.env.OMEMO_ANDROID === 'keychain-unlock')('resumes pending texts after keychain unlock without restarting', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  try {
    const sender = await fixture.connect('sender', 'desktop', ['omemo2', 'legacy'], { stateRoot, desktopOutbox: true })
    const android = await exchange(sender, true)
    const online = () => deliveryIds(stateRoot)('online', 'legacy')
    const before = await online()
    const prefix = 'Unlock' + randomBytes(4).toString('hex')
    const bodies = Array.from({ length: 8 }, (_, i) => prefix + i)
    const { ids, outgoing } = await unlockBurst(sender, to, bodies, async () => {
      expect(await online()).toEqual(before)
    })
    expect(outgoing).toMatchObject(bodies.map(() => ({
      format: ['legacy'], hasClearContent: false,
      recipients: { omemo2: [], legacy: [{ device: Number(android.deviceId) }] },
    })))
    await drive('check-burst', prefix, String(bodies.length))
    expect((await online()).slice(before.length)).toEqual(ids)
    // The chat is already open. Reply first so the next Fluux text cannot
    // be merged into the last numbered bubble by Conversations.
    const reply = 'Android' + randomUUID().replaceAll('-', '')
    await drive('send', reply)
    const incoming = () => sender.incomingId({ from: to, body: reply })
    await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
    expect(await sender.observe({ id: (await incoming())!, body: reply })).toMatchObject({
      delivered: 1, events: 1, wire: [{ format: ['legacy'], hasClearContent: false }],
    })
    const body = 'Fluux' + randomUUID().replaceAll('-', '')
    const last = await sender.send({ to, body })
    expect(last.outgoing).toMatchObject([{ format: ['legacy'], hasClearContent: false }])
    await drive('check-message', body)
    expect((await online()).slice(before.length)).toEqual([...ids, last.id])
  } finally { await fixture.close() }
}, 150_000)

it.runIf(ws && process.env.OMEMO_ANDROID === '1')('resumes OMEMO after restart and MAM catch-up in both directions', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  const connect = (manualArchive = false) => fixture.connect('sender', 'desktop', ['omemo2', 'legacy'], { stateRoot, manualArchive })
  try {
    const original = await connect()
    const android = await exchange(original, true)
    await original.logout()
    await drive('restart')
    const resumed = await connect()
    expect(resumed.device).toBe(original.device)
    expect(resumed.fingerprint === original.fingerprint).toBe(true)
    const peer = await exchange(resumed, false)
    expect(peer.deviceId).toBe(android.deviceId)
    expect(peer.fingerprint === android.fingerprint).toBe(true)

    const ids = deliveryIds(stateRoot)

    // Android catches up automatically on launch. Require the server to have seen
    // the same encrypted ID with no connected recipient and in a MAM result.
    await drive('stop')
    const body = 'Offline' + randomUUID().replaceAll('-', '')
    const sent = await resumed.send({ to, body, inspectExchange: true })
    expect(sent.id).toBeTruthy()
    expect(sent.outgoing).toMatchObject([{
      format: ['legacy'], hasClearContent: false,
      recipients: { legacy: [{ device: Number(android.deviceId), keyExchange: false }] },
    }])
    await expect.poll(() => ids('offline', 'legacy')).toContain(sent.id)
    await drive('recover', body)
    expect(await ids('mam', 'legacy')).toContain(sent.id)

    // Fluux uses an explicit MAM query so the test can replay the same page.
    await resumed.logout()
    const reply = 'Android' + randomUUID().replaceAll('-', '')
    await drive('send', reply)
    await expect.poll(() => ids('offline', 'sender')).toHaveLength(1)
    const [id] = await ids('offline', 'sender')
    expect(id).toBeTruthy()
    const recovered = await connect(true)
    expect(recovered.device).toBe(original.device)
    expect(recovered.fingerprint === original.fingerprint).toBe(true)
    await recovered.focus(to)
    const archived = { id, body: reply }
    const query = { peer: to, expected: [archived] }
    const result = await recovered.archive(query)
    expect(result.wire.filter(n => n === 1)).toEqual([1])
    expect(result.readable.filter(n => n === 1)).toEqual([1])
    expect(await ids('mam', 'sender')).toContain(id)
    const timeline = async () => (await recovered.timeline(query)).filter(n => n === 1)
    expect(await timeline()).toEqual([1])
    const replay = await recovered.archive(query)
    expect(replay.wire.filter(n => n === 1)).toEqual([1])
    expect(await timeline()).toEqual([1])

    const finalPeer = await exchange(recovered, false, { archived: body })
    expect(finalPeer.deviceId).toBe(android.deviceId)
    expect(finalPeer.fingerprint === android.fingerprint).toBe(true)
    expect(await timeline()).toEqual([1])
    expect(await recovered.observe(archived)).toMatchObject({ events: 0, wire: [] })
  } finally {
    await fixture.close()
  }
}, 500_000)

it.runIf(ws && process.env.OMEMO_ANDROID === 'files')('transfers encrypted files and captions live and via MAM', async () => {
  const root = process.env.OMEMO_LIVE_STATE
  if (!root) throw new Error('Missing disposable installation directory')
  const ids = deliveryIds(root)
  const fixture = liveMessagingFixture(ws!)
  const connect = () => fixture.connect('sender', 'desktop', ['omemo2', 'legacy'], { stateRoot: root, manualArchive: true })
  try {
    let fluux = await connect()
    const android = await exchange(fluux, true)
    // Use different source bytes for every transfer so a cached file cannot pass.
    for (const mode of ['online', 'offline']) {
      const offline = mode === 'offline'
      if (offline) await drive('stop')
      const { sent, original, body } = await upload(fluux)
      const protectedStanza = {
        format: ['legacy'], hasClearContent: false, hasClearAttachment: false,
        recipients: { legacy: [{ device: Number(android.deviceId), keyExchange: false }] },
      }
      expect(sent.outgoing).toMatchObject([protectedStanza, protectedStanza])
      const pair = [sent.id, sent.captionId]
      await expect.poll(async () => (await ids(mode, 'legacy')).slice(-2)).toEqual(pair)
      const digest = createHash('sha256').update(original).digest('hex')
      await drive('save-file', body, digest, ...(offline ? ['--offline'] : []))
      if (offline) expect(await ids('mam', 'legacy')).toEqual(expect.arrayContaining(pair))

      if (offline) await fluux.logout()
      const source = Buffer.from(randomBytes(16384).toString('hex'))
      const path = join(root, randomBytes(6).toString('hex') + '.txt')
      await writeFile(path, source)
      const caption = 'Android' + randomUUID().replaceAll('-', '')
      const cursor = (await ids(mode, 'sender')).length
      await drive('send-file', path, caption)
      const incoming = async () => (await ids(mode, 'sender')).slice(cursor)
      await expect.poll(incoming, { timeout: 15_000 }).toHaveLength(2)
      const [id, captionId] = await incoming()
      const query = { peer: to, expected: [{ id: captionId, body: caption }] }
      if (offline) {
        fluux = await connect()
        await fluux.focus(to)
        await fluux.archive(query)
        expect(await ids('mam', 'sender')).toEqual(expect.arrayContaining([id, captionId]))
      } else {
        await fluux.wait({ id: captionId, body: caption })
      }
      expect((await fluux.timeline(query)).filter(n => n === 1)).toEqual([1])
      await download(fluux, id, captionId, source)
    }
  } finally {
    await fixture.close()
  }
}, 500_000)

const desktopCrash = process.env.OMEMO_ANDROID === 'desktop-crash'
const interruptRetries = desktopCrash || process.env.OMEMO_ANDROID === 'desktop-retry'
it.runIf(ws && (interruptRetries || process.env.OMEMO_ANDROID === 'desktop-mam'))(
  desktopCrash ? 'restores the sealed desktop outbox across application and server crashes'
    : interruptRetries ? 'restores only the missing retries after another connection loss during desktop recovery'
    : 'restores only unconfirmed retries and keeps recovered desktop rows across two restarts', async () => {
    const root = process.env.OMEMO_LIVE_STATE
    if (!root) throw new Error('Missing disposable installation directory')
    const { phone, fingerprint } = await phoneIdentity()
    const ids = deliveryIds(root)
    const online = () => ids('online', 'legacy')
    const batch = { prefix: 'Desk' + randomBytes(4).toString('hex'), count: 8, accepted: 3 }
    let resumeAfter = 0
    let reconnects = 0
    let interrupt: 'burst' | 'retry' | undefined
    let acknowledgements = 0
    let heldQueries = 0
    const receipts: string[] = []
    const retryWrites: string[] = []
    let requestAck: (() => void) | undefined
    const writes: string[] = []
    const proxy = new WebSocketServer({ host: '127.0.0.1', port: 45285, handleProtocols: () => 'xmpp' })
    proxy.on('connection', socket => {
      if (resumeAfter) reconnects++
      const upstream = new WebSocket(ws!, 'xmpp')
      requestAck = () => upstream.send('<r xmlns="urn:xmpp:sm:3"/>')
      const pending: string[] = []
      let ready = false
      upstream.once('open', async () => {
        if (resumeAfter > Date.now()) await sleep(resumeAfter - Date.now())
        if (upstream.readyState !== WebSocket.OPEN) return
        ready = true
        pending.splice(0).forEach(frame => upstream.send(frame))
      })
      socket.on('error', () => upstream.terminate())
      upstream.on('error', () => socket.terminate())
      socket.on('close', () => upstream.terminate())
      upstream.on('close', () => socket.terminate())
      socket.on('message', data => {
        const frame = data.toString()
        // A retry also requests immediate MAM confirmation. Keep that
        // evidence unavailable until the fresh session, even on a fast server.
        if (interrupt === 'retry' && frame.startsWith('<iq') && parse(frame).getChild('query', 'urn:xmpp:mam:2')) {
          heldQueries++
          return
        }
        if (frame.startsWith('<message')) {
          const message = parse(frame)
          const origin = message.getChild('origin-id')?.attrs.id
          if (origin && message.getChild('encrypted')) {
            if (interrupt === 'burst') {
              writes.push(origin)
              if (writes.length > batch.accepted) return
            } else if (writes.includes(origin)) {
              retryWrites.push(origin)
              if (interrupt === 'retry' && retryWrites.length > 2) return
            }
          }
        }
        if (ready) upstream.send(frame)
        else pending.push(frame)
      })
      upstream.on('message', data => {
        const frame = data.toString()
        if (desktopCrash && frame.startsWith('<message')) {
          const receipt = parse(frame).getChild('received', 'urn:xmpp:receipts')?.attrs.id
          if (receipt) receipts.push(receipt)
        }
        if (interrupt && /^<a\s/.test(frame) && frame.includes('urn:xmpp:sm:3')) {
          acknowledgements++
          return
        }
        socket.send(frame)
      })
    })
    await once(proxy, 'listening')
    let ui: Awaited<ReturnType<typeof desktopWindow>> | undefined
    try {
      ui = await desktopWindow(root, { kind: 'recovery', phone, fingerprint })
      const device = await ui.wait('registered')
      const body = 'Fluux' + randomUUID().replaceAll('-', '')
      const reply = 'Android' + randomUUID().replaceAll('-', '')
      ui.proceed({ body })
      await ui.wait('original')
      await drive('reply', body, reply)
      ui.proceed({ reply })
      await ui.wait('verified')

      const start = (await online()).length
      const delivered = async () => (await online()).slice(start)
      async function expireStream() {
        expect(proxy.clients.size).toBe(1)
        const [socket] = proxy.clients
        const previous = reconnects
        const before = acknowledgements
        // Request a real acknowledgement and prove it was withheld.
        requestAck!()
        await expect.poll(() => acknowledgements).toBeGreaterThan(before)
        resumeAfter = Date.now() + 2500
        interrupt = undefined
        socket.terminate()
        await once(socket, 'close')
        await expect.poll(() => reconnects, { timeout: 15_000 }).toBeGreaterThan(previous)
      }
      interrupt = 'burst'
      ui.proceed(batch)
      await ui.wait('prefix')
      await expect.poll(delivered).toHaveLength(batch.accepted)
      ui.proceed()
      await ui.wait('written')
      const submitted = ui.messageIds()
      expect(new Set(submitted).size).toBe(batch.count)
      expect(submitted.every(Boolean)).toBe(true)
      const prefix = submitted.slice(0, batch.accepted)
      expect(await delivered()).toEqual(prefix)
      await expect.poll(() => writes).toEqual(submitted)
      if (desktopCrash) {
        // Kill before disconnection, unload or an expired-stream warning.
        await ui.crash()
        interrupt = undefined
        await sleep(2500)
      } else {
        await expireStream()
        ui.proceed()
        await ui.wait('done')
        expect(ui.messageIds()).toEqual(submitted)
      }

      const archived = async () => [...new Set((await ids('mam', 'sender')).filter(id => submitted.includes(id)))]
      const gap = desktopCrash ? 4 : undefined
      const durable = (accepted: number) => submitted.slice(0, accepted).filter((_, i) => i !== gap)
      const desktop = ui
      const restartForRetry = async (accepted: number) => {
        await desktop.restart()
        expect(await desktop.wait('registered')).toBe(device)
        desktop.proceed({ ...batch, accepted, fingerprint, gap })
        await desktop.wait('reconciled')
        expect(desktop.messageIds()).toEqual(submitted)
        expect(await delivered()).toEqual(submitted.slice(0, accepted))
        expect(await archived()).toEqual(durable(accepted))
      }
      await restartForRetry(batch.accepted)
      let confirmed = batch.accepted
      if (interruptRetries) {
        // Retry 1 completes. Retry 2 reaches ejabberd without confirmation.
        // Retry 3 is written locally but never reaches the server.
        ui.proceed()
        await ui.wait('retried')
        confirmed++
        await expect.poll(delivered).toEqual(submitted.slice(0, confirmed))
        if (desktopCrash) {
          await readFile(join(root, '.omemo-live-fixture'))
          await writeFile(join(root, 'delay.id'), submitted[4], { flag: 'wx' })
        }
        interrupt = 'retry'
        for (const index of [confirmed, confirmed + 1]) {
          ui.proceed({ inFlight: true })
          await ui.wait('submitted')
          expect(ui.messageIds()).toEqual(submitted)
          await expect.poll(() => retryWrites).toEqual(submitted.slice(batch.accepted, index + 1))
        }
        confirmed++
        await expect.poll(() => heldQueries).toBeGreaterThanOrEqual(2)
        expect(await delivered()).toEqual(submitted.slice(0, confirmed))
        if (desktopCrash) {
          await expect.poll(() => receipts, { timeout: 10_000 }).toContain(submitted[4])
          expect(await readFile(join(root, 'archive.pending'), 'utf8')).toBe(submitted[4])
          await drive('check-burst', batch.prefix, String(confirmed))
          await ui.crash()
          interrupt = undefined
          const pid = () => readFile(join(root, 'ready'), 'utf8')
          const previous = await pid()
          await writeFile(join(root, 'restart.request'), '', { flag: 'wx' })
          await expect.poll(async () => {
            const next = await pid().catch(() => '')
            return /^\d+$/.test(next) && next !== previous
          }, { timeout: 20_000 }).toBe(true)
          expect(await readFile(join(root, 'crashed.pid'), 'utf8')).toBe(previous)
        } else {
          await expireStream()
          ui.proceed({ disconnected: true })
          await ui.wait('done')
          expect(ui.messageIds()).toEqual(submitted)
          await drive('check-burst', batch.prefix, String(confirmed))
        }
        await restartForRetry(confirmed)
      }
      for (let i = confirmed; i < batch.count; i++) {
        ui.proceed()
        await ui.wait('retried')
        await expect.poll(delivered).toEqual(submitted.slice(0, i + 1))
      }
      ui.proceed()
      await ui.wait('done')
      expect(ui.messageIds()).toEqual(submitted)
      await drive('check-burst', batch.prefix, String(batch.count))

      await ui.restart()
      expect(await ui.wait('registered')).toBe(device)
      ui.proceed({ ...batch, fingerprint, recovered: true, gap })
      await ui.wait('done')
      expect(ui.messageIds()).toEqual(submitted)
      expect(await archived()).toEqual(durable(batch.count))
      expect(await delivered()).toEqual(submitted)
      const interrupted = interruptRetries ? submitted.slice(batch.accepted, confirmed + 1) : []
      expect(retryWrites).toEqual([...interrupted, ...submitted.slice(confirmed)])
      await drive('check-burst', batch.prefix, String(batch.count))
    } finally {
      proxy.close()
      for (const socket of proxy.clients) socket.terminate()
      await ui?.close()
    }
  }, interruptRetries ? 480_000 : 360_000)

// Hold actual MAM replies so both clients have to contend for the same
// account claim. The controller never supplies the recovery decision.
async function recoverTogether(desktop: LivePeer, tablet: LivePeer, phone: number, messages: Array<{ id: string; body: string }>) {
  const split = 5
  const readers = [desktop, tablet]
  await Promise.all(readers.map(peer => peer.recovery('hold')))
  const reading = (peer: LivePeer) => expect.poll(async () => (await peer.recovery('status')).reading).toBe(true)
  const waiting = (peer: LivePeer) => expect.poll(async () => (await peer.recovery('status')).conflicts).toBeGreaterThan(0)
  try {
    const [first, second, last] = await Promise.all([
      desktop.reconcile({ to, messages: messages.slice(0, split) }),
      (async () => {
        await reading(desktop)
        return tablet.reconcile({ to, messages })
      })(),
      (async () => {
        await waiting(tablet)
        expect((await tablet.recovery('status')).reading).toBe(false)
        await desktop.recovery('release')
        await reading(tablet)
        return desktop.reconcile({ to, messages })
      })(),
      (async () => {
        await waiting(desktop)
        await tablet.recovery('release')
      })(),
    ])
    const ids = messages.map(message => message.id)
    expect(first.archived).toEqual(ids.slice(0, 3))
    expect(first.retried).toEqual(ids.slice(3, split))
    expect(second.archived).toEqual(ids.slice(0, split))
    expect(second.retried).toEqual(ids.slice(split))
    for (const result of [first, second]) {
      expect(result.wireIds).toEqual(result.retried)
      expect(result.outgoing).toHaveLength(result.retried.length)
      for (const wire of result.outgoing) {
        expect(wire.hasClearContent).toBe(false)
        expect(wire.format).toContain('legacy')
        expect(wire.recipients.legacy).toContainEqual({ device: phone })
      }
    }
    expect(last).toEqual({ archived: ids, retried: [], wireIds: [], outgoing: [] })
    expect(await tablet.reconcile({ to, messages })).toEqual(last)
  } finally {
    await Promise.all(readers.map(peer => peer.recovery('release')))
  }
}

// Keep the worker, manager and pending write alive across stream expiry.
async function suspendRetry(peer: LivePeer) {
  await expect.poll(() => peer.recovery('status'), { timeout: 10_000 }).toMatchObject({ paused: true, deletes: 0 })
  const from = await peer.sentCursor()
  const previous = await peer.network('pause')
  const online = peer.reconnectAt(Date.now()).catch((error: unknown) => error)
  await expect.poll(async () => (await peer.network('status')).offline, { timeout: 5000 }).toBe(true)
  return {
    async reconnect() {
      await peer.network('resume')
      expect(await online).toEqual({ sameManager: true, observedDisconnect: true })
      expect((await peer.network('status')).sessions.slice(previous.sessions.length)).toEqual(['fresh'])
      expect((await peer.recovery('status')).paused).toBe(true)
    },
    async verifyNoWrites() {
      expect((await peer.recovery('status')).deletes).toBe(0)
      expect(await peer.sentSince({ from, to, allow: '' })).toBe(0)
    },
  }
}

// Explicit new requests must also wait for the final owner and then find the full batch.
type ArchiveGap = { id: string }

function completeBatch(messages: Array<{ id: string }>, archiveGap?: ArchiveGap) {
  return {
    archived: messages.map(m => m.id).filter(id => id !== archiveGap?.id),
    ...(archiveGap ? { confirmed: [archiveGap.id] } : {}),
    retried: [], wireIds: [], outgoing: [],
  }
}

async function finishWithReturningOwners(
  final: LivePeer, owners: LivePeer[], messages: Array<{ id: string; body: string }>, archiveGap?: ArchiveGap,
) {
  const baselines = await Promise.all(owners.map(peer => peer.recovery('status')))
  const [results] = await Promise.all([
    Promise.all(owners.map(peer => peer.reconcile(receiptRestart ? { to, recoverArchiveGap: true } : { to, messages, recoverArchiveGap: !!archiveGap }))),
    (async () => {
      await Promise.all(owners.map((peer, i) => expect.poll(async () =>
        (await peer.recovery('status')).conflicts, { timeout: 5000 }).toBeGreaterThan(baselines[i].conflicts)))
      expect(await final.recovery('status')).toMatchObject({ paused: true, deletes: 0 })
      await final.recovery('release')
    })(),
  ])
  for (const result of results) {
    expect(result).toEqual(completeBatch(messages, archiveGap))
  }
}

async function reconnectDuringTakeover(
  desktop: LivePeer, tablet: LivePeer, messages: Array<{ id: string; body: string }>, stopped: Promise<unknown>,
) {
  try {
    const suspended = await suspendRetry(tablet)
    await expect.poll(() => desktop.recovery('status'), { timeout: 10_000 }).toMatchObject({ paused: true })
    await suspended.reconnect()
    await tablet.recovery('release')
    expect(await stopped).toMatchObject({ message: expect.stringContaining('Recovery stream changed') })
    await suspended.verifyNoWrites()
    await finishWithReturningOwners(desktop, [tablet], messages)
  } finally {
    await Promise.all([tablet.network('resume'), desktop.recovery('release'), tablet.recovery('release')])
  }
}

async function restartDuringRecovery(
  fixture: ReturnType<typeof liveMessagingFixture>,
  stateRoot: string, sender: LivePeer, tablet: LivePeer, contact: LivePeer | undefined,
  messages: Array<{ id: string; body: string }>, stopped: Promise<unknown>,
) {
  const expectedPrefix = serverCrash ? [1, 2, 3, 4] : [1, 2, 3, 4, 5]
  const pid = () => readFile(join(stateRoot, 'ready'), 'utf8')
  const archive = async () => {
    const { wire, archiveIds } = await sender.archive(receiptRestart ? { peer: to } : { peer: to, expected: messages })
    expect(wire.filter(Boolean)).toEqual(expectedPrefix)
    const ids = archiveIds.filter((_, index) => wire[index])
    expect(ids.every(Boolean)).toBe(true)
    expect(new Set(ids).size).toBe(expectedPrefix.length)
    return ids
  }
  const freshSession = async (peer: LivePeer) => {
    const { sessions } = await peer.network('status')
    return () => expect.poll(async () => (await peer.network('status')).sessions.slice(sessions.length),
      { timeout: 20_000 }).toEqual(['fresh'])
  }
  await expect.poll(() => tablet.recovery('status')).toMatchObject({ paused: true, deletes: 0 })
  const before = await sender.claims()
  expect(before).toEqual([{ node: expect.stringMatching(/^urn:fluux:recovery:0:/), title: expect.stringMatching(/^fluux-1:/) }])
  if (serverCrash) {
    const gap = { peer: to, id: messages[4].id }
    expect(await readFile(join(stateRoot, 'archive.pending'), 'utf8')).toBe(gap.id)
    await expect.poll(() => tablet.deliveryReceipts(gap), { timeout: 10_000 }).toEqual(['direct'])
    await expect.poll(() => sender.deliveryReceipts(gap), { timeout: 10_000 }).toEqual(['received'])
  }
  const archived = await archive()
  await readFile(join(stateRoot, '.omemo-live-fixture'))
  const prior = await pid()
  expect(prior).toMatch(/^\d+$/)
  const from = await tablet.sentCursor()
  const desktopOnline = receiptRestart ? undefined : await freshSession(sender)
  const tabletOnline = receiptRestart ? undefined : await freshSession(tablet)
  const contactOnline = contact && await freshSession(contact)
  const reopen = async (previous: LivePeer, resource: string) => {
    const next = await fixture.connect('sender', resource, ['omemo2', 'legacy'], {
      stateRoot, manualArchive: true, rotationClock: Date.now(),
    })
    expect(next.device).toBe(previous.device)
    expect(next.fingerprint === previous.fingerprint).toBe(true)
    const cursor = await next.sentCursor()
    await expect(next.reconcile({ to, recoverArchiveGap: true, readFault: 'locked' }))
      .rejects.toThrow('Fixture keychain unavailable')
    await expect(next.reconcile({ to, recoverArchiveGap: true, readFault: 'truncated' }))
      .rejects.toThrow('Invalid encrypted outbox')
    expect(await next.sentSince({ from: cursor, to, allow: '' })).toBe(0)
    const restored = await next.outbox(to)
    expect(restored.map(row => row.id)).toEqual(messages.map(row => row.id))
    expect(restored.every((row, i) => row.body === messages[i].body)).toBe(true)
    return next
  }
  // Keep the old resource absent until the desktop has acquired the successor.
  if (receiptRestart) {
    await Promise.all([sender.crash(), tablet.crash()])
    expect(await stopped).toMatchObject({ message: expect.stringContaining('Peer worker exited') })
  } else {
    await tablet.network('pause')
  }
  try {
    await writeFile(join(stateRoot, 'restart.request'), '', { flag: 'wx' })
    await expect.poll(async () => {
      const current = await pid().catch(() => '')
      return /^\d+$/.test(current) && current !== prior
    }, { timeout: 20_000 }).toBe(true)
    if (serverCrash) expect(await readFile(join(stateRoot, 'crashed.pid'), 'utf8')).toBe(prior)
    if (receiptRestart) sender = await reopen(sender, 'desktop')
    await Promise.all([desktopOnline?.(), contactOnline?.()])
    expect(await sender.claims()).toEqual(before)
    expect(await archive()).toEqual(archived)
    // Conversations may still be backing off after losing the server.
    await expect.poll(async () => (await sender.network('status')).available.some(jid => jid.startsWith(to + '/')),
      { timeout: contact ? 10_000 : 100_000, interval: 500 }).toBe(true)

    // Only the assertions know the delayed ID. Each SDK instance must
    // locate it independently and correlate its own XEP-0184 evidence.
    const archiveGap = serverCrash ? { id: messages[4].id } : undefined
    const [result] = await Promise.all([
      sender.reconcile(receiptRestart
        ? { to, pauseAt: 6, recoverArchiveGap: true }
        : { to, messages, pauseBefore: messages[6].id, recoverArchiveGap: serverCrash }),
      (async () => {
        await expect.poll(() => sender.recovery('status'), { timeout: 10_000 })
          .toMatchObject({ paused: true, wins: 1, deletes: 0 })
        if (receiptRestart) {
          tablet = await reopen(tablet, 'tablet')
        } else {
          await tablet.network('resume')
          await tabletOnline?.()
          await tablet.recovery('release')
          expect(await stopped).toMatchObject({ message: expect.stringContaining('Recovery stream changed') })
          expect((await tablet.recovery('status')).deletes).toBe(0)
          expect(await tablet.sentSince({ from, to, allow: '' })).toBe(0)
        }
        await finishWithReturningOwners(sender, [tablet], messages, archiveGap)
      })(),
    ])
    if (receiptRestart) {
      expect(await sender.reconcile({ to, recoverArchiveGap: true })).toEqual(completeBatch(messages, archiveGap))
      await tablet.retireOutbox(to)
      await expect(tablet.outbox(to)).rejects.toThrow('Missing encrypted outbox')
      // Neither cold recovery may have been helped by a late receipt replay.
      const gap = { peer: to, id: messages[4].id }
      expect(await Promise.all([sender.deliveryReceipts(gap), tablet.deliveryReceipts(gap)])).toEqual([[], []])
    }
    expect(await sender.claims()).toEqual([])
    return { result, archiveGap, sender }
  } finally {
    if (!receiptRestart) await Promise.all([tablet.network('resume'), tablet.recovery('release'), sender.recovery('release')])
  }
}

async function competeForTakeover(
  peers: [LivePeer, LivePeer], tablet: LivePeer, messages: Array<{ id: string; body: string }>, stopped: Promise<unknown>,
  checkPrefix?: (count: number) => Promise<void>,
) {
  const status = () => Promise.all(peers.map(peer => peer.recovery('status')))
  await Promise.all(peers.map(peer => peer.recovery('race')))
  let displaced: LivePeer | undefined
  const attempts = peers.map(peer => peer.reconcile({ to, messages, pauseBefore: checkPrefix ? messages[6].id : undefined })
    .catch((error: unknown) => {
      if (peer !== displaced) throw error
      expect(error).toMatchObject({ message: expect.stringContaining(delayedReconnect ? 'Recovery stream changed' : 'Peer worker exited') })
      return undefined
    }))
  try {
    const coordinate = async () => {
      await expect.poll(async () => (await status()).every(s => s.conflicts > 0), { timeout: 5000 }).toBe(true)
      expect((await status()).some(s => s.successor || s.reading)).toBe(false)
      const suspendedTablet = delayedReconnect ? await suspendRetry(tablet) : undefined
      if (!suspendedTablet) {
        await tablet.crash()
        expect(await stopped).toMatchObject({ message: expect.stringContaining('Peer worker exited') })
      }

      // Both clients must independently discover the same orphan before either creates its child.
      await expect.poll(async () => (await status()).every(s => !!s.successor), { timeout: 10_000 }).toBe(true)
      const [a, b] = await status()
      expect(a.successor).toBe(b.successor)
      await Promise.all(peers.map(peer => peer.recovery('contend')))
      // Keep the winning claim visible until the loser has rediscovered it and backed off.
      await expect.poll(status, { timeout: 5000 }).toEqual(expect.arrayContaining([
        expect.objectContaining({ reading: true, waitingRoot: false, wins: 1, losses: 0, deletes: 0 }),
        expect.objectContaining({ reading: false, waitingRoot: true, wins: 0, losses: 1, deletes: 0 }),
      ]))
      const claims = await status()
      const winner = claims.findIndex(s => s.reading)
      const loser = 1 - winner
      if (checkPrefix) {
        const first = peers[winner]
        const remaining = peers[loser]
        await first.recovery('resume-archive')
        await expect.poll(() => first.recovery('status'), { timeout: 10_000 }).toMatchObject({ paused: true, deletes: 0 })
        await checkPrefix(6)
        expect((await remaining.recovery('status')).waitingRoot).toBe(true)
        displaced = first
        if (suspendedTablet) {
          const suspendedFirst = await suspendRetry(first)
          // Continue the losing request and hold 8 after it recovers 7.
          await remaining.recovery({ pauseBefore: messages[7].id })
          await expect.poll(() => remaining.recovery('status'), { timeout: 10_000 })
            .toMatchObject({ paused: true, wins: 1, deletes: 0 })
          await checkPrefix(7)
          await Promise.all([suspendedTablet.reconnect(), suspendedFirst.reconnect()])
          await Promise.all([tablet.recovery('release'), first.recovery('release')])
          expect(await stopped).toMatchObject({ message: expect.stringContaining('Recovery stream changed') })
          expect(await attempts[winner]).toBeUndefined()
          await Promise.all([suspendedTablet.verifyNoWrites(), suspendedFirst.verifyNoWrites()])
          await finishWithReturningOwners(remaining, [tablet, first], messages)
        } else {
          await first.crash()
          expect(await attempts[winner]).toBeUndefined()
          await remaining.recovery('release')
        }
        await attempts[loser]
        expect(await remaining.recovery('status')).toMatchObject({ wins: 1, deletes: 3 })
        return loser
      }
      await peers[winner].recovery('release')
      await attempts[winner]
      await peers[loser].recovery('release')
      await attempts[loser]
      const finished = await status()
      expect(finished[winner].deletes).toBe(2)
      expect(finished[loser]).toMatchObject({ wins: 0, losses: 1, deletes: 1 })
      return winner
    }
    const [results, finisher] = await Promise.all([Promise.all(attempts), coordinate()])
    if (!displaced) {
      expect(results[1 - finisher]).toEqual({ archived: messages.map(m => m.id), retried: [], wireIds: [], outgoing: [] })
    }
    return [results[finisher]!, displaced] as const
  } finally {
    if (delayedReconnect) {
      await Promise.all([tablet, ...peers].map(peer => peer.network('resume')))
      await tablet.recovery('release')
    }
    await Promise.all(peers.filter(peer => delayedReconnect || peer !== displaced).map(peer => peer.recovery('release')))
  }
}

const sdkContact = process.env.OMEMO_LIVE_CLAIMS === '1' && !process.env.OMEMO_ANDROID
function recoveryScenario() {
  if (!sdkContact) return process.env.OMEMO_ANDROID
  if (process.env.OMEMO_RECEIPT_RESTART === '1') return 'receipt-restart'
  if (process.env.OMEMO_SERVER_CRASH === '1') return 'server-crash'
  if (process.env.OMEMO_SERVER_RESTART === '1') return 'server-restart'
  if (process.env.OMEMO_CASCADING_RECONNECT === '1') return 'cascading-reconnect'
  if (process.env.OMEMO_CASCADING_CRASH === '1') return 'cascading-crash'
  if (process.env.OMEMO_COMPETING_TAKEOVER === '1') return 'competing-takeover'
  if (process.env.OMEMO_OWNER_RECONNECT === '1') return 'owner-reconnect'
  return 'owner-crash'
}
const scenario = recoveryScenario()
const receiptRestart = scenario === 'receipt-restart'
const serverCrash = receiptRestart || scenario === 'server-crash'
const serverRestart = serverCrash || scenario === 'server-restart'
const delayedReconnect = scenario === 'cascading-reconnect'
const cascadingCrash = delayedReconnect || scenario === 'cascading-crash'
const competingTakeover = cascadingCrash || scenario === 'competing-takeover'
const ownerReconnect = scenario === 'owner-reconnect'
const ownerLoss = serverRestart || competingTakeover || ownerReconnect || scenario === 'owner-crash'
const dualRecovery = ownerLoss || process.env.OMEMO_ANDROID === 'dual-recovery'
const reconcileBurst = dualRecovery || process.env.OMEMO_ANDROID === 'burst-mam'
const expiredBurst = reconcileBurst || process.env.OMEMO_ANDROID === 'burst-expiry'
it.runIf(ws && (expiredBurst || process.env.OMEMO_ANDROID === 'burst-loss'))(receiptRestart
  ? 'restores both installations and resolves the missing archive row after ejabberd dies'
  : serverCrash
  ? 'recovers after ejabberd dies with one delivered retry still pending in the archive'
  : serverRestart
  ? 'preserves the recovery claim and archived prefix across an ejabberd restart'
  : delayedReconnect
  ? 'rejects both stale retries when former owners reconnect during the final takeover'
  : cascadingCrash
  ? 'recovers the remaining suffix when the winning successor also crashes'
  : competingTakeover
  ? 'allows only one of two competing successors to resume an interrupted recovery'
  : ownerReconnect
  ? 'rejects a suspended retry when the former owner reconnects during takeover'
  : ownerLoss
  ? 'reclaims an interrupted recovery after the owner crashes and its stream expires'
  : dualRecovery
  ? 'serializes overlapping recovery from two independent Fluux devices'
  : reconcileBurst ? 'reconciles an expired encrypted burst through MAM and retries only missing sends'
  : expiredBurst ? 'reports unconfirmed encrypted sends when the interrupted stream expires'
  : 'resumes an encrypted burst after losing acknowledgements and later writes', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  try {
    let sender = await fixture.connect('sender', 'desktop', ['omemo2', 'legacy'], {
      stateRoot, manualArchive: true, rotationClock: Date.now(),
    })
    const contact = sdkContact ? await fixture.connect('legacy', 'phone', ['omemo2', 'legacy']) : undefined
    if (contact) {
      const body = 'Ready' + randomUUID()
      const initial = await sender.send({ to, body })
      await contact.wait({ id: initial.id!, body })
      const reply = await contact.send({ to: sender.jid, body })
      await sender.wait({ id: reply.id!, body })
      await sender.observe({ id: reply.id!, body })
    }
    const recipient = contact ? { deviceId: contact.device, fingerprint: contact.fingerprint } : await exchange(sender, true)
    const protocol = contact ? 'omemo2' : 'legacy'
    const target = contact ? { device: contact.device, jid: to } : { device: Number(recipient.deviceId) }
    await sender.decide({ peer: to, fingerprint: recipient.fingerprint, decision: 'verified' })
    const prefix = 'Loss' + randomBytes(4).toString('hex')
    const bodies = Array.from({ length: 8 }, (_, i) => prefix + i)
    // Only the crash fault uses a delayed storage hook. Observe the recipient
    // directly and independently check the outgoing archive after takeover.
    const androidOwnerLoss = ownerLoss && !contact
    const onlineIds = () => contact ? contact.receivedIds(sender.jid) : deliveryIds(stateRoot)('online', 'legacy')
    const start = androidOwnerLoss ? 0 : (await onlineIds()).length
    const observed = async () => (await onlineIds()).slice(start)
    const cutAfter = 3
    const pending = sender.burst({ to, bodies, cutAfter, persist: receiptRestart })
    const [sent] = await Promise.all([pending, (async () => {
      if (androidOwnerLoss) await drive('check-burst', prefix, String(cutAfter))
      else await expect.poll(observed, { timeout: 10_000 }).toHaveLength(cutAfter)
      await sender.network('cut')
    })()])
    expect(new Set(sent.ids).size).toBe(bodies.length)
    expect(sent.wireIds).toEqual(sent.ids)
    expect(sent.outgoing).toMatchObject(bodies.map(() => ({
      format: [protocol], hasClearContent: false,
      recipients: contact ? { omemo2: [target], legacy: [] } : { omemo2: [], legacy: [target] },
    })))
    if (!androidOwnerLoss) expect(await observed()).toEqual(sent.ids.slice(0, cutAfter))

    // No application resend. XEP-0198 must select only the missing suffix.
    if (expiredBurst) await sender.network('pause')
    const online = sender.reconnectAt(Date.now())
    if (expiredBurst) {
      try {
        await expect.poll(async () => (await sender.network('status')).offline).toBe(true)
        await new Promise(resolve => setTimeout(resolve, 2_500))
      } finally {
        await sender.network('resume')
      }
    }
    expect(await online).toEqual({ sameManager: true, observedDisconnect: true })
    const status = await sender.network('status')
    expect(status.sessions).toEqual([expiredBurst ? 'fresh' : 'resumed'])
    // The entire burst lost its acknowledgements, including the delivered prefix.
    expect(status.unconfirmed).toEqual(expiredBurst ? sent.ids : [])
    if (reconcileBurst) {
      const messages = status.unconfirmed.map((id, i) => ({ id, body: bodies[i] }))
      const prefixIds = sent.ids.slice(0, cutAfter)
      const missing = sent.ids.slice(cutAfter)
      // A retry can trigger a separate archive confirmation for its local
      // row. Every read must show a contiguous prefix. Delivery is measured
      // independently by the online log, never by counting MAM replays.
      const archiveLengths = async () => {
        const pages: string[][] = []
        for (const id of await deliveryIds(stateRoot)('mam', 'sender')) {
          if (!sent.ids.includes(id)) continue
          if (id === sent.ids[0]) pages.push([])
          const page = pages.at(-1)
          expect(id).toBe(sent.ids[page?.length ?? 0])
          page!.push(id)
        }
        return pages.map(page => page.length)
      }
      if (dualRecovery) {
        const tablet = await fixture.connect('sender', 'tablet', ['omemo2', 'legacy'], {
          stateRoot, manualArchive: true, rotationClock: serverRestart || ownerReconnect || delayedReconnect ? Date.now() : undefined,
        })
        expect(tablet.device).not.toBe(sender.device)
        expect(tablet.fingerprint === sender.fingerprint).toBe(false)
        await tablet.decide({ peer: to, fingerprint: recipient.fingerprint, decision: 'verified' })
        // Unsent text is unavailable in MAM. Model installations with
        // overlapping copies of the original ordered outbox.
        if (ownerLoss) {
          // A crash can strand a claim even before the first retry.
          const early = scenario === 'owner-crash' && sdkContact && process.env.OMEMO_CRASH_BEFORE_RETRY === '1'
          const split = early ? cutAfter : 5
          if (early) await tablet.recovery('hold')
          if (serverCrash) {
            await readFile(join(stateRoot, '.omemo-live-fixture'))
            await writeFile(join(stateRoot, 'delay.id'), sent.ids[4], { flag: 'wx' })
          }
          // Model a trusted pre-crash transfer from the actual desktop outbox.
          // No installation receives the driver's expected rows during recovery.
          if (receiptRestart) {
            await expect(tablet.importOutbox({ to, rows: await sender.outbox(to), loseResponse: true }))
              .rejects.toThrow('Fixture interrupted after outbox commit')
            expect((await tablet.outbox(to)).map(row => row.id)).toEqual(sent.ids)
          }
          const interrupted = tablet.reconcile(receiptRestart
            ? { to, pauseAt: split }
            : { to, messages, pauseBefore: sent.ids[split] })
          const stopped = interrupted.catch((error: unknown) => error)
          const checkPrefix = async (count: number) => {
            if (androidOwnerLoss) await drive('check-burst', prefix, String(count))
            else await expect.poll(observed, { timeout: 10_000 }).toEqual(sent.ids.slice(0, count))
          }
          if (early) {
            await expect.poll(async () => (await tablet.recovery('status')).reading, { timeout: 10_000 }).toBe(true)
          } else await checkPrefix(split)
          const laptop = competingTakeover
            ? await fixture.connect('sender', 'laptop', ['omemo2', 'legacy'], {
                stateRoot, manualArchive: true, rotationClock: delayedReconnect ? Date.now() : undefined,
              })
            : undefined
          if (laptop) {
            expect(new Set([sender.device, tablet.device, laptop.device]).size).toBe(3)
            expect(new Set([sender.fingerprint, tablet.fingerprint, laptop.fingerprint]).size).toBe(3)
            await laptop.decide({ peer: to, fingerprint: recipient.fingerprint, decision: 'verified' })
          }

          const restartedServer = serverRestart
            ? await restartDuringRecovery(fixture, stateRoot, sender, tablet, contact, messages, stopped) : undefined
          if (restartedServer) sender = restartedServer.sender
          const archiveGap = restartedServer?.archiveGap
          const [result, crashed] = restartedServer
            ? [restartedServer.result, undefined] as const
            : laptop
            ? await competeForTakeover([sender, laptop], tablet, messages, stopped, cascadingCrash ? checkPrefix : undefined)
            : await Promise.all([
                sender.reconcile({ to, messages, pauseBefore: ownerReconnect ? sent.ids[split + 1] : undefined }),
                (async () => {
                  await expect.poll(async () => (await sender.recovery('status')).conflicts, { timeout: 5000 }).toBeGreaterThan(0)
                  if (ownerReconnect) {
                    await reconnectDuringTakeover(sender, tablet, messages, stopped)
                    return undefined
                  }
                  await tablet.crash()
                  expect(await stopped).toMatchObject({ message: expect.stringContaining('Peer worker exited') })
                  return undefined
                })(),
              ])
          const recovered = cascadingCrash ? 6 : split
          expect(result.archived).toEqual(sent.ids.slice(0, recovered).filter(id => id !== archiveGap?.id))
          if (serverCrash) expect(result.confirmed).toEqual([sent.ids[4]])
          expect(result.retried).toEqual(sent.ids.slice(recovered))
          expect(result.wireIds).toEqual(result.retried)
          expect(result.outgoing).toMatchObject(result.retried.map(() => ({
            hasClearContent: false, format: expect.arrayContaining([protocol]),
            recipients: { [protocol]: expect.arrayContaining([target]) },
          })))
          const complete = completeBatch(messages, archiveGap)
          if (!serverRestart && !ownerReconnect && !delayedReconnect) {
            const restart = async (previous: LivePeer, resource: string) => {
              const restarted = await fixture.connect('sender', resource, ['omemo2', 'legacy'], { stateRoot, manualArchive: true })
              expect(restarted.device).toBe(previous.device)
              expect(restarted.fingerprint === previous.fingerprint).toBe(true)
              expect(await restarted.reconcile({ to, messages })).toEqual(complete)
              return restarted
            }
            if (crashed) {
              const restarted = await restart(crashed, crashed === sender ? 'desktop' : 'laptop')
              if (crashed === sender) sender = restarted
            }
            await restart(tablet, 'tablet')
          }
          expect(await sender.reconcile({ to, messages, recoverArchiveGap: !!archiveGap })).toEqual(complete)
        } else {
          await recoverTogether(sender, tablet, Number(recipient.deviceId), messages)
          const lengths = await archiveLengths()
          expect(lengths[0]).toBe(cutAfter)
          expect(lengths).toContain(5)
          expect(lengths.slice(-2)).toEqual([sent.ids.length, sent.ids.length])
        }
      } else {
        const recovery = await sender.reconcile({ to, messages })
        expect((await archiveLengths())[0]).toBe(cutAfter)
        expect(recovery.archived).toEqual(prefixIds)
        expect(recovery.retried).toEqual(missing)
        expect(recovery.wireIds).toEqual(missing)
        expect(recovery.outgoing).toMatchObject(missing.map(() => ({
          format: ['legacy'], hasClearContent: false,
          recipients: { omemo2: [], legacy: [{ device: Number(recipient.deviceId) }] },
        })))
        expect(await sender.reconcile({ to, messages })).toEqual({
          archived: sent.ids, retried: [], wireIds: [], outgoing: [],
        })
        expect((await archiveLengths()).at(-1)).toBe(sent.ids.length)
      }
    }
    const delivered = expiredBurst && !reconcileBurst ? sent.ids.slice(0, cutAfter) : sent.ids
    if (!androidOwnerLoss) await expect.poll(observed).toEqual(delivered)
    if (contact) {
      for (const [index, id] of delivered.entries()) {
        const sample = { id, body: bodies[index] }
        await contact.wait(sample)
        expect(await contact.observe(sample)).toMatchObject({
          delivered: 1, events: 1,
          wire: [{ format: expect.arrayContaining([protocol]), hasClearContent: false }],
        })
      }
    } else await drive('check-burst', prefix, String(delivered.length))

    const reply = 'Android' + randomUUID().replaceAll('-', '')
    if (contact) await contact.send({ to: sender.jid, body: reply })
    else await drive('send', reply)
    const incoming = () => sender.incomingId({ from: to, body: reply })
    await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
    expect(await sender.observe({ id: (await incoming())!, body: reply })).toMatchObject({
      delivered: 1, events: 1, wire: [{ format: [protocol], hasClearContent: false }],
    })
    const body = 'After' + randomUUID().replaceAll('-', '')
    const next = await sender.send({ to, body })
    expect(next.id).toBeTruthy()
    expect(next.outgoing).toHaveLength(1)
    expect(next.outgoing[0].hasClearContent).toBe(false)
    if (dualRecovery) {
      expect(next.outgoing[0].format).toContain(protocol)
      expect(next.outgoing[0].recipients[protocol]).toContainEqual(target)
    } else {
      expect(next.outgoing[0].format).toEqual(['legacy'])
      expect(next.outgoing[0].recipients.legacy).toEqual([{ device: Number(recipient.deviceId) }])
    }
    if (contact) await contact.wait({ id: next.id!, body })
    else await drive('check-message', body)
    if (!androidOwnerLoss) expect(await observed()).toEqual([...delivered, next.id])
    if (ownerLoss) {
      const expected = sent.ids.map((id, i) => ({ id, body: bodies[i] }))
      const history = await sender.archive(receiptRestart ? { peer: to } : { peer: to, expected })
      if (receiptRestart) {
        await sender.retireOutbox(to)
        await expect(sender.outbox(to)).rejects.toThrow('Missing encrypted outbox')
      }
      expect(history.wire.filter(Boolean)).toEqual(expected.map((_, i) => i + 1).filter(n => !serverCrash || n !== 5))
    }
  } finally {
    await fixture.close()
  }
}, ownerLoss && !sdkContact ? 480_000 : 240_000)

const concurrent = process.env.OMEMO_ANDROID === 'concurrent'
const partialSync = concurrent || process.env.OMEMO_ANDROID === 'partial-sync'
const reconnect = partialSync || process.env.OMEMO_ANDROID === 'reconnect'
it.runIf(ws && (reconnect || process.env.OMEMO_ANDROID === 'devices'))(concurrent
  ? 'shares discovery and delivers concurrent sends in order after recovery'
  : partialSync ? 'retries partial OMEMO discovery and delivers the pending message once'
  : reconnect ? 'reconciles missed device changes before the first send after reconnect'
  : 'routes to Conversations and Fluux as trust and device lists change', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  const connect = (user: string) => fixture.connect(user, 'desktop', ['omemo2', 'legacy'], {
    stateRoot, manualArchive: true, rotationClock: reconnect && user === 'sender' ? Date.now() : undefined,
  })
  try {
    let sender = await connect('sender')
    const android = await exchange(sender, true)
    const phone = Number(android.deviceId)
    await sender.decide({ peer: to, fingerprint: android.fingerprint, decision: 'verified' })
    const desktop = await connect('legacy')
    expect(new Set([phone, desktop.device, sender.device]).size).toBe(3)

    async function checkLists(present: boolean) {
      const modern = present ? [desktop.device] : []
      expect(await desktop.publication([phone, desktop.device])).toEqual({
        omemo2: { listed: modern, bundles: [false, present] },
        legacy: { listed: [phone, ...modern].sort(), bundles: [true, present] },
      })
    }

    async function checkTrust(decision: 'held' | 'verified' | 'untrusted', active = true) {
      const list = await sender.trust(to)
      expect(list.listUnavailable).toBe(false)
      const mobile = list.identities.find(row => row.fingerprint === android.fingerprint)
      expect(mobile?.trust).toBe('verified')
      expect(mobile?.usedForEncryption).toBe(true)
      const row = list.identities.find(identity => identity.fingerprint === desktop.fingerprint)
      expect(row).toBeDefined()
      expect(row?.inactiveSince !== undefined).toBe(!active)
      expect(row?.usedForEncryption).toBe(active && decision === 'verified')
      if (decision === 'held') expect(row?.notUsedReason).toBe('awaiting-decision')
      else expect(row?.trust).toBe(decision)
    }

    async function deliver(mixed: boolean) {
      const body = 'Mixed' + randomUUID().replaceAll('-', '')
      const sent = await sender.send({ to, body })
      expect(sent.code).toBeUndefined()
      expect(sent.id).toBeTruthy()
      expect(sent.outgoing).toMatchObject([{
        format: mixed ? ['omemo2', 'legacy'] : ['legacy'], hasClearContent: false,
        recipients: { omemo2: mixed ? [{ jid: to, device: desktop.device }] : [], legacy: [{ device: phone }] },
      }])
      const sample = { id: sent.id!, body }
      if (mixed) {
        await desktop.wait(sample)
        // The contact replies from Fluux. The phone should receive its legacy sent carbon
        // while the other account gets the OMEMO 2 copy of the same stanza.
        const response = 'Desktop' + randomUUID().replaceAll('-', '')
        const result = await desktop.send({ to: sender.jid, body: response })
        expect(result.code).toBeUndefined()
        expect(result.id).toBeTruthy()
        expect(result.outgoing).toMatchObject([{
          format: ['omemo2', 'legacy'], hasClearContent: false,
          recipients: { omemo2: [{ jid: sender.jid, device: sender.device }], legacy: [{ device: phone }] },
        }])
        const answer = { id: result.id!, body: response }
        await sender.wait(answer)
        expect(await sender.observe(answer)).toMatchObject({ events: 1, delivered: 1, outgoing: 0 })
        await drive('check-message', response)
      }
      const reply = 'Android' + randomUUID().replaceAll('-', '')
      await drive('reply', body, reply, '--in-chat')
      const incoming = () => sender.incomingId({ from: to, body: reply })
      await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
      expect(await sender.observe({ id: (await incoming())!, body: reply })).toMatchObject({
        delivered: 1, wire: [{ format: ['legacy'], hasClearContent: false }],
      })
      const seen = await desktop.observe(sample)
      expect(seen.wire).toHaveLength(1)
      if (mixed) expect(seen).toMatchObject({ events: 1, delivered: 1, outgoing: 0 })
      else expect(seen).toMatchObject({ delivered: 0, exposed: 0 })
    }

    const decide = (decision: 'verified' | 'untrusted') =>
      sender.decide({ peer: to, fingerprint: desktop.fingerprint, decision })
    async function restartSender() {
      const previous = sender
      await previous.logout()
      sender = await connect('sender')
      expect(sender.device).toBe(previous.device)
      expect(sender.fingerprint === previous.fingerprint).toBe(true)
    }

    await checkLists(true)
    await checkTrust('held')
    await deliver(false)
    await decide('verified')
    await checkTrust('verified')
    await deliver(true)

    if (reconnect) {
      const deliveries = deliveryIds(stateRoot)
      const onlineIds = () => deliveries('online', 'legacy')
      async function changeOffline(present: boolean, decision: 'verified' | 'untrusted') {
        const from = await sender.sentCursor()
        await sender.network('pause')
        const online = sender.reconnectAt(Date.now())
        try {
          await expect.poll(async () => (await sender.network('status')).offline).toBe(true)
          if (present) {
            const returned = await desktop.enable(true)
            expect(returned.fingerprint === desktop.fingerprint).toBe(true)
            expect(returned.device).toBe(desktop.device)
          } else await desktop.disable()
          await checkLists(present)
          await sender.network({ peer: to, hold: present ? 'omemo2' : 'legacy', failures: partialSync ? 2 : 0 })
        } finally {
          await sender.network('resume')
          expect(await online).toEqual({ sameManager: true, observedDisconnect: true })
        }

        // Send before any identity inspection could refresh the sender's view.
        const prefix = 'Burst' + randomBytes(4).toString('hex')
        const bodies = concurrent ? Array.from({ length: 8 }, (_, i) => prefix + i) : ['Reconnect' + randomUUID()]
        const start = (await onlineIds()).length
        const pending = sender.burst({ to, bodies })
        try {
          await expect.poll(async () => (await sender.network('status')).replies, { timeout: 8_000 }).toEqual(['legacy', 'omemo2'])
          expect(await sender.sentSince({ from, to, allow: '' })).toBe(0)
        } finally {
          await sender.network('release')
        }
        const sent = await pending
        const attempts = partialSync ? 3 : 1
        expect((await sender.network('status')).reads).toEqual({ omemo2: attempts, legacy: attempts })
        expect(new Set(sent.ids).size).toBe(bodies.length)
        expect(sent.wireIds).toEqual(sent.ids)
        expect(sent.outgoing).toMatchObject(bodies.map(() => ({
          format: ['legacy'], hasClearContent: false,
          recipients: { omemo2: [], legacy: [{ device: phone }] },
        })))
        if (concurrent) await drive('check-burst', prefix, String(bodies.length))
        else await drive('check-message', bodies[0])
        expect((await onlineIds()).slice(start)).toEqual(sent.ids)
        await checkTrust(decision, present)
      }
      await changeOffline(false, 'verified')
      await decide('untrusted')
      await changeOffline(true, 'untrusted')
      await deliver(false)
      return
    }

    for (const decision of ['verified', 'untrusted'] as const) {
      if (decision === 'untrusted') {
        await decide(decision)
        await checkTrust(decision)
        await deliver(false)
      }
      await desktop.disable()
      await checkLists(false)
      await checkTrust(decision, false)
      await deliver(false)
      await restartSender()
      const returned = await desktop.enable(true)
      expect(returned.fingerprint === desktop.fingerprint).toBe(true)
      expect(returned.device).toBe(desktop.device)
      await checkLists(true)
      await checkTrust(decision)
      await deliver(decision === 'verified')
    }
  } finally {
    await fixture.close()
  }
}, 500_000)

// Read the initial phone's public identity before opening the desktop. The
// replacement fingerprint comes directly from the independent installation.
async function phoneIdentity(restore?: import('@fluux/sdk').PEPItem) {
  const { XMPPClient } = await import('@fluux/sdk/core')
  const { pepAccessFor, readOwnDeviceLists } = await import('../devices')
  const client = new XMPPClient()
  try {
    await client.connect({ jid: to + '/observer', password: 'pw-legacy-1', server: ws!, skipDiscovery: true })
    const pep = pepAccessFor(client)
    const { NS_LEGACY_BUNDLES_PREFIX } = await import('../namespaces')
    const lists = await readOwnDeviceLists(pep, to, { withFingerprints: false })
    if (!lists.legacy.ok || lists.legacy.devices.length !== 1) throw new Error('Expected one phone')
    const node = NS_LEGACY_BUNDLES_PREFIX + lists.legacy.devices[0].id
    if (restore) await pep.publish(node, restore)
    const bundle = (await pep.query(to, node)).find(item => item.id === 'current')
    if (!bundle) throw new Error('Missing public phone bundle')
    const { legacy } = await readOwnDeviceLists(pep, to)
    if (!legacy.ok || legacy.devices.length !== 1 || !legacy.devices[0].fingerprint) {
      throw new Error('Expected one published Conversations identity')
    }
    return { phone: legacy.devices[0].id, fingerprint: legacy.devices[0].fingerprint, bundle }
  } finally {
    try { await client.disconnect({ invalidateFastToken: true }) } finally { client.destroy() }
  }
}

// Remove the one published device while the real desktop remains connected.
// Explicitly wait for the desktop's no-active-devices result before relisting.
async function withdrawAndReturn(original: Awaited<ReturnType<typeof phoneIdentity>>, replacement: LivePeer,
  confirmDeparture: () => Promise<void>) {
  const { XMPPClient } = await import('@fluux/sdk/core')
  const { pepAccessFor, readOwnDeviceLists, removeOwnDevices } = await import('../devices')
  const { addOwnDevice } = await import('../deviceLists')
  const { NS_LEGACY_BUNDLES_PREFIX } = await import('../namespaces')
  const client = new XMPPClient()
  try {
    await client.connect({ jid: to + '/publisher', password: 'pw-legacy-1', server: ws!, skipDiscovery: true })
    const pep = pepAccessFor(client)
    const result = await removeOwnDevices(pep, to, 'legacy', [original.phone], {
      fingerprint: replacement.fingerprint, otherVersion: false,
    })
    expect(result.removed).toEqual([original.phone])
    const lists = await readOwnDeviceLists(pep, to)
    for (const list of [lists.legacy, lists.omemo2]) {
      expect(list).toMatchObject({ ok: true, devices: [] })
    }
    await confirmDeparture()
    await pep.publish(NS_LEGACY_BUNDLES_PREFIX + original.phone, original.bundle)
    await addOwnDevice(pep, to, original.phone, 'legacy')
  } finally {
    try { await client.disconnect({ invalidateFastToken: true }) } finally { client.destroy() }
  }
}

// Send synthetic headline notifications from the disposable owner. This
// never publishes a list: the actual PEP nodes stay unchanged throughout.
async function replayListEvents(root: string, phone: number) {
  const { XMPPClient } = await import('@fluux/sdk/core')
  const { xml } = await import('@fluux/sdk/xmpp')
  const { NS_LEGACY_DEVICELIST, NS_LEGACY_OMEMO } = await import('../namespaces')
  const ids = deliveryIds(root)
  class Publisher extends XMPPClient {
    async notify(listed: boolean, delayed: boolean) {
      const id = 'list-event-' + randomUUID()
      const reads = async () => (await ids('list-read', 'sender')).length
      const before = await reads()
      const list = xml('list', { xmlns: NS_LEGACY_OMEMO }, ...(listed ? [xml('device', { id: String(phone) })] : []))
      const event = xml('event', { xmlns: 'http://jabber.org/protocol/pubsub#event' },
        xml('items', { node: NS_LEGACY_DEVICELIST }, xml('item', { id: 'current' }, list)))
      const delay = xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2020-01-01T00:00:00Z' })
      await this.sendStanza(xml('message', { type: 'headline', to: 'sender@localhost', id },
        event, ...(delayed ? [delay] : [])))
      await expect.poll(() => ids('list-event', 'sender'), { timeout: 10_000 }).toContain(id)
      if (!delayed) await expect.poll(reads, { timeout: 10_000 }).toBeGreaterThan(before)
    }
  }
  const client = new Publisher()
  try {
    await client.connect({ jid: to + '/events', password: 'pw-legacy-1', server: ws!, skipDiscovery: true })
    await client.notify(false, true)
    await client.notify(true, false)
    await client.notify(false, false)
    await client.notify(true, false)
    await client.notify(false, false)
  } finally {
    try { await client.disconnect({ invalidateFastToken: true }) } finally { client.destroy() }
  }
}

const notifications = process.env.OMEMO_ANDROID === 'notifications'
const withdrawal = process.env.OMEMO_ANDROID === 'withdrawal'
const persistent = notifications || withdrawal || process.env.OMEMO_ANDROID === 'persistence'
it.runIf(ws && (persistent || process.env.OMEMO_ANDROID === 'approval'))(notifications
  ? 'keeps the approved replacement through delayed and out-of-order device lists'
  : withdrawal ? 'holds the original Conversations identity after confirmed departure and republication'
  : persistent ? 'retains desktop replacement approval after process restart and original bundle return'
  : 'requires desktop approval of a replacement key at the same Conversations ID', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const original = await phoneIdentity()
  const fixture = liveMessagingFixture(ws!)
  const ui = await desktopWindow(stateRoot, { kind: 'approve', persistent, phone: original.phone, fingerprint: original.fingerprint })
  try {
    const device = await ui.wait('registered')
    const body = 'Fluux' + randomUUID().replaceAll('-', '')
    const reply = 'Android' + randomUUID().replaceAll('-', '')
    ui.proceed({ body })
    await ui.wait('original')
    await drive('reply', body, reply)
    ui.proceed({ reply })
    await ui.wait('verified')
    await drive('stop')
    const replacement = await fixture.connect('legacy', 'replacement', ['legacy'], {
      stateRoot, reuseDeviceId: original.phone, manualArchive: true,
    })
    expect(replacement.device).toBe(original.phone)
    expect(replacement.fingerprint === original.fingerprint).toBe(false)
    const sentToPhone = () => deliveryIds(stateRoot)('content', 'legacy')
    const before = await sentToPhone()
    expect(before.length).toBeGreaterThan(0)
    ui.proceed({ fingerprint: replacement.fingerprint, blocked: 'Pending' + randomUUID() })
    await ui.wait('pending')
    expect(await sentToPhone()).toEqual(before)

    const control = 'Android' + randomUUID().replaceAll('-', '')
    const exchangeApproved = async (count: number, phase: 'initial' | 'restart' | 'return') => {
      const approved = 'Approved' + randomUUID()
      ui.proceed({ body: approved, fingerprint: replacement.fingerprint })
      await ui.wait('sent')
      const incoming = () => replacement.incomingId({ from: 'sender@localhost', body: approved })
      await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
      const id = (await incoming())!
      expect(await replacement.observe({ id, body: approved, inspectExchange: true })).toMatchObject({
        delivered: 1, events: 1, wire: [{
          format: ['legacy'], hasClearContent: false,
          recipients: { legacy: [{ device: original.phone, ...(phase === 'initial' && { keyExchange: true }) }] },
        }],
      })
      expect(await sentToPhone()).toHaveLength(count + 1)
      if (phase === 'return') {
        // The SDK replacement has automatic catch-up disabled. Only the
        // returning Android client requests this new message from MAM.
        const archive = () => deliveryIds(stateRoot)('mam', 'legacy')
        expect(await archive()).not.toContain(id)
        await drive('recover', control)
        await expect.poll(archive, { timeout: 15_000 }).toContain(id)
        await drive('check-unreadable', control, approved)
      }
      const response = 'Replacement' + randomUUID()
      const result = await replacement.send({ to: 'sender@localhost', body: response })
      expect(result.outgoing).toMatchObject([{
        format: ['omemo2'], hasClearContent: false,
        recipients: { omemo2: [{ jid: 'sender@localhost', device }] },
      }])
      ui.proceed({ reply: response, checkVerified: notifications && phase === 'return' })
      await ui.wait('done')
    }
    await exchangeApproved(before.length, 'initial')
    if (!persistent) return

    await ui.restart()
    expect(await ui.wait('registered')).toBe(device)
    await exchangeApproved((await sentToPhone()).length, 'restart')

    if (withdrawal) {
      const cursor = await sentToPhone()
      await withdrawAndReturn(original, replacement, async () => {
        ui.proceed({ withdrawn: true, blocked: 'Departed' + randomUUID() })
        await ui.wait('departed')
        expect(await sentToPhone()).toEqual(cursor)
      })
      const returned = await phoneIdentity()
      expect(returned.phone).toBe(original.phone)
      expect(returned.fingerprint === original.fingerprint).toBe(true)
      await drive('recover', body)
      ui.proceed({ blocked: 'Returned' + randomUUID() })
      await ui.wait('held')
      expect((await phoneIdentity()).fingerprint === original.fingerprint).toBe(true)
      expect(await sentToPhone()).toEqual(cursor)
      return
    }

    // Put the original installation back online without withdrawing the ID.
    // Even when PEP advertises its old bundle, only the approved session may read the next send.
    await drive('recover', body)
    // Establish a readable control in the same chat, then force Android
    // to retrieve the challenge via MAM so delivery is independently observable.
    await drive('send', control)
    await drive('stop')
    const restored = await phoneIdentity(original.bundle)
    expect(restored.phone).toBe(original.phone)
    expect(restored.fingerprint === original.fingerprint).toBe(true)
    if (notifications) await replayListEvents(stateRoot, original.phone)
    await exchangeApproved((await sentToPhone()).length, 'return')
    expect((await phoneIdentity()).fingerprint === original.fingerprint).toBe(true)
  } finally {
    try { await ui.close() } finally { await fixture.close() }
  }
}, 450_000)

it.runIf(ws && process.env.OMEMO_ANDROID === 'reuse')('holds a new fingerprint at a verified Conversations ID until approval', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  const connect = () => fixture.connect('sender', 'desktop', ['legacy'], { stateRoot, manualArchive: true })
  try {
    let sender = await connect()
    const original = await exchange(sender, true)
    const device = Number(original.deviceId)
    const verify = (fingerprint: string) => sender.decide({ peer: to, fingerprint, decision: 'verified' })
    const originalTrust = () => sender.previousTrust({ jid: to, deviceId: String(device), fingerprint: original.fingerprint })
    await verify(original.fingerprint)
    expect(await originalTrust()).toBe('verified')
    await drive('stop')

    // Keep the legacy ID listed. A fresh installation replaces only its public bundle.
    const replacement = await fixture.connect('legacy', 'replacement', ['legacy'], {
      stateRoot, reuseDeviceId: device, manualArchive: true,
    })
    expect(replacement.device).toBe(device)
    expect(replacement.fingerprint === original.fingerprint).toBe(false)
    const current = async () => {
      const list = await sender.trust(to)
      expect(list.listUnavailable).toBe(false)
      const active = list.identities.filter(row => row.inactiveSince === undefined)
      expect(active).toHaveLength(1)
      expect(Number(active[0].deviceId)).toBe(device)
      expect(active[0].fingerprint === replacement.fingerprint).toBe(true)
      return active[0]
    }

    for (const restart of [false, true]) {
      if (restart) {
        const previous = sender
        await previous.logout()
        sender = await connect()
        expect(sender.fingerprint === previous.fingerprint).toBe(true)
      }
      // Exercise the send path before any explicit trust refresh or approval.
      const from = await sender.sentCursor()
      const blocked = await sender.send({ to, body: 'Pending' + randomUUID() })
      expect(blocked.code).toBeDefined()
      expect(blocked.id).toBeUndefined()
      expect(blocked.outgoing).toEqual([])
      expect(await sender.sentSince({ from, to, allow: '' })).toBe(0)
      expect(await current()).toMatchObject({ notUsedReason: 'awaiting-decision', usedForEncryption: false })
      expect(await originalTrust()).toBe('verified')
    }

    await verify(replacement.fingerprint)
    expect(await current()).toMatchObject({ trust: 'verified', usedForEncryption: true })
    const body = 'Approved' + randomUUID()
    const sent = await sender.send({ to, body, inspectExchange: true })
    expect(sent.code).toBeUndefined()
    expect(sent.outgoing).toMatchObject([{
      format: ['legacy'], hasClearContent: false,
      recipients: { legacy: [{ device, keyExchange: true }] },
    }])
    const sample = { id: sent.id!, body }
    await replacement.wait(sample)
    expect(await replacement.observe(sample)).toMatchObject({ delivered: 1, events: 1 })
    const reply = 'Replacement' + randomUUID()
    const response = await replacement.send({ to: sender.jid, body: reply })
    expect(response.outgoing).toMatchObject([{
      format: ['legacy'], hasClearContent: false, recipients: { legacy: [{ device: sender.device }] },
    }])
    await sender.wait({ id: response.id!, body: reply })
  } finally {
    await fixture.close()
  }
}, 180_000)

it.runIf(ws && (retirement || process.env.OMEMO_ANDROID === 'replacement'))(desktopUI
  ? 'removes the previous Conversations device through native Fluux Settings'
  : retirement ? 'removes a stale Conversations device from its own account'
  : 'holds a reinstalled Conversations identity until verified', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  const connect = () => fixture.connect('sender', 'desktop', ['omemo2', 'legacy'], { stateRoot, manualArchive: true })
  try {
    let sender = await connect()
    const original = await exchange(sender, true)
    const decide = (fingerprint: string, decision: 'verified' | 'untrusted') =>
      sender.decide({ peer: to, fingerprint, decision })
    const originalTrust = () => sender.previousTrust({
      jid: to, fingerprint: original.fingerprint, deviceId: String(original.deviceId),
    })
    await decide(original.fingerprint, 'verified')
    expect(await originalTrust()).toBe('verified')
    await drive('reinstall')

    const replacement = async () => {
      const list = await sender.trust(to)
      if (list.listUnavailable) return
      return list.identities.find(row => row.fingerprint !== original.fingerprint && row.inactiveSince === undefined)
    }
    await expect.poll(async () => (await replacement())?.notUsedReason, { timeout: 20_000 }).toBe('awaiting-decision')
    const next = (await replacement())!
    expect(next.usedForEncryption).toBe(false)
    expect(await originalTrust()).toBe('verified')

    // Uninstalling an app does not necessarily withdraw its key from PEP.
    // If still eligible, only the previous device may receive this message.
    const old = (await sender.trust(to)).identities.find(row => row.fingerprint === original.fingerprint)
    const probe = () => sender.send({ to, body: 'Pending' + randomUUID().replaceAll('-', '') })
    if (old?.usedForEncryption) {
      expect(next.deviceId).not.toBe(original.deviceId)
      expect((await probe()).outgoing).toMatchObject([{
        format: ['legacy'], hasClearContent: false,
        recipients: { legacy: [{ device: Number(original.deviceId) }] },
      }])
      await decide(original.fingerprint, 'untrusted')
    }
    async function expectBlocked() {
      const blocked = await probe()
      expect(blocked.code).toBeDefined()
      expect(blocked.id).toBeUndefined()
      expect(blocked.outgoing).toEqual([])
    }
    await expectBlocked()

    const previous = sender
    await previous.logout()
    sender = await connect()
    expect(sender.fingerprint === previous.fingerprint).toBe(true)
    const pending = await replacement()
    expect(pending?.fingerprint === next.fingerprint).toBe(true)
    expect(pending?.notUsedReason).toBe('awaiting-decision')
    expect(pending?.usedForEncryption).toBe(false)
    await expectBlocked()
    await decide(next.fingerprint, 'verified')
    const recovered = await exchange(sender, true, {
      replacement: { previousPhone: Number(original.deviceId), stateRoot },
    })
    expect(recovered.fingerprint === next.fingerprint).toBe(true)
    expect(recovered.deviceId).toBe(next.deviceId)
    expect(recovered.trust).toBe('verified')
    expect(await originalTrust()).toBe(old?.usedForEncryption ? 'untrusted' : 'verified')
    if (desktopUI) {
      await retireThroughSettings(sender, stateRoot, Number(original.deviceId), original.fingerprint, Number(recovered.deviceId))
    } else if (retirement) {
      const account = () => fixture.connect('legacy', 'manager', ['omemo2', 'legacy'], { stateRoot, manualArchive: true })
      await retirePhone(sender, account, Number(original.deviceId), original.fingerprint, Number(recovered.deviceId))
    }
  } finally {
    await fixture.close()
  }
}, 500_000)

async function retirePhone(sender: LivePeer, connect: () => Promise<LivePeer>, stale: number, fingerprint: string, phone: number) {
  let desktop = await connect()
  expect(desktop.jid).toBe(to)
  expect(new Set([stale, phone, desktop.device, sender.device]).size).toBe(4)
  const lists = async (before: boolean) => {
    const expected = before ? [desktop.device, phone, stale] : [desktop.device, phone]
    const published = await desktop.publication([phone, desktop.device])
    expect(published.omemo2.listed).toEqual([desktop.device])
    expect(published.legacy.listed).toEqual(expected.sort())
    expect(published.legacy.bundles).toEqual([true, true])
  }
  await lists(true)
  await sender.decide({ peer: to, fingerprint: desktop.fingerprint, decision: 'verified' })
  await desktop.retireLegacy({ deviceId: stale, fingerprint })

  for (const restart of [false, true]) {
    if (restart) {
      const previous = desktop
      await previous.logout()
      await drive('restart')
      desktop = await connect()
      expect(desktop.device).toBe(previous.device)
      expect(desktop.fingerprint === previous.fingerprint).toBe(true)
    }
    await lists(false)
    expect(await desktop.previousTrust({ jid: to, deviceId: String(stale), fingerprint })).toBe('untrusted')

    await checkSurvivors(sender, desktop.device, phone, restart, {
      respond: async ({ id, body }, response) => {
        await desktop.wait({ id, body })
        const sent = await desktop.send({ to: sender.jid, body: response })
        await sender.wait({ id: sent.id!, body: response })
        return sent.outgoing
      },
      carbon: async sample => {
        await desktop.wait(sample)
        expect(await desktop.observe(sample)).toMatchObject({ delivered: 1, outgoing: 1 })
      },
    })
    await lists(false)
  }
}

async function retireThroughSettings(sender: LivePeer, root: string, stale: number, fingerprint: string, phone: number) {
  const ui = await desktopWindow(root, { kind: 'remove', stale, fingerprint })
  try {
    const device = await ui.wait('registered')
    expect(new Set([stale, phone, device, sender.device]).size).toBe(4)
    const active = async () => {
      const list = await sender.trust(to)
      if (list.listUnavailable) throw new Error('Device lists unavailable')
      return list.identities.filter(row => row.inactiveSince === undefined)
    }
    const ids = async () => (await active()).map(row => Number(row.deviceId)).sort()
    await expect.poll(ids).toEqual([stale, phone, device].sort())
    const desktop = (await active()).find(row => Number(row.deviceId) === device)!
    await sender.decide({ peer: to, fingerprint: desktop.fingerprint, decision: 'verified' })
    ui.proceed()
    await ui.wait('removed')
    const respond = async ({ body }: { body: string }, response: string) => {
      ui.proceed({ body, response })
      await ui.wait('sent')
      const incoming = () => sender.incomingId({ from: to, body: response })
      await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
      const observed = await sender.observe({ id: (await incoming())!, body: response })
      expect(observed.delivered).toBe(1)
      return observed.wire
    }
    for (const restart of [false, true]) {
      if (restart) await drive('restart')
      await expect.poll(ids).toEqual([phone, device].sort())
      await checkSurvivors(sender, device, phone, restart, {
        respond,
        carbon: async ({ body }) => {
          ui.proceed({ reply: body })
          await ui.wait('synced')
        },
      })
      expect(await ids()).toEqual([phone, device].sort())
    }

    const taken = new Set([stale, phone, device, sender.device])
    let renumbered = randomInt(1, 0x80000000)
    while (taken.has(renumbered)) renumbered = randomInt(1, 0x80000000)
    for (const returnedId of [stale, renumbered]) {
      await republishPhone(stale, returnedId, fingerprint)
      const assertRefused = async () => {
        await expect.poll(ids).toEqual([returnedId, phone, device].sort())
        const returned = (await active()).find(row => Number(row.deviceId) === returnedId)!
        expect(returned.fingerprint === fingerprint).toBe(true)
        expect(returned.trust).toBe('untrusted')
        expect(returned.usedForEncryption).toBe(false)
      }
      await assertRefused()
      ui.proceed({ returnedId })
      await ui.wait('refused')
      await checkFluuxMessages(sender, device, phone, false, respond)
      await assertRefused()
    }
  } finally {
    await ui.close()
  }
}

// Publish the original public bundle and list entry without registering a fourth OMEMO device.
async function republishPhone(stale: number, returnedId: number, fingerprint: string) {
  const { XMPPClient } = await import('@fluux/sdk/core')
  const { pepAccessFor, readOwnDeviceLists } = await import('../devices')
  const { addOwnDevice, removeOwnDevices } = await import('../deviceLists')
  const { NS_LEGACY_BUNDLES_PREFIX } = await import('../namespaces')
  const client = new XMPPClient()
  try {
    await client.connect({ jid: to + '/relist', password: 'pw-legacy-1', server: ws!, skipDiscovery: true })
    const pep = pepAccessFor(client)
    const node = NS_LEGACY_BUNDLES_PREFIX + stale
    const bundle = (await pep.query(to, node)).find(item => item.id === 'current')
    if (!bundle) throw new Error('Missing previous Conversations bundle')
    if (returnedId !== stale) {
      const result = await removeOwnDevices(pep, to, 'legacy', [stale], { fingerprint, otherVersion: false })
      expect(result.removed).toEqual([stale])
    }
    await pep.publish(NS_LEGACY_BUNDLES_PREFIX + returnedId, bundle)
    await addOwnDevice(pep, to, returnedId, 'legacy')
    const { legacy } = await readOwnDeviceLists(pep, to)
    expect(legacy.ok && legacy.devices.some(d => d.id === returnedId && d.fingerprint === fingerprint)).toBe(true)
  } finally {
    try { await client.disconnect({ invalidateFastToken: true }) } finally { client.destroy() }
  }
}

type Respond = (sample: { id: string; body: string }, response: string) => Promise<Awaited<ReturnType<LivePeer['send']>>['outgoing']>

async function checkFluuxMessages(sender: LivePeer, device: number, phone: number, restart: boolean, respond: Respond) {
  // One protected message to both surviving installations.
  const body = 'Contact' + randomUUID().replaceAll('-', '')
  const contact = await sender.send({ to, body })
  expect(contact.outgoing).toMatchObject([{
    format: ['omemo2', 'legacy'], hasClearContent: false,
    recipients: { omemo2: [{ jid: to, device }], legacy: [{ device: phone }] },
  }])
  expect(contact.id).toBeTruthy()
  await drive('check-message', body, ...(restart ? ['--open'] : []))
  // Inspect the desktop's own legacy copy as well as the remote OMEMO 2 copy.
  const response = 'Desktop' + randomUUID().replaceAll('-', '')
  expect(await respond({ id: contact.id!, body }, response)).toMatchObject([{
    format: ['omemo2', 'legacy'], hasClearContent: false,
    recipients: { omemo2: [{ jid: sender.jid, device: sender.device }], legacy: [{ device: phone }] },
  }])
  await drive('check-message', response)
}

async function checkSurvivors(sender: LivePeer, device: number, phone: number, restart: boolean, desktop: {
  respond: Respond
  carbon(sample: { id: string; body: string }): Promise<void>
}) {
  await checkFluuxMessages(sender, device, phone, restart, desktop.respond)
  // Conversations uses one legacy recipient per target, including its own desktop.
  const reply = 'Android' + randomUUID().replaceAll('-', '')
  await drive('send', reply)
  const incoming = () => sender.incomingId({ from: to, body: reply })
  await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
  const sample = { id: (await incoming())!, body: reply }
  const observed = await sender.observe(sample)
  expect(observed).toMatchObject({
    delivered: 1, wire: [{ format: ['legacy'], hasClearContent: false }],
  })
  expect(observed.wire[0].recipients.legacy.map(key => key.device).sort()).toEqual([sender.device, device].sort())
  await desktop.carbon(sample)
}
