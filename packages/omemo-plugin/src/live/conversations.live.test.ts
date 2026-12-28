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
import { MamPageReplay } from './mamPageReplay'
import { desktopWindow, type MixedBacklog } from './desktopWindow'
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
const recoveryKeys = scenario === 'burst-keys'
const reconcileBurst = recoveryKeys || dualRecovery || process.env.OMEMO_ANDROID === 'burst-mam'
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
  : recoveryKeys ? 'keeps encrypted retries pending across a changed, refused or missing Conversations key'
  : reconcileBurst ? 'reconciles an expired encrypted burst through MAM and retries only missing sends'
  : expiredBurst ? 'reports unconfirmed encrypted sends when the interrupted stream expires'
  : 'resumes an encrypted burst after losing acknowledgements and later writes', async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  try {
    const openSender = () => fixture.connect('sender', 'desktop', ['omemo2', 'legacy'], {
      stateRoot, manualArchive: true, rotationClock: Date.now(), opportunistic: recoveryKeys,
    })
    let sender = await openSender()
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
    const pending = sender.burst({ to, bodies, cutAfter, persist: receiptRestart || recoveryKeys })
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
      if (recoveryKeys) {
        await drive('check-burst', prefix, String(cutAfter))
        await drive('stop')
        const device = Number(recipient.deviceId)
        const replacement = await fixture.connect('legacy', 'replacement', ['legacy'], {
          stateRoot, reuseDeviceId: device, manualArchive: true,
        })
        await checkRecoveryKeys(sender, openSender, replacement, device, recipient.fingerprint, messages, cutAfter, observed)
        return
      }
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
async function checkRecoveryKeys(
  sender: LivePeer, openSender: () => Promise<LivePeer>, replacement: LivePeer,
  device: number, originalFingerprint: string, messages: { id: string; body: string }[],
  cutAfter: number, observed: () => Promise<string[]>,
) {
  const ids = messages.map(message => message.id)
  const prefixIds = ids.slice(0, cutAfter)
  const missing = ids.slice(cutAfter)
  expect(replacement.device).toBe(device)
  expect(replacement.fingerprint === originalFingerprint).toBe(false)
  const restart = async () => {
    const previous = sender
    await previous.logout()
    sender = await openSender()
    expect(sender.device).toBe(previous.device)
    expect(sender.fingerprint === previous.fingerprint).toBe(true)
  }
  const blocked = async (reason: 'awaiting-decision' | 'distrusted' | 'missing') => {
    // Reconcile before any explicit trust refresh. The outbox alone
    // supplies the original IDs and bodies, including on cold start.
    const from = await sender.sentCursor()
    await expect(sender.reconcile({ to })).rejects.toThrow(reason === 'missing'
      ? 'omemo-no-reachable-devices' : 'omemo-no-trusted-devices')
    expect(await sender.sentSince({ from, to, allow: '' })).toBe(0)
    expect(await observed()).toEqual(prefixIds)
    expect(await sender.outbox(to)).toEqual(messages)
    const { identities, listUnavailable } = await sender.trust(to)
    expect(listUnavailable).toBe(false)
    expect(identities).toHaveLength(1)
    expect(identities[0].fingerprint === replacement.fingerprint).toBe(true)
    expect(identities[0]).toMatchObject({ deviceId: device, usedForEncryption: false,
      ...(reason === 'missing' ? { trust: 'verified' } : { notUsedReason: reason }) })
    expect(await sender.previousTrust({ jid: to, deviceId: String(device), fingerprint: originalFingerprint })).toBe('verified')
  }
  await blocked('awaiting-decision')
  await restart()
  await blocked('awaiting-decision')
  await sender.decide({ peer: to, fingerprint: replacement.fingerprint, decision: 'untrusted' })
  await restart()
  await blocked('distrusted')
  await sender.decide({ peer: to, fingerprint: replacement.fingerprint, decision: 'verified' })
  // Leave the ID listed but remove the verified bundle before its
  // first session. The old session at the same ID cannot substitute.
  await withMissingPhoneBundle(device, async () => {
    await restart()
    await blocked('missing')
  })
  const recovered = await sender.reconcile({ to })
  expect(recovered).toMatchObject({ archived: prefixIds, retried: missing, wireIds: missing,
    outgoing: missing.map(() => ({ format: ['legacy'], hasClearContent: false,
      recipients: { legacy: [{ device }], omemo2: [] } })) })
  await expect.poll(observed).toEqual(ids)
  for (const sample of messages.slice(cutAfter)) {
    await replacement.wait(sample)
    expect(await replacement.observe(sample)).toMatchObject({ events: 1, delivered: 1,
      wire: [{ format: ['legacy'], hasClearContent: false }] })
  }
  await restart()
  expect(await sender.reconcile({ to })).toEqual({ archived: ids, retried: [], wireIds: [], outgoing: [] })
  expect(await replacement.receivedIds(sender.jid)).toEqual(missing)
  expect(await observed()).toEqual(ids)
}

async function withMissingPhoneBundle(device: number, check: () => Promise<void>) {
  const { XMPPClient } = await import('@fluux/sdk/core')
  const { xml } = await import('@xmpp/client')
  const { NS_LEGACY_BUNDLES_PREFIX } = await import('../namespaces')
  const { pepAccessFor } = await import('../devices')
  const node = NS_LEGACY_BUNDLES_PREFIX + device
  class Publisher extends XMPPClient {
    retractBundle() {
      return this.sendIQ(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: 'http://jabber.org/protocol/pubsub' },
        xml('retract', { node }, xml('item', { id: 'current' })))))
    }
  }
  const client = new Publisher()
  try {
    await client.connect({ jid: to + '/publisher', password: 'pw-legacy-1', server: ws!, skipDiscovery: true })
    const pep = pepAccessFor(client)
    const bundle = (await pep.query(to, node)).find(item => item.id === 'current')
    if (!bundle) throw new Error('Missing replacement bundle')
    await client.retractBundle()
    try {
      expect(await pep.query(to, node)).toHaveLength(0)
      await check()
    } finally { await pep.publish(node, bundle) }
  } finally {
    try { await client.disconnect({ invalidateFastToken: true }) } finally { client.destroy() }
  }
}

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

