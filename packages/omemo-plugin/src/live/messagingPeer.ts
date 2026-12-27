import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { connect as connectSocket, createServer, type Socket } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { parentPort, workerData } from 'node:worker_threads'
import { XMPPClient, chatStore, setLogSink, type FileAttachment, type Message } from '@fluux/sdk/core'
import { OmemoAccount } from '@fluux/omemo'
import { subscribeDiagnostics, type IdentityTrustDecision, type PluginContext } from '@fluux/sdk'
import { parse } from 'ltx'
import { NS_CARBONS, NS_DISCO_ITEMS, NS_FILE_METADATA, NS_FALLBACK, NS_FORWARD, NS_MAM, NS_OOB, NS_PING, NS_PUBSUB, NS_RECEIPTS, NS_RSM, NS_STANZA_ID, xml, type Element } from '@fluux/sdk/xmpp'
import type * as pluginExports from '../index'
import type * as deviceExports from '../devices'

const protocols = { omemo2: 'urn:xmpp:omemo:2', legacy: 'eu.siacs.conversations.axolotl' } as const
export type Protocol = keyof typeof protocols
const versions = Object.keys(protocols) as Protocol[]
const listNodes = { omemo2: `${protocols.omemo2}:devices`, legacy: `${protocols.legacy}.devicelist` }

export interface PeerOptions {
  ws: string
  user: string
  resource: string
  formats: Protocol[]
  desktopOutbox?: boolean
  directory?: string
  reuseDeviceId?: number
  opportunistic?: boolean
  manualArchive?: boolean
  legacyRotation?: boolean
  rotationClock?: number
  rejectInitialRotationPublish?: boolean
}

type Identity = { jid: string; device: number; fingerprint: string }
type TrustRow = Pick<pluginExports.OmemoPeerIdentity, 'deviceId' | 'fingerprint' | 'trust' | 'usedForEncryption' | 'inactiveSince' | 'notUsedReason' | 'version'>
type Sample = { id: string; body: string }
type Content = { body: string; attachment?: FileAttachment }
type PublishFault = 'reject' | 'lose-ack' | 'hold-ack' | null
interface RotationSnapshot {
  active?: number
  pending?: number
  previous?: number
  confirmedAt?: number | null
  expiresAt?: number
  originalSlot: boolean
  awaitingAcknowledgement: boolean
  registrationReady: boolean
  sessionWrites: number
  preKeys: number[]
  attempts: { node: string; item: string; signed: number }[]
}
type Wire = {
  carbon: 'sent' | 'received' | null
  format: Protocol[]
  recipients: Record<Protocol, { device: number; jid?: string; keyExchange?: boolean }[]>
  hasClearContent: boolean
  hasClearAttachment: boolean
}

export interface PeerRequests {
  connect: { input: undefined; output: Identity }
  send: { input: Content & { to: string; inspectExchange?: boolean }; output: { id?: string; captionId?: string; code?: string; outgoing: Wire[] } }
  deliveryReceipts: { input: { peer: string; id: string }; output: Array<'direct' | 'received'> }
  claims: { input: undefined; output: Array<{ node: string; title: string }> }
  recovery: {
    input: 'hold' | 'race' | 'contend' | 'resume-archive' | 'status' | 'release' | { pauseBefore: string }
    output: {
      reading: boolean; conflicts: number; paused: boolean; deletes: number
      successor?: string; wins: number; losses: number; waitingRoot: boolean
    }
  }
  outbox: { input: string; output: Sample[] }
  importOutbox: { input: { to: string; rows: Sample[]; loseResponse?: boolean }; output: void }
  retireOutbox: { input: string; output: void }
  reconcile: { input: { to: string; readFault?: 'locked' | 'truncated'; messages?: Sample[]; pauseAt?: number; pauseBefore?: string; recoverArchiveGap?: boolean }; output: { archived: string[]; confirmed?: string[]; retried: string[]; wireIds: string[]; outgoing: Wire[] } }
  keychain: { input: 'lock' | 'unlock' | 'status'; output: number }
  burst: { input: { to: string; bodies: string[]; persist?: boolean; cutAfter?: number }; output: { ids: string[]; wireIds: string[]; outgoing: Wire[] } }
  wait: { input: { id: string; body: string }; output: { received: true } }
  slot: { input: { name: string; size: number }; output: Awaited<ReturnType<XMPPClient['server']['requestUploadSlot']>> }
  attachment: { input: { peer: string; id: string; captionId: string }; output: FileAttachment | undefined }
  incomingId: { input: { from: string; body: string }; output: string | undefined }
  observe: { input: Content & { id: string; inspectExchange?: boolean }; output: { wire: Wire[]; events: number; exposed: number; delivered: number; outgoing: number; attachment: number; notAddressedWithoutAttachment: number } }
  receivedIds: { input: string; output: string[] }
  sentCursor: { input: undefined; output: number }
  sentSince: { input: { from: number; to: string; allow: string }; output: number }
  focus: { input: string; output: void }
  archive: { input: { peer: string; expected?: Sample[] }; output: { readable: number[]; wire: number[]; earlierWire: number[]; archiveIds: Array<string | undefined> } }
  timeline: { input: { peer: string; expected: Sample[] }; output: number[] }
  trust: { input: string; output: { identities: TrustRow[]; listUnavailable: boolean } }
  decide: { input: { peer: string; fingerprint: string; decision: IdentityTrustDecision }; output: void }
  previousTrust: { input: { jid: string; deviceId: string; fingerprint: string }; output: Awaited<ReturnType<pluginExports.OmemoPlugin['getStoredDeviceTrust']>> }
  publishBoth: { input: undefined; output: void }
  fault: { input: { peer: string; version: Protocol } | null; output: void }
  retireLegacy: { input: { deviceId: number; fingerprint: string }; output: void }
  publication: { input: number[]; output: Record<Protocol, { listed: number[]; bundles: boolean[] }> }
  mask: { input: number; output: void }
  bundle: { input: { owner: string; device: number; version: Protocol }; output: { item: string; signed: number; signedDigest: string; preKeys: number[] } }
  legacyRotation: { input: 'rotate' | 'status' | number; output: { retained: boolean; sessionWrites: number; preKeys: number[] } }
  legacyExchange: { input: { id: string; device: number }; output: string }
  rotationFault: { input: PublishFault; output: void }
  rotationSnapshot: { input: undefined; output: RotationSnapshot }
  rotateAt: { input: number; output: void }
  network: { input: 'cut' | 'pause' | 'resume' | 'release' | 'status' | { peer: string; hold: Protocol; failures?: number }
    output: { offline: boolean; available: string[]; sessions: string[]; unconfirmed: string[]; replies: Protocol[]; reads: Record<Protocol, number> } }
  reconnectAt: { input: number; output: { sameManager: boolean; observedDisconnect: boolean } }
  holdFirst: { input: Content & { to: string; device: number; select?: number[] }; output: { id: string; exchange: string; wire: Wire } }
  releaseFirst: { input: string; output: void }
  disable: { input: undefined; output: void }
  enable: { input: boolean; output: Identity }
  disconnect: { input: undefined; output: undefined }
}