const rotationPeer = process.env.OMEMO_ROTATION_PEER ??
  (process.env.OMEMO_ANDROID === 'legacy-rotation' ? 'Conversations' : undefined)

it.runIf(ws && rotationPeer)(`qualifies legacy signed-prekey replacement against ${rotationPeer}`, async () => {
  const stateRoot = process.env.OMEMO_LIVE_STATE
  if (!stateRoot) throw new Error('Missing disposable installation directory')
  const fixture = liveMessagingFixture(ws!)
  const connect = (name: string) => fixture.connect('sender', name, ['legacy'], {
    stateRoot, manualArchive: true, legacyRotation: true,
  })
  let external: ReturnType<typeof import('./rotationDriver').startPeer> | undefined
  const nonce = () => (external ? 'Peer' : 'Android') + randomBytes(16).toString('hex')
  try {
    const stable = await connect('stable')
    let delayed = await connect('delayed')
    let expired = await connect('expired')
    const fresh = await connect('fresh')
    const peers = [stable, delayed, expired, fresh]
    const bundle = (peer: LivePeer) => stable.bundle({ owner: peer.jid, device: peer.device, version: 'legacy' })
    const modern = (peer: LivePeer) => stable.bundle({ owner: peer.jid, device: peer.device, version: 'omemo2' })
    const before = new Map<number, { pool: number[]; modern: Awaited<ReturnType<typeof modern>> }>()
    for (const peer of peers) {
      const initial = await bundle(peer)
      expect(initial).toMatchObject({ item: 'current', signed: 1 })
      expect(new Set(initial.preKeys).size).toBe(100)
      const independent = await modern(peer)
      expect(independent.preKeys).toHaveLength(100)
      before.set(peer.device, { pool: initial.preKeys, modern: independent })
    }
    const overlap = 28 * 86_400_000
    async function rotate(peer: LivePeer) {
      const current = await bundle(peer)
      await peer.legacyRotation('rotate')
      const next = await bundle(peer)
      expect(next).toMatchObject({ item: 'current', signed: 2, preKeys: current.preKeys })
      expect((await modern(peer)).preKeys).toEqual(before.get(peer.device)!.modern.preKeys)
      expect(next.signedDigest).not.toBe(current.signedDigest)
    }
    await rotate(fresh)
    if (rotationPeer !== 'Conversations') {
      const { startPeer } = await import('./rotationDriver')
      external = startPeer(rotationPeer!, stateRoot)
      await external.command('ready')
    }
    const contact = async () => (await stable.trust(to)).identities
    await expect.poll(contact, { timeout: 20_000 }).toMatchObject([{ fingerprint: expect.stringMatching(/.+/) }])
    const [{ deviceId, fingerprint }] = await contact()
    const device = Number(deviceId)
    const verify = async (peer: LivePeer) => {
      expect((await peer.trust(to)).identities).toMatchObject([{ fingerprint, trust: 'verified' }])
    }
    for (const peer of peers) {
      await expect.poll(async () => (await peer.trust(to)).identities, { timeout: 10_000 })
        .toMatchObject([{ fingerprint }])
      await peer.decide({ peer: to, fingerprint, decision: 'verified' })
      await verify(peer)
    }
    const first = nonce()
    try {
      if (external) await external.command(first)
      else await drive('send-first', first)
      await expect.poll(() => readFile(join(stateRoot, 'legacy.held')).then(() => true, () => false),
        { timeout: 15_000 }).toBe(true)
      async function restart(peer: LivePeer, name: string, elapsed: number) {
        await rotate(peer)
        const published = await bundle(peer)
        await peer.logout()
        const reopened = await connect(name)
        expect(reopened).toMatchObject({ device: peer.device, fingerprint: peer.fingerprint })
        expect(await bundle(reopened)).toEqual(published)
        await verify(reopened)
        expect(await reopened.legacyRotation(elapsed)).toMatchObject({
          retained: elapsed < overlap, sessionWrites: 0, preKeys: published.preKeys,
        })
        return reopened
      }
      delayed = await restart(delayed, 'delayed', overlap - 1)
      expired = await restart(expired, 'expired', overlap)
      // Let the server's one-second stream resume window close on both old resources.
      await sleep(1200)
    } finally {
      await writeFile(join(stateRoot, 'legacy.release'), '')
    }
    await expect.poll(() => stable.incomingId({ from: to, body: first }), { timeout: 15_000 }).toBeTruthy()
    const id = (await stable.incomingId({ from: to, body: first }))!
    const { decodeLegacyKeyExchange } = await import(new URL('../../../omemo/src/legacy/wire.ts', import.meta.url).href)
    for (const peer of [stable, delayed, fresh, expired]) {
      await expect.poll(() => peer.receivedIds(to), { timeout: 15_000 }).toEqual([id])
      const observation = await peer.observe({ id, body: first, inspectExchange: true })
      expect(observation.wire).toMatchObject([{ format: ['legacy'], hasClearContent: false }])
      const encoded = await peer.legacyExchange({ id, device: peer.device })
      const { spkId, pkId } = decodeLegacyKeyExchange(Buffer.from(encoded, 'base64'))
      expect(spkId).toBe(peer === fresh ? 2 : 1)
      const { pool, modern: originalModern } = before.get(peer.device)!
      expect((await modern(peer)).preKeys).toEqual(originalModern.preKeys)
      expect(pool).toContain(pkId)
      const status = await peer.legacyRotation('status')
      if (peer === expired) {
        expect(observation).toMatchObject({ delivered: 0, exposed: 0 })
        expect(status).toEqual({ retained: false, sessionWrites: 0, preKeys: pool })
      } else {
        expect(observation).toMatchObject({ delivered: 1, events: 1 })
        expect(status.preKeys).not.toContain(pkId)
        expect(new Set(status.preKeys).size).toBe(100)
        expect(status.preKeys).toEqual(expect.arrayContaining(pool.filter(key => key !== pkId)))
        await expect.poll(async () => (await bundle(peer)).preKeys, { timeout: 10_000 }).toEqual(status.preKeys)
      }
      await verify(peer)
    }
    await expired.logout()
    await sleep(1200)
    async function roundTrip(peer: LivePeer) {
      const body = 'Fluux' + randomBytes(16).toString('hex')
      const sent = await peer.send({ to, body, inspectExchange: true })
      expect(sent.code).toBeUndefined()
      expect(sent.outgoing).toMatchObject([{ format: ['legacy'], hasClearContent: false }])
      expect(sent.outgoing[0].recipients.legacy).toContainEqual({ device, keyExchange: false })
      const reply = nonce()
      if (external) await external.command(body, reply)
      else await drive('reply', body, reply, '--in-chat')
      const incoming = () => peer.incomingId({ from: to, body: reply })
      await expect.poll(incoming, { timeout: 15_000 }).toBeTruthy()
      const seen = await peer.observe({ id: (await incoming())!, body: reply, inspectExchange: true })
      expect(seen).toMatchObject({ delivered: 1, events: 1, wire: [{ format: ['legacy'], hasClearContent: false }] })
      expect(seen.wire[0].recipients.legacy).toContainEqual({ device: peer.device, keyExchange: false })
      await verify(peer)
    }
    await roundTrip(stable)
    await rotate(stable)
    await verify(stable)
    for (const peer of [stable, delayed, fresh]) {
      expect((await peer.legacyRotation(overlap)).retained).toBe(false)
      expect((await bundle(peer)).signed).toBe(3)
      await roundTrip(peer)
    }
  } finally {
    external?.close()
    await fixture.close()
  }
}, 300_000)