const port = parentPort
if (!port) throw new Error('The live messaging peer must run in its own worker')
const options = workerData as PeerOptions
setLogSink(() => undefined)

const manualQuery = new AsyncLocalStorage<Set<string>>()
let failedList: PeerRequests['fault']['input'] = null
let publishFault: PublishFault = options.rejectInitialRotationPublish ? 'reject' : null
let registrationReady = false
let registrationFailure: unknown
let sessionWrites = 0
let releaseAcknowledgement: (() => void) | undefined
let awaitingAcknowledgement = false
const attempts: RotationSnapshot['attempts'] = []
const modernBundles = `${protocols.omemo2}:bundles`
const held = new Map<string, Element>()
const holding = new AsyncLocalStorage<{ to: string; select?: number[]; stanza?: Element }>()
let rotationClock = options.rotationClock
const legacyPeriod = 28 * 86_400_000
const legacyStart = Date.UTC(2026, 9, 1)
let legacyNow = legacyStart
let pluginStorage: PluginContext['storage'] | undefined

class LiveClient extends XMPPClient {
  protected override async sendIQ(iq: Element, timeoutMs?: number): Promise<Element> {
    // Fail exactly the selected list read at the SDK transport boundary; the plugin still
    // processes real PEP replies for the other list and for all reads after recovery.
    if (failedList && iq.attrs.to === failedList.peer && iq.attrs.type === 'get' &&
      iq.getChild('pubsub', NS_PUBSUB)?.getChild('items')?.attrs.node === listNodes[failedList.version]) {
      throw new Error('Fixture list request unavailable')
    }
    // The withdrawal case deliberately reserves an unread entry for its explicit archive query.
    const query = iq.getChild('query', NS_MAM)
    if (query) {
      const ids = manualQuery.getStore()
      if (!ids && options.manualArchive) throw new Error('Fixture automatic archive disconnected')
      if (query.attrs.queryid) ids?.add(query.attrs.queryid)
    }
    const pubsub = iq.getChild('pubsub', NS_PUBSUB)
    const publish = pubsub?.getChild('publish')
    const node = publish?.attrs.node
    const item = publish?.getChild('item')
    if (rotationClock !== undefined && node && item) {
      attempts.push({ node, item: item.attrs.id,
        signed: Number(item.getChild('bundle')?.getChild('spk')?.attrs.id ??
          item.getChild('bundle')?.getChild('signedPreKeyPublic')?.attrs.signedPreKeyId ?? 0) })
      if (options.legacyRotation ? node.startsWith(protocols.legacy + '.bundles:') : node === modernBundles) {
        const fault = publishFault
        if (fault === 'reject') throw new Error('Fixture rejected publish before forwarding')
        if (fault === 'lose-ack') {
          await super.sendIQ(iq, timeoutMs)
          throw new Error('Fixture lost the committed publish acknowledgement')
        }
        if (fault === 'hold-ack') {
          const gate = new Promise<void>((resolve) => { releaseAcknowledgement = resolve })
          const reply = await super.sendIQ(iq, timeoutMs)
          awaitingAcknowledgement = true
          try { await gate; return reply } finally { awaitingAcknowledgement = false }
        }
      }
    }
    const pendingList = listGate
    const version = pendingList && iq.attrs.to === missedPeer && iq.attrs.type === 'get'
      ? versions.find(v => pubsub?.getChild('items')?.attrs.node === listNodes[v]) : undefined
    if (pendingList && version) {
      reads[version]++
      if (version === pendingList.hold && reads[version] <= pendingList.failures) throw new Error('service-unavailable')
    }
    const createdNode = pubsub?.getChild('create')?.attrs.node
    const successor = createdNode?.startsWith('urn:fluux:recovery:1:')
    if (successor && successorGate) {
      race.successor = createdNode
      await successorGate.wait
    }
    if (createdNode?.startsWith('urn:fluux:recovery:0:') && race.losses && recoveryGate) {
      race.waitingRoot = true
      try { await recoveryGate.wait } finally { race.waitingRoot = false }
    }
    const deletedNode = iq.getChild('pubsub', NS_PUBSUB + '#owner')?.getChild('delete')?.attrs.node
    if (deletedNode?.startsWith('urn:fluux:recovery:')) recoveryDeletes++
    const reply = await super.sendIQ(iq, timeoutMs).catch(error => {
      if (createdNode?.startsWith('urn:fluux:recovery:') && error?.condition === 'conflict') {
        recoveryConflicts++
        if (successor) race.losses++
      }
      throw error
    })
    if (successor && reply.attrs.type === 'result') race.wins++
    if (query && recoveryGate && manualQuery.getStore()) {
      recoveryReading = true
      try { await recoveryGate.wait } finally { recoveryReading = false }
    }
    if (pendingList && pendingList === listGate && version) {
      replies.add(version)
      if (version === pendingList.hold) await pendingList.wait
    }
    const hold = holding.getStore()
    if (hold?.select !== undefined && iq.attrs.to === hold.to && pubsub?.getChild('items')?.attrs.node === modernBundles) {
      // Give each sender a disjoint, valid subset of the genuine published
      // pool, so distinct first exchanges cannot pick the same one-time key.
      const available = new Set(hold.select)
      for (const entry of reply.getChild('pubsub', NS_PUBSUB)?.getChild('items')?.getChildren('item') ?? []) {
        const preKeys = entry.getChild('bundle')?.getChild('prekeys')
        if (preKeys) preKeys.children = preKeys.children.filter((child) => typeof child === 'string' ||
          child.name !== 'pk' || available.has(Number(child.attrs.id)))
      }
    }
    return reply
  }

  protected override async sendStanza(stanza: Element, beforeWrite?: () => void): Promise<void> {
    const hold = holding.getStore()
    if (hold && stanza.is('message') && stanza.attrs.to === hold.to && stanza.getChild('encrypted', protocols.omemo2)) {
      beforeWrite?.()
      hold.stanza = parse(stanza.toString())
      return
    }
    if (retryPause && stanza.is('message') && wireId(stanza) === retryPause.id) {
      retryPause.waiting = true
      try { await retryPause.gate.wait } finally { retryPause.waiting = false }
    }
    const cut = burstCut
    if (cut && stanza.is('message') && stanza.attrs.to === cut.to && stanza.getChild('origin-id', NS_STANZA_ID)) {
      // Suppress acknowledgements even for the prefix that the server receives.
      if (++cut.count === 1) cut.upstream.pause()
      if (cut.count > cut.after) await cut.forward.wait
    }
    await super.sendStanza(stanza, beforeWrite)
  }

  async readBundle({ owner, device, version }: PeerRequests['bundle']['input']) {
    const legacy = version === 'legacy'
    const itemId = legacy ? 'current' : String(device)
    const node = legacy ? `${protocols.legacy}.bundles:${device}` : modernBundles
    const reply = await this.sendIQ(xml('iq', { type: 'get', to: owner }, xml('pubsub', { xmlns: NS_PUBSUB },
      xml('items', { node }, xml('item', { id: itemId })))))
    const item = reply.getChild('pubsub', NS_PUBSUB)?.getChild('items')?.getChild('item')
    const bundle = item?.getChild('bundle')
    if (!bundle || item?.attrs.id !== itemId) throw new Error('Wrong PEP bundle item')
    const signed = bundle.getChild(legacy ? 'signedPreKeyPublic' : 'spk')
    if (!signed?.text()) throw new Error('PEP bundle has no signed public key')
    return { item: itemId, signed: Number(legacy ? signed.attrs.signedPreKeyId : signed.attrs.id),
      signedDigest: createHash('sha256').update(Buffer.from(signed.text(), 'base64')).digest('hex'),
      preKeys: (bundle.getChild('prekeys')?.getChildren(legacy ? 'preKeyPublic' : 'pk') ?? [])
        .map(({ attrs }) => Number(legacy ? attrs.preKeyId : attrs.id)).sort((a, b) => a - b) }
  }

  async acknowledge(from: string, id: string) {
    await this.sendStanza(xml('message', { type: 'chat', to: from }, xml('received', { xmlns: NS_RECEIPTS, id })))
  }

  async claims() {
    const reply = await this.sendIQ(xml('iq', { type: 'get', to: jid }, xml('query', { xmlns: NS_DISCO_ITEMS })))
    const query = reply.getChild('query', NS_DISCO_ITEMS)
    if (!query || reply.attrs.from !== jid || query.getChild('set', NS_RSM)) {
      throw new Error('Incomplete account discovery')
    }
    return query.getChildren('item')
      .filter(({ attrs }) => attrs.jid === jid && attrs.node?.startsWith('urn:fluux:recovery:'))
      .map(({ attrs }) => ({ node: attrs.node, title: attrs.name }))
  }

  async barrier(): Promise<void> {
    await this.sendIQ(xml('iq', { type: 'get' }, xml('ping', { xmlns: NS_PING })), 5_000)
  }

  async acknowledgeSetup(): Promise<void> {
    // Keep session setup messages out of the deliberate SM acknowledgement gap.
    await this.sendStanza(xml('r', { xmlns: 'urn:xmpp:sm:3' }))
    await this.barrier()
  }
}

// Hold reconnect traffic until the other installation has confirmed its PEP changes.
function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}
let successorGate: ReturnType<typeof gate> | undefined
const race = { successor: undefined as string | undefined, wins: 0, losses: 0, waitingRoot: false }
let recoveryGate: ReturnType<typeof gate> | undefined
let retryPause: { id: string; waiting: boolean; gate: ReturnType<typeof gate> } | undefined
let recoveryReading = false
let recoveryConflicts = 0
let recoveryDeletes = 0
let offlineGate: ReturnType<typeof gate> | undefined
let observedOffline = false
let missedPeer: string | undefined
const reads = { omemo2: 0, legacy: 0 }
let listGate: (ReturnType<typeof gate> & { hold: Protocol; failures: number }) | undefined
const replies = new Set<Protocol>()
let burstCut: { to: string; after: number; count: number; upstream: Socket; forward: ReturnType<typeof gate> } | undefined
const sessions: string[] = []
const available = new Set<string>()
const unconfirmed: string[] = []
let transportConnections = 0
const transport = new Map<Socket, Socket>()
const server = rotationClock === undefined ? undefined : createServer((incoming) => {
  const upstream = connectSocket(Number(new URL(options.ws).port), '127.0.0.1')
  transport.set(incoming, upstream)
  ++transportConnections
  incoming.on('error', () => upstream.destroy())
  upstream.on('error', () => incoming.destroy())
  incoming.once('close', () => { transport.delete(incoming); upstream.destroy() })
  upstream.once('close', () => incoming.destroy())
  const forward = () => { if (!incoming.destroyed) incoming.pipe(upstream).pipe(incoming) }
  if (offlineGate) void offlineGate.wait.then(forward)
  else forward()
})

async function endpoint() {
  if (!server) return options.ws
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No disposable transport listener')
  const url = new URL(options.ws)
  url.port = String(address.port)
  return url.href
}

const client = new LiveClient()
let protocolId: string | undefined
let plugin: pluginExports.OmemoPlugin | undefined
let reuseDeviceId = options.reuseDeviceId
const jid = `${options.user}@localhost`

function activePlugin(): pluginExports.OmemoPlugin {
  if (!plugin) throw new Error('The peer has no registered OMEMO plugin')
  return plugin
}