const overlap = process.env.OMEMO_ANDROID === 'mixed-mam-overlap'
const paged = process.env.OMEMO_ANDROID === 'mixed-mam-pages'
const mamResume = process.env.OMEMO_ANDROID === 'mixed-mam-resume'
const mamReconnect = mamResume || process.env.OMEMO_ANDROID === 'mixed-mam-reconnect'
const disjointLive = (mamReconnect && !mamResume) || process.env.OMEMO_ANDROID === 'mixed-mam-disjoint-live'
const disjoint = mamReconnect || disjointLive || process.env.OMEMO_ANDROID === 'mixed-mam-disjoint'
const inside = process.env.OMEMO_ANDROID === 'mixed-mam-inside'
const automatic = disjoint || inside || process.env.OMEMO_ANDROID === 'mixed-mam-auto'
const mixedLive = automatic || paged || overlap || process.env.OMEMO_ANDROID === 'mixed-mam-live'
const saveFailure = process.env.OMEMO_ANDROID === 'mixed-mam-save-failure'
const mixedMam = saveFailure || mixedLive || process.env.OMEMO_ANDROID === 'mixed-mam'
const rotationMam = process.env.OMEMO_ANDROID === 'desktop-rotation-mam'
it.runIf(ws && (mixedMam || rotationMam || process.env.OMEMO_ANDROID === 'desktop-rotation'))(
  saveFailure ? 'recovers an aborted desktop save from the advanced OMEMO session after a cold restart' :
  mamResume ? 'resumes an incomplete encrypted archive page on the same XEP-0198 stream' :
  mamReconnect ? 'reconnects in place and resumes two encrypted gaps after losing the stream mid-page' :
  disjointLive ? 'preserves direct encrypted deliveries across another crash during multi-gap recovery' :
  disjoint ? 'recovers two disjoint encrypted gaps after a crash on the second gap' :
  inside ? 'automatically recovers an internal gap below saved encrypted messages after restart' :
  automatic ? 'automatically discovers and resumes a legacy archive gap after a crash mid-page' :
  paged ? 'recovers a missing legacy message after duplicate reversed MAM pages and an interrupted cursor' :
  overlap ? 'deduplicates saved MAM and live rows during an overlapping recovery query' :
  mixedLive ? 'preserves new live messages across a second crash during mixed MAM recovery' :
  mixedMam ? 'recovers mixed deferred MAM rows in order after killing the desktop' :
  rotationMam ? 'opens only retained legacy starts from MAM after a native unlock' : 'recovers a published legacy rotation via macOS Settings after a desktop crash', async () => {
    const root = process.env.OMEMO_LIVE_STATE!
    const { phone, fingerprint } = await phoneIdentity()
    const proxy = new WebSocketServer({ host: '127.0.0.1', port: 45285, handleProtocols: () => 'xmpp' })
    type Publication = { id: number; digest: string; identity: string; preKeys: number[] }
    const published: Publication[] = []
    const messages: { outgoing: boolean; sid: number; rid: number; exchange: boolean }[] = []
    const digest = (value: string) => createHash('sha256').update(value).digest('hex')
    const bundles = new Map<number, string>()
    const backlog = new Set<string>()
    const forwardedIds: string[] = []
    let suppressReplay = false
    let liveIds: string[] | undefined
    const pagination = paged || automatic ? new MamPageReplay() : undefined
    let replaying = false
    let heldLive: string | undefined
    const replayOrder: string[] = []
    let delayedId = ''
    const archiveFrames: string[] = []
    let withheld = false
    const plaintext = new Set<string>()
    let exposed = false
    let desktop = 0
    function observe(frame: string, outgoing: boolean) {
      for (const body of plaintext) if (frame.includes(body)) exposed = true
      if (!frame.startsWith('<message')) return
      const stanza = parse(frame)
      const encrypted = stanza.getChild('encrypted', 'eu.siacs.conversations.axolotl')
      if (!encrypted?.getChild('payload')) return
      if (!outgoing && liveIds) liveIds.push(stanza.attrs.id)
      const header = encrypted.getChild('header')!
      const key = header.getChildren('key').find(k => Number(k.attrs.rid) === (outgoing ? phone : desktop))
      if (key) messages.push({ outgoing, sid: Number(header.attrs.sid), rid: Number(key.attrs.rid),
        exchange: ['true', '1'].includes(key.attrs.prekey) })
    }
    let reconnectAfter = 0
    let freshBindings = 0
    let streamId: string | undefined
    let resumeRequested = false
    let resumedStream = false
    proxy.on('connection', socket => {
      const replacement = reconnectAfter > 0
      if (mamResume && !replacement) streamId = undefined
      const upstream = new WebSocket(ws!, 'xmpp')
      const queue: string[] = []
      const attempts = new Map<string, typeof published[number]>()
      let ready = false
      upstream.once('open', async () => {
        if (replacement && reconnectAfter > Date.now()) await sleep(reconnectAfter - Date.now())
        if (upstream.readyState !== WebSocket.OPEN) return
        ready = true
        queue.splice(0).forEach(frame => upstream.send(frame))
      })
      for (const [source, target] of [[socket, upstream], [upstream, socket]]) {
        source.on('error', () => target.terminate())
        source.on('close', () => target.terminate())
      }
      socket.on('message', data => {
        const raw = data.toString()
        if (replacement && mamResume && raw.startsWith('<resume ')) {
          const resume = parse(raw)
          resumeRequested = !!streamId && resume.attrs.previd === streamId && resume.attrs.xmlns === 'urn:xmpp:sm:3'
        }
        const frame = pagination?.request(raw) ?? raw
        observe(frame, true)
        if (frame.startsWith('<iq') && frame.includes('signedPreKeyPublic')) {
          const iq = parse(frame)
          const bundle = iq.getChild('pubsub')?.getChild('publish')?.getChild('item')?.getChild('bundle')
          const key = bundle?.getChild('signedPreKeyPublic')
          if (mixedMam && key) bundles.set(Number(key.attrs.signedPreKeyId), bundle!.toString())
          if (key) attempts.set(iq.attrs.id, { id: Number(key.attrs.signedPreKeyId),
            digest: digest(key.getText()), identity: digest(bundle!.getChildText('identityKey')!),
            preKeys: bundle!.getChild('prekeys')!.getChildren('preKeyPublic').map(item => Number(item.attrs.preKeyId)) })
        }
        if (ready && upstream.readyState === WebSocket.OPEN) upstream.send(frame)
        else queue.push(frame)
      })
      upstream.on('message', data => {
        const frame = data.toString()
        if (mamResume && !replacement && frame.startsWith('<enabled ')) {
          const enabled = parse(frame)
          if (enabled.attrs.xmlns === 'urn:xmpp:sm:3' && ['true', '1'].includes(enabled.attrs.resume)) {
            streamId = enabled.attrs.id
          }
        }
        if (mamResume && replacement && frame.startsWith('<resumed ')) {
          const resumed = parse(frame)
          resumedStream = resumeRequested && resumed.attrs.previd === streamId && resumed.attrs.xmlns === 'urn:xmpp:sm:3'
          if (resumedStream) pagination?.resumeDelivery()
        }
        if (replacement && frame.startsWith('<iq') && frame.includes('urn:ietf:params:xml:ns:xmpp-bind') &&
          parse(frame).getChild('bind')?.getChildText('jid')) freshBindings++
        if ((!mamResume || !replacement || resumedStream) && pagination?.intercept(frame, result => {
          observe(result, false)
          socket.send(result)
        })) return
        let releaseLive = false
        if ((delayedId || backlog.size) && frame.startsWith('<message')) {
          const message = parse(frame)
          // Suppress any offline queue copy. Only a MAM result can reach the app.
          if (message.attrs.id === delayedId || backlog.has(message.attrs.id)) return
          const forwarded = message.getChild('result', 'urn:xmpp:mam:2')?.getChild('forwarded')?.getChild('message')
          if (replaying && forwarded && liveIds) {
            const id = forwarded.attrs.id
            if (backlog.has(id) || liveIds.includes(id)) {
              replayOrder.push(id)
              releaseLive = id === liveIds[0]
            }
          } else if (forwarded && liveIds) return
          else if (forwarded && backlog.has(forwarded.attrs.id)) {
            if (suppressReplay) return
            forwardedIds.push(forwarded.attrs.id)
            archiveFrames.push(frame)
          } else if (delayedId && forwarded?.attrs.id === delayedId) archiveFrames.push(frame)
        }
        const count = liveIds?.length
        const hold = overlap && count === 1
        observe(frame, false)
        // The first two messages must be recovered exclusively from MAM.
        if (paged && count !== undefined && count < 2 && liveIds?.length !== count) return
        if (hold && liveIds?.length === 2) {
          heldLive = frame
          return
        }
        if (frame.startsWith('<iq')) {
          const iq = parse(frame)
          const key = attempts.get(iq.attrs.id)
          if (key && iq.attrs.type === 'result') {
            attempts.delete(iq.attrs.id)
            published.push(key)
            if (!rotationMam && !mixedMam && key.id === 2 && !withheld) {
              withheld = true
              return
            }
          }
        }
        if (socket.readyState !== WebSocket.OPEN) return
        socket.send(frame)
        if (releaseLive && heldLive) {
          // Deliver the original second direct stanza between the two
          // matching archive copies, without rewriting either MAM result.
          socket.send(heldLive)
          heldLive = undefined
          replayOrder.push('direct')
        }
      })
    })
    await once(proxy, 'listening')
    let ui: Awaited<ReturnType<typeof desktopWindow>> | undefined
    try {
      if (mixedMam) {
        const { MemoryStore, OmemoAccount } = await import('@fluux/omemo')
        const { XMPPClient } = await import('@fluux/sdk/core')
        const { parseLegacyBundle, buildLegacyEncrypted } = await import('../legacyWire')
        const { xml } = await import('@xmpp/client')
        const { decodeLegacyKeyExchange } = await import(new URL('../../../omemo/src/legacy/wire.ts', import.meta.url).href)
        const owner = 'sender@localhost'
        const items: MixedBacklog['items'] = []
        const nonce = (prefix: string) => {
          const value = prefix + randomBytes(16).toString('hex')
          plaintext.add(value)
          return value
        }
        const launch = async (days: number, mixed?: MixedBacklog) => {
          await ui?.close()
          published.length = 0
          return ui = await desktopWindow(root, { kind: 'rotation', phone, fingerprint,
            archive: { profile: 'mixed', days, mixed } })
        }
        const roundTrip = async (app: Awaited<ReturnType<typeof desktopWindow>>, first: boolean) => {
          const body = nonce('Fluux')
          const reply = nonce('Android')
          app.proceed({ body, fingerprint })
          if (!first) {
            await app.wait('mixed-checked')
            app.proceed()
          }
          await app.wait(first ? 'original' : 'sent')
          await drive('reply', body, reply, ...(first ? [] : ['--in-chat']))
          app.proceed({ reply })
          await app.wait(first ? 'verified' : 'done')
          expect(messages.splice(0)).toEqual([
            { outgoing: true, sid: desktop, rid: phone, exchange: first },
            { outgoing: false, sid: phone, rid: desktop, exchange: false },
          ])
          expect(exposed).toBe(false)
        }
        const initial = await launch(0)
        desktop = await initial.wait('registered')
        const identity = published[0].identity
        await roundTrip(initial, true)
        await initial.crash()
        await expect.poll(() => proxy.clients.size, { timeout: 15_000 }).toBe(0)
        const rotation = await launch(29)
        expect(await rotation.wait('registered')).toBe(desktop)
        await expect.poll(() => published.at(-1)?.id, { timeout: 20_000 }).toBe(2)
        await sleep(1500)
        await rotation.crash()
        // Only setup launches must expire before offline sends. The
        // short-interruption lab uses a ten-second resumption window.
        const expireSetup = () => sleep(mamResume ? 11_500 : 2000)
        await expireSetup()

        // Two independent first sends use previously advertised bundles.
        // Conversations supplies the interleaved, established ratchet traffic.
        const ids = deliveryIds(root)
        const offline = () => ids('offline', 'sender')
        const injector = new XMPPClient()
        const starts = new Map<string, number>()
        try {
          await injector.connect({ jid: to + '/held-starts', password: 'pw-legacy-1', server: ws!, skipDiscovery: true })
          for (const signed of saveFailure ? [0, 0, 0] : [0, 1, 2, 0, 0]) {
            const body = nonce('Android')
            let id: string | undefined
            if (signed) {
              const sender = await OmemoAccount.create(new MemoryStore(), n => randomBytes(n))
              const bundle = parseLegacyBundle(parse(bundles.get(signed)!))
              await sender.processBundle(owner, desktop, { ...bundle, preKeys: [bundle.preKeys[signed]] }, { protocol: 'legacy' })
              const encrypted = await sender.encrypt([{ jid: owner, deviceIds: [desktop] }],
                new TextEncoder().encode(body), { protocol: 'legacy' })
              id = randomUUID()
              starts.set(id, signed)
              const stanza = xml('message', { xmlns: 'jabber:client', type: 'chat', id, to: owner },
                buildLegacyEncrypted(encrypted), xml('body', {}, 'Encrypted message'),
                xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'eu.siacs.conversations.axolotl' }),
                xml('store', { xmlns: 'urn:xmpp:hints' }), xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id }))
              await injector.sendRawXml(stanza.toString())
            } else await drive('send', body)
            await expect.poll(offline, { timeout: 15_000 }).toHaveLength(items.length + 1)
            const actual = (await offline()).at(-1)!
            if (id) expect(actual).toBe(id)
            backlog.add(actual)
            items.push({ id: actual, body, expired: signed === 1 })
          }
        } finally {
          try { await injector.disconnect({ invalidateFastToken: true }) } finally { injector.destroy() }
        }
        expect(backlog.size).toBe(items.length)
        const cut = mixedLive ? 2 : 3
        const first = await launch(58, { items, cut, byCount: mixedLive, completed: [], interrupt: !saveFailure,
          saveFailure: saveFailure ? 'abort' : undefined,
          automatic: automatic ? 'initial' : undefined })
        await first.wait('locked')
        expect(forwardedIds).toEqual([...backlog])
        expect(await ids('mam', 'sender')).toEqual(expect.arrayContaining([...backlog]))
        for (const frame of archiveFrames) {
          const inner = parse(frame).getChild('result')!.getChild('forwarded')!.getChild('message')!
          const header = inner.getChild('encrypted', 'eu.siacs.conversations.axolotl')!.getChild('header')!
          const key = header.getChildren('key').find(k => Number(k.attrs.rid) === desktop)!
          const signed = starts.get(inner.attrs.id)
          expect(['true', '1'].includes(key.attrs.prekey)).toBe(!!signed)
          if (signed) expect(decodeLegacyKeyExchange(Buffer.from(key.getText(), 'base64')).spkId).toBe(signed)
          else expect(Number(header.attrs.sid)).toBe(phone)
        }
        first.unlock()
        first.proceed()
        await first.wait(saveFailure ? 'save-aborted' : 'partial')
        let completed = first.messageIds()
        if (saveFailure) {
          expect(completed).toEqual([items[0].id, items[2].id])
        } else if (mixedLive) {
          expect(completed).toHaveLength(cut)
        } else {
          expect(completed).toEqual(expect.arrayContaining([items[1].id, items[2].id]))
          for (const item of items.slice(cut)) expect(completed).not.toContain(item.id)
        }
        await first.crash()
        suppressReplay = true
        let gap: MixedBacklog['gap']
        let resumeAt = 0
        let surviving: typeof ui
        let pid: number | undefined
        if (automatic && pagination) {
          const edge = parse(archiveFrames.at(-1)!).getChild('result')!.attrs.id
          const sendUntil = async (count: number) => {
            await expireSetup()
            while (items.length < count) {
              const body = nonce('Android')
              await drive('send', body)
              await expect.poll(offline, { timeout: 15_000 }).toHaveLength(items.length + 1)
              const id = (await offline()).at(-1)!
              expect(backlog.has(id)).toBe(false)
              backlog.add(id)
              items.push({ id, body })
            }
          }
          await sendUntil(disjoint ? 13 : inside ? 15 : 9)
          pagination.startWalk(inside || disjoint ? 'continuous' : 'interrupt')
          if (disjoint) {
            pagination.pageLimit = 1
            const savePreview = async (missing: typeof items) => {
              const app = await launch(58, {
                items: items.filter(item => !missing.includes(item)), missing,
                completed, cut, interrupt: false, automatic: 'inside',
              })
              await app.wait('saved-above-gap')
              await app.crash()
            }
            // The first preview saves 13. The next walk advances to 11,
            // then saves 16, leaving 12 and 14–15 on either side of 13.
            await savePreview(items.slice(8, 12))
            await sendUntil(16)
            const missing = [items[11], items[13], items[14]]
            await savePreview(missing)
            const pages = pagination.pages
            expect(pages.map(page => page.delivered)).toEqual([6, 7, 8, 13, 9, 10, 11, 16].map(n => [items[n - 1].id]))
            expect(pages[0].after).toBe(edge)
            pagination.pageLimit = 2
            const lower = pages[6].last
            const separator = pages[3].last
            const upper = pages[7].last
            // The crash variant interrupts twice. For connection loss, keep
            // the first process alive throughout the interrupted walk.
            const attempts = mamReconnect ? [disjointLive] : disjointLive ? [false, true] : [false]
            for (const duringPage of attempts) {
              const start = pages.length
              pagination.startWalk(mamResume ? 'resume' : 'interrupt')
              const filling = await launch(58, {
                items, missing, completed, cut, interrupt: false, automatic: 'disjoint', duringPage,
                reconnect: mamReconnect, checkGaps: mamReconnect,
              })
              await filling.wait('watching')
              await expect.poll(() => pagination.interruptedQuery, { timeout: 20_000 }).toBeTruthy()
              filling.proceed({ query: pagination.interruptedQuery })
              await filling.wait('partial-page')
              // Resumable streams must deliver a contiguous prefix. The
              // other scenarios deliberately reverse the result order.
              expect(pages).toHaveLength(start + (mamResume ? 1 : 2))
              expect(filling.messageIds()).toEqual([items[mamResume ? 13 : 14].id, lower, separator, separator, upper])
              const firstIds = [items[11].id, items[12].id]
              expect(pages[start]).toMatchObject({ after: lower, delivered: mamResume ? firstIds : firstIds.reverse(), finished: true })
              if (!mamResume) expect(pages[start + 1]).toMatchObject({ after: separator, delivered: [items[14].id], finished: false })
              if (duringPage) {
                liveIds = []
                const before = (await ids('online', 'sender')).length
                const live: typeof items = []
                for (let n = 0; n < 2; n++) {
                  const body = nonce('Android')
                  await drive('send', body)
                  await expect.poll(() => liveIds, { timeout: 15_000 }).toHaveLength(n + 1)
                  const id = liveIds[n]
                  expect(id).toBeTruthy()
                  expect(backlog.has(id)).toBe(false)
                  backlog.add(id)
                  live.push({ id, body })
                }
                expect((await ids('online', 'sender')).slice(before)).toEqual(liveIds)
                expect(messages.splice(0)).toEqual(live.map(() =>
                  ({ outgoing: false, sid: phone, rid: desktop, exchange: false })))
                filling.proceed({ live })
                await filling.wait('live-during-page')
                expect(filling.messageIds()).toEqual(liveIds)
                liveIds = undefined
                items.push(...live)
              }
              if (mamReconnect) {
                surviving = filling
                pid = filling.processId()
                expect(pid).toBeTruthy()
                expect(proxy.clients.size).toBe(1)
                // Keep the original query registered across a short loss.
                // For the expired-stream case wait past the one-second window.
                reconnectAfter = Date.now() + (mamResume ? 250 : 2500)
                if (mamResume) expect(!!streamId).toBe(true)
                else pagination.startWalk('continuous')
                for (const socket of proxy.clients) socket.terminate()
                filling.proceed()
              } else await filling.crash()
            }
          } else if (inside) {
            // Exceed the three-page forward budget. The latest preview
            // saves 14 and 15 above the two missing messages.
            const middle = await launch(58, {
              items: [...items.slice(0, 11), ...items.slice(13)], missing: items.slice(11, 13),
              completed, cut, interrupt: false, automatic: 'inside',
            })
            try {
              await middle.wait('saved-above-gap')
            } finally {
              console.info('Cached positions', pagination.pages.map(page =>
                page.delivered.map(id => items.findIndex(item => item.id === id) + 1)))
            }
            const forward = pagination.pages.filter(page => page.after)
            expect(forward.map(page => page.delivered)).toEqual([6, 8, 10].map(i => [items[i].id, items[i - 1].id]))
            expect(forward[0].after).toBe(edge)
            expect(pagination.pages).toContainEqual(expect.objectContaining({
              before: '', delivered: [items[14].id, items[13].id], finished: true,
            }))
            await middle.crash()
          } else {
            const middle = await launch(58, { items, completed, cut, interrupt: false, automatic: 'interrupt' })
            await middle.wait('watching')
            await expect.poll(() => pagination.interruptedQuery, { timeout: 30_000 }).toBeTruthy()
            middle.proceed({ query: pagination.interruptedQuery })
            await middle.wait('partial-page')
            expect(middle.messageIds()).toEqual([items[8].id])
            const forward = pagination.pages.filter(page => page.after)
            expect(forward[0]).toMatchObject({ after: edge, delivered: [items[6].id, items[5].id], finished: true })
            expect(forward[1]).toMatchObject({ after: forward[0].last, delivered: [items[8].id], finished: false })
            await middle.crash()
          }
          resumeAt = pagination.pages.length
        } else if (mixedLive) {
          const middle = await launch(58, { items, cut: cut + 1, byCount: true, completed, interrupt: true })
          await middle.wait('locked')
          middle.unlock()
          middle.proceed()
          await middle.wait('partial')
          const saved = middle.messageIds()
          expect(saved).toHaveLength(cut + 1)
          expect(saved).toEqual(expect.arrayContaining(completed))

          // Match direct payloads to ejabberd's online deliveries. The
          // overlap variant saves the first before sending the second.
          liveIds = []
          const online = () => ids('online', 'sender')
          const before = (await online()).length
          const live: MixedBacklog['items'] = []
          for (let n = 0; n < (pagination ? 3 : 2); n++) {
            const body = nonce('Android')
            await drive('send', body)
            await expect.poll(() => liveIds, { timeout: 15_000 }).toHaveLength(n + 1)
            const id = liveIds[n]
            expect(id).toBeTruthy()
            expect(backlog.has(id)).toBe(false)
            expect(live.some(item => item.id === id)).toBe(false)
            live.push({ id, body })
            if (overlap && n === 0) {
              middle.proceed({ live, overlap })
              await middle.wait('first-live-saved')
            }
          }
          expect((await online()).slice(before)).toEqual(liveIds)
          expect(messages.splice(0)).toEqual(live.map(() =>
            ({ outgoing: false, sid: phone, rid: desktop, exchange: false })))
          if (pagination) {
            const [missing, anchor, direct] = live
            gap = missing
            middle.proceed({ live: [direct], pages: [missing, anchor] })
            await middle.wait('page-saved')
            completed = middle.messageIds()
            expect(completed).toEqual([...saved, direct.id, anchor.id])
            const [latest] = pagination.pages
            expect(latest.first).toBeTruthy()
            expect(latest.last).toBeTruthy()
            expect(latest.first).not.toBe(latest.last)
            expect(latest).toMatchObject({ before: '', delivered: [direct.id, anchor.id], finished: true })
            expect(pagination.pages).toEqual([latest, latest])
            pagination.interruptNext = true
            middle.proceed()
            await middle.wait('partial-page')
            expect(pagination.pages).toHaveLength(3)
            expect(pagination.pages[2]).toMatchObject({
              before: latest.first, delivered: [missing.id], finished: false,
            })
          } else {
            if (overlap) {
              expect(!!heldLive).toBe(true)
              replaying = true
              middle.proceed({ second: live[1] })
            } else middle.proceed({ live })
            await middle.wait('live-saved')
            replaying = false
            completed = middle.messageIds()
            if (overlap) {
              expect(replayOrder).toEqual([...backlog, liveIds[0], 'direct', liveIds[1]])
              expect(completed).toEqual(expect.arrayContaining([...saved, ...liveIds]))
            } else expect(completed).toEqual([...saved, ...liveIds])
          }
          await middle.crash()
          for (const id of liveIds) backlog.add(id)
          liveIds = undefined
          items.push(...live.filter(item => item !== gap))
        }
        const recovered = surviving ?? await launch(58, { items, cut, completed, gap, interrupt: false,
          saveFailure: saveFailure ? 'recover' : undefined,
          checkGaps: disjoint, automatic: automatic ? 'resume' : undefined })
        if (mamReconnect) {
          if (mamResume) await expect.poll(() => resumedStream, { timeout: 15_000 }).toBe(true)
          await recovered.wait('reconnected')
          expect(freshBindings).toBe(mamResume ? 0 : 1)
          expect(recovered.processId()).toBe(pid)
          recovered.proceed()
        }
        await recovered.wait('locked')
        recovered.unlock()
        recovered.proceed()
        expect(await recovered.wait('registered')).toBe(desktop)
        await expect.poll(() => published.at(-1)?.id, { timeout: 15_000 }).toBe(3)
        expect(published.at(-1)?.identity).toBe(identity)
        await roundTrip(recovered, false)
        if (saveFailure) {
          expect(recovered.processId()).not.toBe(first.processId())
          expect(forwardedIds).toEqual(items.map(item => item.id))
        }
        if (mamReconnect) expect(recovered.processId()).toBe(pid)
        if (pagination && mamResume) {
          const first = pagination.pages[resumeAt - 1]
          const continued = pagination.pages.slice(resumeAt).filter(page => page.delivered.length)
          // The server completes the original IQ on the replacement socket.
          // Its old collector cannot commit. A new walk replays both pages.
          expect(continued).toHaveLength(4)
          expect(continued[0]).toMatchObject({
            after: first.last, delivered: [items[13].id, items[14].id], finished: true,
          })
          expect(continued.slice(1)).toEqual([
            first, continued[0],
            expect.objectContaining({ after: continued[0].last, delivered: [items[15].id], finished: true }),
          ])
        } else if (pagination && disjoint) {
          const resumed = pagination.pages.slice(resumeAt)
          const [firstPage, partial] = pagination.pages.slice(resumeAt - 2)
          expect(resumed.filter(page => page.after && page.delivered.length)).toEqual([
            firstPage,
            { ...partial, delivered: [items[14].id, items[13].id], finished: true },
            expect.objectContaining({ after: partial.last, finished: true,
              delivered: disjointLive ? [items[16].id, items[15].id] : [items[15].id] }),
          ])
          if (disjointLive) {
            expect(resumed).toContainEqual(expect.objectContaining({
              before: '', delivered: [items[17].id, items[16].id], finished: true,
            }))
          }
        } else if (pagination && inside) {
          const lower = pagination.pages.slice(0, resumeAt).filter(page => page.after).at(-1)!
          const resumed = pagination.pages.slice(resumeAt).filter(page => page.after)
          expect(resumed[0]).toMatchObject({ after: lower.last, delivered: [items[12].id, items[11].id], finished: true })
          expect(resumed[1]).toMatchObject({ after: resumed[0].last, delivered: [items[14].id, items[13].id], finished: true })
        } else if (pagination && automatic) {
          const resumed = pagination.pages.slice(resumeAt)
          const partial = pagination.pages.find(page => !page.finished)!
          expect(resumed.filter(page => page.after === partial.after)).toEqual([
            { ...partial, delivered: [items[8].id, items[7].id], finished: true },
          ])
        }
        if (pagination && gap) {
          const interrupted = pagination.pages[2]
          const retried = { ...interrupted, delivered: [gap.id, items[4].id], finished: true }
          expect(pagination.pages.slice(3)).toEqual([retried, pagination.pages[0], retried])
        }
        return
      }
      if (rotationMam) {
        const { decodeLegacyKeyExchange } = await import(new URL('../../../omemo/src/legacy/wire.ts', import.meta.url).href)
        type Profile = 'early' | 'late'
        const profiles = ['late', 'early'] as const
        let archivedPreKey = 0
        const installations = new Map<Profile, { device: number; identity: string; digest: string }>()
        const delayed = 'Android' + randomBytes(16).toString('hex')
        const firstResponse = 'Fluux' + randomBytes(16).toString('hex')
        plaintext.add(delayed)
        plaintext.add(firstResponse)
        const launch = async (profile: Profile, days: number, locked = false) => {
          await ui?.close()
          published.length = 0
          archiveFrames.length = 0
          desktop = installations.get(profile)?.device ?? 0
          return ui = await desktopWindow(root, { kind: 'rotation', phone, fingerprint,
            archive: { profile, days, ...(locked && { id: delayedId, body: delayed, expired: profile === 'late' }) } })
        }
        for (const profile of profiles) {
          const app = await launch(profile, 0)
          const device = await app.wait('registered')
          expect(published.at(-1)?.id).toBe(1)
          installations.set(profile, { device, identity: published[0].identity, digest: published[0].digest })
          await app.crash()
        }
        expect(new Set([...installations.values()].map(item => item.device)).size).toBe(2)
        try {
          await drive('send-first', delayed)
          await expect.poll(() => readFile(join(root, 'legacy.held')).then(() => true, () => false),
            { timeout: 15_000 }).toBe(true)
          for (const profile of profiles) {
            const app = await launch(profile, 29)
            expect(await app.wait('registered')).toBe(desktop)
            await expect.poll(() => published.at(-1)?.id, { timeout: 20_000 }).toBe(2)
            const original = installations.get(profile)!
            expect(published.at(-1)?.identity).toBe(original.identity)
            expect(published.at(-1)?.digest).not.toBe(original.digest)
            original.digest = published.at(-1)!.digest
            // Let the acknowledgement reach the sealed store before killing the app.
            await sleep(1500)
            await app.crash()
          }
          await sleep(2000)
        } finally {
          await writeFile(join(root, 'legacy.release'), '')
        }
        const ids = deliveryIds(root)
        await expect.poll(() => ids('offline', 'sender'), { timeout: 15_000 }).toHaveLength(1)
        delayedId = (await ids('offline', 'sender'))[0]
        expect(delayedId).toBeTruthy()
        for (const profile of profiles) {
          const app = await launch(profile, profile === 'late' ? 58 : 56, true)
          await app.wait('locked')
          expect(published).toHaveLength(0)
          expect(await ids('mam', 'sender')).toContain(delayedId)
          expect(archiveFrames.length).toBeGreaterThan(0)
          const forwarded = parse(archiveFrames[0]).getChild('result')!.getChild('forwarded')!.getChild('message')!
          const header = forwarded.getChild('encrypted', 'eu.siacs.conversations.axolotl')!.getChild('header')!
          expect(Number(header.attrs.sid)).toBe(phone)
          const key = header.getChildren('key').find(k => Number(k.attrs.rid) === desktop)!
          expect(['true', '1']).toContain(key.attrs.prekey)
          const { spkId, pkId } = decodeLegacyKeyExchange(Buffer.from(key.getText(), 'base64'))
          expect(spkId).toBe(1)
          app.unlock()
          app.proceed()
          expect(await app.wait('registered')).toBe(desktop)
          expect(published[0].digest).toBe(installations.get(profile)!.digest)
          app.proceed({ fingerprint, body: firstResponse })
          await app.wait('archive-checked')
          expect(published[0].preKeys).toContain(pkId)
          if (profile === 'late') {
            await expect.poll(() => published.at(-1)?.id, { timeout: 15_000 }).toBe(3)
            expect(published.at(-1)!.preKeys).toContain(pkId)
            await app.crash()
          } else {
            expect(published.at(-1)?.id).toBe(2)
            archivedPreKey = pkId
          }
        }
        const exchange = async (resumed: boolean) => {
          const body = resumed ? 'Fluux' + randomBytes(16).toString('hex') : firstResponse
          const reply = 'Android' + randomBytes(16).toString('hex')
          plaintext.add(body)
          plaintext.add(reply)
          ui!.proceed({ body, fingerprint })
          await ui!.wait(resumed ? 'sent' : 'original')
          await drive('reply', body, reply, '--in-chat')
          ui!.proceed({ reply })
          await ui!.wait(resumed ? 'done' : 'verified')
          // Archive starts are read-only. Only the first live send starts a
          // session, which must then survive rotation and a cold restart.
          expect(messages.splice(0)).toEqual([
            { outgoing: true, sid: desktop, rid: phone, exchange: !resumed },
            { outgoing: false, sid: phone, rid: desktop, exchange: false },
          ])
          expect(exposed).toBe(false)
        }
        await exchange(false)
        await ui!.crash()
        const resumed = await launch('early', 58)
        expect(await resumed.wait('registered')).toBe(desktop)
        await expect.poll(() => published.at(-1)?.id, { timeout: 15_000 }).toBe(3)
        expect(published.at(-1)!.preKeys).toContain(archivedPreKey)
        await exchange(true)
        return
      }
      const app = ui = await desktopWindow(root, { kind: 'rotation', phone, fingerprint })
      desktop = await app.wait('registered')
      expect(desktop).toBeGreaterThan(0)
      expect(published.at(-1)?.id).toBe(1)
      async function exchange(first: boolean) {
        const body = 'Fluux' + randomBytes(16).toString('hex')
        const reply = 'Android' + randomBytes(16).toString('hex')
        plaintext.add(body)
        plaintext.add(reply)
        app.proceed({ body, fingerprint })
        await app.wait(first ? 'original' : 'sent')
        await drive('reply', body, reply, ...(first ? [] : ['--in-chat']))
        app.proceed({ reply })
        await app.wait(first ? 'verified' : 'done')
        expect(exposed).toBe(false)
        expect(messages.splice(0)).toEqual([
          { outgoing: true, sid: desktop, rid: phone, exchange: first },
          { outgoing: false, sid: phone, rid: desktop, exchange: false },
        ])
      }
      await exchange(true)
      await app.crash()
      await app.restart()
      await expect.poll(() => withheld, { timeout: 60_000 }).toBe(true)
      await app.crash()
      const candidate = published.at(-1)!
      expect(candidate.identity).toBe(published[0].identity)
      expect(candidate.digest).not.toBe(published[0].digest)
      const count = published.length
      app.lock()
      await app.restart()
      await app.wait('locked')
      expect(published).toHaveLength(count)
      app.unlock()
      app.proceed()
      expect(await app.wait('registered')).toBe(desktop)
      await expect.poll(() => published.length).toBeGreaterThan(count)
      expect(published.slice(count)).toEqual([candidate])
      await exchange(false)
      await app.crash()
      await app.restart()
      expect(await app.wait('registered')).toBe(desktop)
      await exchange(false)
      expect(published.slice(count)).toEqual([candidate, candidate])
    } finally {
      await ui?.close()
      proxy.close()
    }
  }, mixedLive ? 480_000 : 360_000)