async function enable(both: boolean): Promise<Identity> {
  const { OmemoPlugin } = await import(new URL('../../dist/index.js', import.meta.url).href) as typeof pluginExports
  const legacyOnly = !both && options.formats.length === 1 && options.formats[0] === 'legacy'
  let registeringLegacyOnly = legacyOnly
  const replacementId = reuseDeviceId
  class LivePlugin extends OmemoPlugin {
    override async init(ctx: PluginContext): Promise<void> {
      if (replacementId !== undefined) {
        // Model a freshly provisioned installation reusing the withdrawn device number.
        const { PluginStorageOmemoStore } = await import(new URL('../store.ts', import.meta.url).href) as typeof import('../store')
        const replacement = new PluginStorageOmemoStore(ctx.storage)
        if (await replacement.loadIdentity()) throw new Error('Replacement requires an empty installation')
        await OmemoAccount.create(replacement, (size) => crypto.getRandomValues(new Uint8Array(size)))
        const identity = await replacement.loadIdentity()
        if (!identity) throw new Error('No replacement identity created')
        await replacement.saveIdentity({ ...identity, deviceId: replacementId })
      }
      if (options.legacyRotation) {
        if (!legacyOnly || !options.directory) {
          throw new Error('Legacy candidate requires the disposable legacy rotation fixture')
        }
        const { PluginStorageOmemoStore } = await import(new URL('../store.ts', import.meta.url).href) as typeof import('../store')
        const state = await new PluginStorageOmemoStore(ctx.storage).legacySignedPreKeyRotation.load()
        legacyNow = state?.confirmedAt ?? legacyStart
      }
      pluginStorage = ctx.storage
      // A stream resume can replay queued PEP events. Exercise recovery
      // without any of those hints, keeping real IQ replies intact.
      const subscribe = ctx.xmpp.subscribePEP.bind(ctx.xmpp)
      const xmpp = Object.create(ctx.xmpp) as PluginContext['xmpp']
      // A legacy-only installation must never momentarily advertise OMEMO 2.
      // Keep real bundle publication, later dual publication and withdrawals.
      xmpp.publishPEP = async (node, item, config) => {
        if ((registeringLegacyOnly || options.legacyRotation) && node === listNodes.omemo2) return
        await ctx.xmpp.publishPEP(node, item, config)
      }
      xmpp.subscribePEP = (owner, node, callback) => subscribe(owner, node, item => {
        if (owner !== missedPeer || !Object.values(listNodes).includes(node)) callback(item)
      })
      await super.init({ ...ctx, xmpp })
    }
  }
  const next = new LivePlugin(rotationClock === undefined && !options.legacyRotation ? undefined : {
    legacyRotation: options.legacyRotation, now: () => rotationClock ?? legacyNow, rotationGuard: () => {
      if (!client.isConnected()) throw new Error('Fixture connection is not online')
    },
  })
  protocolId = next.descriptor.id
  if (!client.e2ee) throw new Error('No SDK encryption manager after connect')
  await client.e2ee.register(next)
  plugin = next
  reuseDeviceId = undefined
  client.e2ee.setSendPolicy(options.opportunistic ? 'opportunistic' : 'strict')
  async function register(): Promise<Identity> {
    const identity = await next.ensureIdentity()
    registeringLegacyOnly = false
    const device = Number(identity.devices?.[0]?.deviceId)
    if (!Number.isSafeInteger(device) || device <= 0) throw new Error('No published device ID')
    if (legacyOnly) {
      // Read back both real PEP lists. Never silently remove a pre-existing
      // modern entry when reopening an installation.
      const lists = await handlers.publication([device])
      if (lists.omemo2.listed.includes(device) || !lists.legacy.listed.includes(device)) {
        throw new Error('Expected only a legacy device advertisement')
      }
    }
    if (both || legacyOnly) await client.barrier()
    else await mask(device)
    registrationReady = true
    return { jid, device, fingerprint: identity.fingerprint }
  }
  try { return await register() } catch (error) {
    if (!options.rejectInitialRotationPublish || !(error instanceof Error) ||
      error.message !== 'Fixture rejected publish before forwarding') throw error
    const device = await next.getLocalDeviceId()
    const fingerprint = await next.getOwnFingerprint()
    if (!device || !fingerprint) throw new Error('No local identity after rejected registration', { cause: error })
    void next.resumeSignedPreKeyMaintenance(() => {
      void register().catch((error: unknown) => { registrationFailure = error })
    })
    return { jid, device, fingerprint }
  }
}

async function mask(device: number): Promise<void> {
  const { pepAccessFor, removeOwnDevices } = await import(new URL('../../dist/devices.js', import.meta.url).href) as typeof deviceExports
  for (const version of versions.filter((candidate) => !options.formats.includes(candidate))) {
    const result = await removeOwnDevices(pepAccessFor(client), jid, version, [device])
    if (result.removed[0] !== device) throw new Error('The capability mask did not remove the device from PEP')
  }
  await client.barrier()
}

const archiveCopies: Array<{ archiveId?: string; queryId: string | undefined; origin: string | undefined }> = []
const wireId = (stanza: Element) => stanza.getChild('origin-id', NS_STANZA_ID)?.attrs.id ?? stanza.attrs.id
const messages: Message[] = []
const received: Array<{ stanza: Element; carbon: Wire['carbon'] }> = []
const outgoing: Element[] = []
const waiting = new Map<string, (message: Message) => void>()
const deliveredContent = (message: Message, body: string) =>
  message.body === body && protocolId !== undefined && message.securityContext?.protocolId === protocolId
const unwatch = [
  client.subscribe('chat:message-unconfirmed', ({ messageId }) => { unconfirmed.push(messageId) }),
  client.subscribe('connection:session', ({ kind }) => {
    if (kind === 'fresh') available.clear()
    sessions.push(kind)
  }),
  client.subscribe('chat:message', ({ message }) => {
    messages.push(message)
    // The SDK-only contact emulates a receipt-capable peer. The Android run
    // uses Conversations' own receipt handling without a driver command.
    if (process.env.OMEMO_SERVER_CRASH === '1' && options.resource === 'phone' && !message.isOutgoing &&
        protocolId && message.securityContext?.protocolId === protocolId) {
      const request = received.find(({ stanza, carbon }) => !carbon && stanza.attrs.id === (message.originId ?? message.id) &&
        stanza.attrs.from?.split('/')[0] === message.conversationId && stanza.getChild('request', NS_RECEIPTS))
      if (request) void client.acknowledge(request.stanza.attrs.from, request.stanza.attrs.id)
    }
    waiting.get(message.originId ?? message.id)?.(message)
  }),
  client.onStanza((incoming) => {
    if (incoming.is('presence') && incoming.attrs.from) {
      if (!incoming.attrs.type) available.add(incoming.attrs.from)
      if (incoming.attrs.type === 'unavailable') available.delete(incoming.attrs.from)
    }
    if (!incoming.is('message')) return
    // Chat replaces the encrypted elements in the incoming stanza when it decrypts.
    const stanza = parse(incoming.toString())
    const result = stanza.getChild('result', NS_MAM)
    const archived = result?.getChild('forwarded', NS_FORWARD)?.getChild('message')
    if (archived) { archiveCopies.push({ archiveId: result?.attrs.id, queryId: result?.attrs.queryid, origin: wireId(archived) }); return }
    for (const kind of ['sent', 'received'] as const) {
      const inner = stanza.getChild(kind, NS_CARBONS)?.getChild('forwarded', NS_FORWARD)?.getChild('message')
      if (inner) {
        received.push({ stanza: inner, carbon: kind })
        return
      }
    }
    received.push({ stanza, carbon: null })
  }),
  subscribeDiagnostics((event) => {
    if (event.kind === 'application-stanza-out' && event.stanza.is('message')) {
      outgoing.push(event.stanza)
    }
  }, { kinds: ['application-stanza-out'] }),
]

// An automatic key confirmation can race a user send. Keep every body,
// origin ID and encrypted payload in the observed message sequence.
function isEmptyReply(stanza: Element): boolean {
  const encrypted = stanza.getChildren('encrypted')
  return !stanza.getChild('body') && !stanza.getChild('origin-id', NS_STANZA_ID) &&
    encrypted.length === 1 && Object.values(protocols).some(ns => encrypted[0].getNS() === ns) &&
    !!encrypted[0].getChild('header') && !encrypted[0].getChild('payload')
}

function summarize(stanza: Element, carbon: Wire['carbon'], content: Content, inspectExchange = false): Wire {
  const format: Protocol[] = []
  const recipients: Wire['recipients'] = { omemo2: [], legacy: [] }
  for (const child of stanza.getChildren('encrypted')) {
    const version = versions.find((candidate) => child.getNS() === protocols[candidate])
    if (!version) continue
    format.push(version)
    const header = child.getChild('header')
    const keyGroups = version === 'legacy' ? (header ? [header] : []) : header?.getChildren('keys') ?? []
    for (const group of keyGroups) {
      for (const key of group.getChildren('key')) {
        recipients[version].push({ device: Number(key.attrs.rid), ...(group.attrs.jid && { jid: group.attrs.jid }),
          ...(inspectExchange && { keyExchange: ['true', '1'].includes(version === 'legacy' ? key.attrs.prekey : key.attrs.kex) }) })
      }
    }
  }
  const wireText = stanza.toString()
  const clear = [content.body, content.attachment?.url, content.attachment?.name, 'aesgcm://',
    content.attachment?.encryption && Buffer.from(content.attachment.encryption.key).toString('hex')]
  const hasClearAttachment = stanza.children.some((element) => typeof element !== 'string' && (
    element.is('x', NS_OOB) || element.is('file', NS_FILE_METADATA) ||
    (element.is('fallback', NS_FALLBACK) && element.attrs.for === NS_OOB)
  ))
  return { carbon, format, recipients, hasClearContent: clear.some((part) => part && wireText.includes(part)), hasClearAttachment }
}

async function waitForMessage({ id, body }: PeerRequests['wait']['input']): Promise<{ received: true }> {
  if (!messages.some((message) => (message.originId ?? message.id) === id && deliveredContent(message, body))) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error('SDK did not emit the expected message before the deadline'))
      }, 8_000)
      waiting.set(id, (message) => {
        if (!deliveredContent(message, body)) return
        clearTimeout(timer)
        waiting.delete(id)
        resolve()
      })
    })
  }
  return { received: true }
}

// Never print a body in an assertion or include it in kept scenario observations.
function matchingOrdinals(input: Message[], expected: Sample[]): number[] {
  return input.map((message) => {
    const index = expected.findIndex(({ id, body }) => (message.originId ?? message.id) === id && deliveredContent(message, body))
    return index < 0 ? 0 : index + 1
  })
}

let locked = false
let blockedReads = 0
// Faults apply only to this worker's disposable SDK outbox. Preserve the
// committed bytes so a succeeding read can prove recovery without reseeding.
let outboxFault: 'locked' | 'truncated' | 'lost-response' | undefined
const handlers: { [K in keyof PeerRequests]: (input: PeerRequests[K]['input']) => Promise<PeerRequests[K]['output']> } = {
  async connect() {
    if (options.directory) {
      const { PeerStorage } = await import(new URL('./peerStorage.ts', import.meta.url).href) as typeof import('./peerStorage')
      class ObservedStorage extends PeerStorage {
        override async get(key: string) {
          if (locked) {
            blockedReads++
            throw new Error('e2ee-keychain-unavailable: fixture locked')
          }
          if (!key.startsWith('fluux/outbox/')) return super.get(key)
          if (outboxFault === 'locked') throw new Error('Fixture keychain unavailable')
          const bytes = await super.get(key)
          return bytes && outboxFault === 'truncated' ? bytes.slice(0, -1) : bytes
        }

        override async put(key: string, value: Uint8Array): Promise<void> {
          await super.put(key, value)
          if (key.startsWith('fluux/outbox/') && outboxFault === 'lost-response') {
            throw new Error('Fixture interrupted after outbox commit')
          }
          if (key.includes('\0session/')) sessionWrites++
        }
      }
      const storage = new ObservedStorage(options.directory)
      client.setE2EEStorageBackend(storage)
      if (options.desktopOutbox) client.setE2EEStorageBackend(storage, 'omemo:2')
    }
    await client.connect({ jid: `${jid}/${options.resource}`, password: `pw-${options.user}-1`, server: await endpoint(), skipDiscovery: true })
    return enable(false)
  },
  async send(content) {
    const start = outgoing.length
    let id: string | undefined
    let code: string | undefined
    try {
      id = await client.messages.sendMessage(content.to, content.body, { attachment: content.attachment })
    } catch (error) {
      const { name, code: errorCode } = error as { name?: string; code?: string }
      code = errorCode ?? name ?? 'unknown-error'
    }
    const sent = outgoing.slice(start).filter(stanza => !isEmptyReply(stanza))
    return { id, code, captionId: sent[1]?.attrs.id, outgoing: sent.map(stanza => summarize(stanza, null, content, content.inspectExchange)) }
  },
  async deliveryReceipts({ peer, id }) {
    await client.messages.flushDeliveryReceipts()
    return received.flatMap(({ stanza, carbon }) => {
      if (carbon === 'sent' || stanza.attrs.from?.split('/')[0] !== peer ||
          stanza.getChild('received', NS_RECEIPTS)?.attrs.id !== id) return []
      return [carbon ?? 'direct'] as const
    })
  },
  async claims() { return client.claims() },
  async recovery(action) {
    if (action === 'hold' || action === 'race') recoveryGate = gate()
    if (action === 'race') successorGate = gate()
    if (action === 'contend' || action === 'release') {
      successorGate?.release()
      successorGate = undefined
    }
    if (typeof action === 'object') {
      if (!race.waitingRoot || !retryPause || retryPause.waiting) throw new Error('Expected a waiting contender')
      retryPause.id = action.pauseBefore
    }
    if (action === 'release' || action === 'resume-archive' || typeof action === 'object') {
      recoveryGate?.release()
      recoveryGate = undefined
    }
    if (action === 'release') retryPause?.gate.release()
    return { ...race, reading: recoveryReading, conflicts: recoveryConflicts, paused: !!retryPause?.waiting, deletes: recoveryDeletes }
  },
  async outbox(to) { return client.messages.loadEncryptedOutbox(to) },
  async importOutbox({ to, rows, loseResponse }) {
    if (loseResponse) outboxFault = 'lost-response'
    try { await client.messages.saveEncryptedOutbox(to, rows) } finally { outboxFault = undefined }
  },
  async retireOutbox(to) {
    const rows = await client.messages.loadEncryptedOutbox(to)
    await client.messages.clearEncryptedOutbox(to, rows[0].id)
  },
  async reconcile({ to, messages: supplied, pauseBefore, pauseAt, recoverArchiveGap, readFault }) {
    outboxFault = readFault
    let messages: Sample[]
    try { messages = supplied ?? await client.messages.loadEncryptedOutbox(to) } finally { outboxFault = undefined }
    if (pauseAt !== undefined) pauseBefore = messages[pauseAt].id
    if (pauseBefore) retryPause = { id: pauseBefore, waiting: false, gate: gate() }
    const start = outgoing.length
    const result = await manualQuery.run(new Set<string>(), () => client.messages.reconcileEncryptedBurst(to, messages, {
      recoverArchiveGap,
      requestDeliveryReceipts: process.env.OMEMO_SERVER_CRASH === '1' || ['server-crash', 'receipt-restart'].includes(process.env.OMEMO_ANDROID ?? ''),
      authoritativeResourceDiscovery: process.env.OMEMO_LIVE_CLAIMS === '1' ||
        process.env.OMEMO_ANDROID === 'owner-crash' || process.env.OMEMO_ANDROID === 'owner-reconnect' ||
        process.env.OMEMO_ANDROID === 'competing-takeover' || process.env.OMEMO_ANDROID === 'cascading-crash' ||
        process.env.OMEMO_ANDROID === 'cascading-reconnect' || process.env.OMEMO_ANDROID === 'server-restart' ||
        ['server-crash', 'receipt-restart'].includes(process.env.OMEMO_ANDROID ?? ''),
    }))
    await client.barrier()
    const sent = outgoing.slice(start).filter(stanza => stanza.attrs.to === to && !isEmptyReply(stanza) &&
      (stanza.getChild('body') || stanza.getChild('encrypted')))
    return {
      ...result, wireIds: sent.map(wireId),
      outgoing: sent.map(stanza => summarize(stanza, null, messages.find(row => row.id === wireId(stanza))!)),
    }
  },
  async keychain(action) {
    if (action === 'lock') locked = true
    if (action === 'unlock') locked = false
    return blockedReads
  },
  async burst({ to, bodies, cutAfter, persist }) {
    if (cutAfter !== undefined) {
      const [upstream] = transport.values()
      if (!upstream || transport.size !== 1 || cutAfter < 1 || cutAfter >= bodies.length) {
        throw new Error('Expected one loopback connection and a split within the burst')
      }
      if (!client.getStreamManagementState()?.id) throw new Error('Stream management is unavailable')
      await client.acknowledgeSetup()
      sessions.length = 0
      unconfirmed.length = 0
      burstCut = { to, after: cutAfter, count: 0, upstream, forward: gate() }
    }
    const start = outgoing.length
    // Promise.all returns input order. Measure actual transmission separately
    // from the SDK observer, including any unexpected cleartext fallback.
    let ids: string[]
    try {
      ids = persist ? await client.messages.sendEncryptedBurst(to, bodies)
        : await Promise.all(bodies.map(body => client.messages.sendMessage(to, body)))
      if (cutAfter === undefined) await client.barrier()
    } finally {
      burstCut = undefined
    }
    const sent = outgoing.slice(start).filter(stanza => stanza.attrs.to === to && !isEmptyReply(stanza) &&
      (stanza.getChild('body') || stanza.getChild('encrypted')))
    return {
      ids,
      wireIds: sent.map(wireId),
      outgoing: sent.map((stanza, i) => summarize(stanza, null, { body: bodies[i] })),
    }
  },
  wait: waitForMessage,
  async slot({ name, size }) {
    await client.server.discoverHttpUploadService()
    return client.server.requestUploadSlot(name, size, 'application/octet-stream')
  },
  async attachment({ peer, id, captionId }) {
    const timeline = chatStore.getState().messages.get(peer) ?? []
    const matches = timeline.filter(m => (m.originId ?? m.id) === id)
    if (matches.length !== 1) throw new Error('Expected one attachment in the SDK timeline')
    const [file] = matches
    const caption = timeline[timeline.indexOf(file) + 1]
    if (!caption || (caption.originId ?? caption.id) !== captionId) {
      throw new Error('Expected the caption immediately after the attachment')
    }
    if (!file.isOutgoing && file.securityContext?.protocolId === protocolId) return file.attachment
  },
  async incomingId({ from, body }) {
    const message = messages.find(m => !m.isOutgoing && m.conversationId === from && deliveredContent(m, body))
    return message?.originId ?? message?.id
  },
  async observe(content) {
    await client.barrier()
    await client.messages.whenLiveDecryptsSettled()
    const events = messages.filter((message) => (message.originId ?? message.id) === content.id)
    const matching = events.filter((message) => deliveredContent(message, content.body))
    return {
      wire: received.filter(({ stanza }) => wireId(stanza) === content.id)
        .map(({ stanza, carbon }) => summarize(stanza, carbon, content, content.inspectExchange)),
      events: events.length,
      exposed: events.filter((message) => message.body === content.body).length +
        [...chatStore.getState().messages.values()].flat().filter((message) =>
          (message.originId ?? message.id) === content.id && message.body === content.body).length,
      notAddressedWithoutAttachment: events.filter((message) => message.attachment === undefined &&
        message.contentAvailability?.state === 'failed' && message.contentAvailability.reason === 'not-addressed').length,
      delivered: matching.length,
      outgoing: matching.filter((message) => message.isOutgoing).length,
      attachment: matching.filter(({ attachment }) => content.attachment !== undefined &&
        attachment?.url === content.attachment.url && isDeepStrictEqual(attachment.encryption, content.attachment.encryption) &&
        (options.formats.includes('omemo2')
          ? attachment.name === content.attachment.name && attachment.mediaType === content.attachment.mediaType && attachment.size === content.attachment.size
          : attachment.name === 'random.bin' && attachment.size === undefined)).length,
    }
  },
  async receivedIds(from) {
    return received.filter(({ stanza, carbon }) => !carbon && stanza.attrs.from?.split('/')[0] === from &&
      !isEmptyReply(stanza) && (stanza.getChild('body') || stanza.getChild('encrypted')))
      .map(({ stanza }) => wireId(stanza))
  },
  async sentCursor() { return outgoing.length },
  async sentSince({ from, to, allow }) {
    await client.barrier()
    return outgoing.slice(from).filter((stanza) => stanza.attrs.to === to && wireId(stanza) !== allow &&
      (stanza.getChild('body') || stanza.getChild('encrypted'))).length
  },
  async focus(peer) { chatStore.getState().setActiveConversation(peer) },
  async archive({ peer, expected: supplied }) {
    const expected = supplied ?? await client.messages.loadEncryptedOutbox(peer)
    const cursor = archiveCopies.length
    const queryIds = new Set<string>()
    const { messages: archived } = await manualQuery.run(queryIds, () => client.messages.queryMAM({ with: peer }))
    const ordinals = (copies: typeof archiveCopies) => copies.map(({ origin }) => expected.findIndex((sample) => sample.id === origin) + 1)
    // Automatic MAM can overlap the requested replay; only this call's pages prove it happened.
    const page = archiveCopies.slice(cursor).filter(({ queryId }) => queryId !== undefined && queryIds.has(queryId))
    return { readable: matchingOrdinals(archived, expected), wire: ordinals(page),
      archiveIds: page.map(copy => copy.archiveId), earlierWire: ordinals(archiveCopies.slice(0, cursor)) }
  },
  async timeline({ peer, expected }) {
    await client.barrier()
    await client.messages.whenLiveDecryptsSettled()
    return matchingOrdinals(chatStore.getState().messages.get(peer) ?? [], expected)
  },
  async trust(peer) {
    const { identities, listUnavailable } = await activePlugin().readPeerIdentities(peer)
    return { identities, listUnavailable: !!listUnavailable }
  },
  async decide({ peer, fingerprint, decision }) {
    const { identities } = await activePlugin().readPeerIdentities(peer)
    const row = identities.find((identity) => identity.fingerprint === fingerprint)
    if (!row) throw new Error('No matching peer identity to decide about')
    await activePlugin().setIdentityTrust(peer, row.id, decision)
  },
  async previousTrust(device) { return activePlugin().getStoredDeviceTrust(device) },
  async publishBoth() { await activePlugin().ensureIdentity(); await client.barrier() },
  async fault(input) { failedList = input },
  async retireLegacy({ deviceId, fingerprint }) {
    const { readOwnDeviceLists, removeOwnDevices, pepAccessFor } =
      await import(new URL('../../dist/devices.js', import.meta.url).href) as typeof deviceExports
    const pep = pepAccessFor(client)
    const current = activePlugin()
    const local = await current.getLocalDeviceId()
    const { legacy } = await readOwnDeviceLists(pep, jid)
    const device = legacy.ok && legacy.devices.find(entry => entry.id === deviceId)
    if (!local || local === deviceId || !device || device.fingerprint !== fingerprint) {
      throw new Error('Expected the previous phone on this account')
    }
    // Same confirmed-key removal and optional refusal as OmemoDevicesSection.
    const results = await Promise.all(versions.map(version =>
      removeOwnDevices(pep, jid, version, [deviceId], { fingerprint, otherVersion: version !== 'legacy' })))
    if (!results.some(result => result.removed.includes(deviceId))) throw new Error('Device was not removed')
    await current.refuseOwnFingerprint(fingerprint, { deviceId, label: device.label, inactiveSince: Date.now() })
    await client.barrier()
  },
  async publication(devices) {
    const { readOwnDeviceLists, pepAccessFor } = await import(new URL('../../dist/devices.js', import.meta.url).href) as typeof deviceExports
    const pep = pepAccessFor(client)
    const { omemo2, legacy } = await readOwnDeviceLists(pep, jid, { withFingerprints: false })
    if (!omemo2.ok || !legacy.ok) throw new Error('Could not read both own lists')
    const modernBundles = await pep.query(jid, `${protocols.omemo2}:bundles`)
    const legacyBundles = await Promise.all(devices.map(async (device) => {
      try {
        return (await pep.query(jid, `${protocols.legacy}.bundles:${device}`)).some(({ id }) => id === 'current')
      } catch (error) {
        if (error instanceof Error && (error as Error & { condition?: string }).condition === 'item-not-found') return false
        throw error
      }
    }))
    return {
      omemo2: { listed: omemo2.devices.map(({ id }) => id).sort(),
        bundles: devices.map((device) => modernBundles.some(({ id }) => id === String(device))) },
      legacy: { listed: legacy.devices.map(({ id }) => id).sort(), bundles: legacyBundles },
    }
  },
  mask,
  async bundle(input) { return client.readBundle(input) },
  async legacyRotation(action) {
    if (!options.legacyRotation || !pluginStorage) throw new Error('Legacy rotation fixture is disabled')
    if (action !== 'status') {
      legacyNow = legacyStart + legacyPeriod + (action === 'rotate' ? 0 : action)
      await activePlugin().resumeSignedPreKeyMaintenance()
    }
    const { PluginStorageOmemoStore } = await import(new URL('../store.ts', import.meta.url).href) as typeof import('../store')
    const store = new PluginStorageOmemoStore(pluginStorage)
    const state = await store.legacySignedPreKeyRotation.load()
    if (!state || state.pending) throw new Error('Legacy rotation did not commit')
    const offset = 0x1_0000_0000
    return { retained: state.previous?.key.id === 1, sessionWrites,
      preKeys: (await store.listPreKeyIds()).filter(id => id >= offset).map(id => id - offset).sort((a, b) => a - b) }
  },
  async legacyExchange({ id, device }) {
    const key = received.find(({ stanza }) => wireId(stanza) === id)?.stanza
      .getChild('encrypted', protocols.legacy)?.getChild('header')?.getChildren('key')
      .find(entry => Number(entry.attrs.rid) === device)
    if (!key || !['true', '1'].includes(key.attrs.prekey)) throw new Error('Missing legacy first exchange')
    return key.text()
  },
  async rotationFault(fault) {
    publishFault = fault
    releaseAcknowledgement?.()
    releaseAcknowledgement = undefined
  },
  async rotationSnapshot() {
    if (registrationFailure) throw registrationFailure
    if (!pluginStorage) throw new Error('Fixture plugin storage is unavailable')
    const offset = options.legacyRotation ? 0x1_0000_0000 : 0
    const raw = await pluginStorage.get(options.legacyRotation ? 'legacy/signed-prekeys' : 'omemo2/signed-prekeys')
    const state = raw && JSON.parse(new TextDecoder().decode(raw)) as import('@fluux/omemo').SignedPreKeyRotationState
    return { active: state ? state.active.id : undefined, pending: state ? state.pending?.id : undefined,
      confirmedAt: state ? state.confirmedAt : undefined, previous: state ? state.previous?.key.id : undefined,
      expiresAt: state ? state.previous?.expiresAt : undefined, attempts,
      originalSlot: !!(await pluginStorage.get('spk/' + (offset + 1))), awaitingAcknowledgement, registrationReady, sessionWrites,
      preKeys: (await pluginStorage.list('pk/')).map((key) => Number(key.slice(3)) - offset).filter((id) => id >= 0 && id < 0x1_0000_0000).sort((a, b) => a - b) }
  },
  async rotateAt(time) {
    if (rotationClock === undefined) throw new Error('Fixture clock was not enabled')
    rotationClock = time
    await activePlugin().resumeSignedPreKeyMaintenance()
  },
  async network(action) {
    if (action === 'cut') {
      const [socket] = transport.keys()
      if (!burstCut || transport.get(socket) !== burstCut.upstream) throw new Error('Expected an active burst')
      // The server observed the prefix. Stop forwarding client bytes before
      // letting the remaining writes reach the SDK's real WebSocket.
      socket.pause()
      burstCut.forward.release()
    } else if (action === 'pause') {
      listGate = undefined
      observedOffline = false
      offlineGate = gate()
    } else if (action === 'resume') {
      offlineGate?.release()
      offlineGate = undefined
    } else if (action === 'release') {
      // Keep counting any extra discovery until the sender finishes.
      listGate?.release()
    } else if (typeof action === 'object') {
      missedPeer = action.peer
      replies.clear()
      reads.omemo2 = reads.legacy = 0
      listGate = { ...gate(), hold: action.hold, failures: action.failures ?? 0 }
    }
    return { offline: observedOffline, available: [...available], sessions, unconfirmed, replies: [...replies].sort(), reads }
  },
  async reconnectAt(time) {
    if (rotationClock === undefined || !transport.size || !client.e2ee) throw new Error('No rotation transport to reconnect')
    const manager = client.e2ee
    const previousConnections = transportConnections
    const statuses: string[] = []
    let observedDisconnect = false
    const reconnected = await new Promise<PeerRequests['reconnectAt']['output']>((resolve, reject) => {
      const stop = client.subscribe('connection:status', ({ status }) => {
        statuses.push(status)
        if (status !== 'online') {
          observedDisconnect = true
          observedOffline = true
          activePlugin().pauseSignedPreKeyMaintenance()
        } else if (observedDisconnect && transportConnections > previousConnections) {
          clearTimeout(timeout)
          stop()
          if (manager !== client.e2ee) reject(new Error('Reconnect replaced the SDK manager'))
          else void activePlugin().resumeSignedPreKeyMaintenance().then(() => resolve({ sameManager: true, observedDisconnect }), reject)
        }
      })
      const timeout = setTimeout(() => {
        stop()
        reject(new Error(`Real transport did not reconnect (connections: ${transportConnections}; statuses: ${statuses.join(', ')})`))
      }, 20_000)
      rotationClock = time
      for (const socket of transport.keys()) socket.resetAndDestroy()
    })
    await client.barrier()
    return reconnected
  },
  async holdFirst({ to, body, device, select }) {
    const capture: NonNullable<ReturnType<typeof holding.getStore>> = { to, select }
    const id = await holding.run(capture, () => client.messages.sendMessage(to, body))
    const stanza = capture.stanza
    const key = stanza?.getChild('encrypted', protocols.omemo2)?.getChild('header')?.getChildren('keys')
      .find((group) => group.attrs.jid === to)?.getChildren('key').find((entry) => Number(entry.attrs.rid) === device)
    if (!id || !stanza || !key || key.attrs.kex !== 'true') throw new Error('Expected a held first exchange to the specified device')
    held.set(id, stanza)
    return { id, exchange: key.text(), wire: summarize(stanza, null, { body }) }
  },
  async releaseFirst(id) {
    const stanza = held.get(id)
    if (!stanza) throw new Error('The peer did not hold this message')
    held.delete(id)
    await client.sendRawXml(stanza.toString())
    await client.barrier()
  },
  async disable() {
    const current = activePlugin()
    await current.withdrawIdentity()
    await client.e2ee?.unregister(current.descriptor.id)
    plugin = undefined
    await client.barrier()
  },
  enable,
  async disconnect() {
    successorGate?.release()
    recoveryGate?.release()
    retryPause?.gate.release()
    burstCut?.forward.release()
    offlineGate?.release()
    listGate?.release()
    plugin?.pauseSignedPreKeyMaintenance()
    releaseAcknowledgement?.()
    unwatch.forEach((stop) => stop())
    try { await client.disconnect({ invalidateFastToken: true }) } finally {
      client.destroy()
      for (const socket of transport.keys()) socket.destroy()
      if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
}

port.on('message', async <K extends keyof PeerRequests>({ seq, kind, input }: { seq: number; kind: K; input: PeerRequests[K]['input'] }) => {
  try {
    port.postMessage({ seq, value: await handlers[kind](input) })
  } catch (error) {
    port.postMessage({ seq, error: error instanceof Error ? error.message : 'Peer command failed' })
  }
})
