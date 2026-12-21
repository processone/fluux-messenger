import { parentPort, workerData } from 'node:worker_threads'
import { XMPPClient, chatStore, setLogSink, type FileAttachment, type Message } from '@fluux/sdk/core'
import { OmemoAccount } from '@fluux/omemo'
import { subscribeDiagnostics, type IdentityTrustDecision, type PluginContext } from '@fluux/sdk'
import { parse } from 'ltx'
import { NS_CARBONS, NS_FILE_METADATA, NS_FALLBACK, NS_FORWARD, NS_OOB, NS_PING, NS_STANZA_ID, xml, type Element } from '@fluux/sdk/xmpp'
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
  directory?: string
  reuseDeviceId?: number
  opportunistic?: boolean
}

type Identity = { jid: string; device: number; fingerprint: string }
type TrustRow = Pick<pluginExports.OmemoPeerIdentity, 'deviceId' | 'fingerprint' | 'trust' | 'usedForEncryption' | 'inactiveSince' | 'notUsedReason' | 'version'>
type Sample = { id: string; body: string }
type Content = { body: string; attachment?: FileAttachment }
type Wire = {
  carbon: 'sent' | 'received' | null
  format: Protocol[]
  recipients: Record<Protocol, { device: number; jid?: string }[]>
  hasClearContent: boolean
  hasClearAttachment: boolean
}

export interface PeerRequests {
  connect: { input: undefined; output: Identity }
  send: { input: Content & { to: string }; output: { id?: string; code?: string; outgoing: Wire[] } }
  wait: { input: { id: string; body: string }; output: { received: true } }
  observe: { input: Content & { id: string }; output: { wire: Wire[]; events: number; delivered: number; outgoing: number; attachment: number; notAddressedWithoutAttachment: number } }
  focus: { input: string; output: void }
  archive: { input: { peer: string; expected: Sample[] }; output: number[] }
  timeline: { input: { peer: string; expected: Sample[] }; output: number[] }
  trust: { input: string; output: { identities: TrustRow[]; listUnavailable: boolean } }
  decide: { input: { peer: string; fingerprint: string; decision: IdentityTrustDecision }; output: void }
  previousTrust: { input: { jid: string; deviceId: string; fingerprint: string }; output: Awaited<ReturnType<pluginExports.OmemoPlugin['getStoredDeviceTrust']>> }
  publishBoth: { input: undefined; output: void }
  fault: { input: { peer: string; version: Protocol } | null; output: void }
  ownLists: { input: undefined; output: Record<Protocol, number[]> }
  disable: { input: undefined; output: void }
  enable: { input: undefined; output: Identity }
  disconnect: { input: undefined; output: undefined }
}

const port = parentPort
if (!port) throw new Error('The live messaging peer must run in its own worker')
const options = workerData as PeerOptions
setLogSink(() => undefined)

let failedList: PeerRequests['fault']['input'] = null
class LiveClient extends XMPPClient {
  protected override async sendIQ(iq: Element, timeoutMs?: number): Promise<Element> {
    // Fail exactly the selected list read at the SDK transport boundary; the plugin still
    // processes real PEP replies for the other list and for all reads after recovery.
    if (failedList && iq.attrs.to === failedList.peer && iq.attrs.type === 'get' &&
      iq.getChild('pubsub', 'http://jabber.org/protocol/pubsub')?.getChild('items')?.attrs.node === listNodes[failedList.version]) {
      throw new Error('Fixture list request unavailable')
    }
    return super.sendIQ(iq, timeoutMs)
  }

  async barrier(): Promise<void> {
    await this.sendIQ(xml('iq', { type: 'get' }, xml('ping', { xmlns: NS_PING })), 5_000)
  }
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

async function enable(): Promise<Identity> {
  const { OmemoPlugin } = await import(new URL('../../dist/index.js', import.meta.url).href) as typeof pluginExports
  const { pepAccessFor, removeOwnDevices } = await import(new URL('../../dist/devices.js', import.meta.url).href) as typeof deviceExports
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
      await super.init(ctx)
    }
  }
  const next = new LivePlugin()
  protocolId = next.descriptor.id
  if (!client.e2ee) throw new Error('No SDK encryption manager after connect')
  await client.e2ee.register(next)
  plugin = next
  reuseDeviceId = undefined
  client.e2ee.setSendPolicy(options.opportunistic ? 'opportunistic' : 'strict')
  const identity = await next.ensureIdentity()
  const device = Number(identity.devices?.[0]?.deviceId)
  if (!Number.isSafeInteger(device) || device <= 0) throw new Error('No published device ID')
  for (const version of versions.filter((candidate) => !options.formats.includes(candidate))) {
    const result = await removeOwnDevices(pepAccessFor(client), jid, version, [device])
    if (result.removed[0] !== device) throw new Error('The capability mask did not remove the device from PEP')
  }
  await client.barrier()
  return { jid, device, fingerprint: identity.fingerprint }
}
const messages: Message[] = []
const received: Array<{ stanza: Element; carbon: Wire['carbon'] }> = []
const outgoing: Element[] = []
const waiting = new Map<string, (message: Message) => void>()
const deliveredContent = (message: Message, body: string) =>
  message.body === body && protocolId !== undefined && message.securityContext?.protocolId === protocolId
const unwatch = [
  client.subscribe('chat:message', ({ message }) => {
    messages.push(message)
    waiting.get(message.originId ?? message.id)?.(message)
  }),
  client.onStanza((incoming) => {
    if (!incoming.is('message')) return
    // Chat replaces the encrypted elements in the incoming stanza when it decrypts.
    const stanza = parse(incoming.toString())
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

function summarize(stanza: Element, carbon: Wire['carbon'], content: Content): Wire {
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
        recipients[version].push({ device: Number(key.attrs.rid), ...(group.attrs.jid && { jid: group.attrs.jid }) })
      }
    }
  }
  const wireText = stanza.toString()
  const clear = [content.body, content.attachment?.url, content.attachment?.name]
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

const handlers: { [K in keyof PeerRequests]: (input: PeerRequests[K]['input']) => Promise<PeerRequests[K]['output']> } = {
  async connect() {
    if (options.directory) {
      const { PeerStorage } = await import(new URL('./peerStorage.ts', import.meta.url).href) as typeof import('./peerStorage')
      client.setE2EEStorageBackend(new PeerStorage(options.directory))
    }
    await client.connect({ jid: `${jid}/${options.resource}`, password: `pw-${options.user}-1`, server: options.ws, skipDiscovery: true })
    return enable()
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
    return { id, code, outgoing: outgoing.slice(start).map((stanza) => summarize(stanza, null, content)) }
  },
  wait: waitForMessage,
  async observe(content) {
    await client.barrier()
    await client.messages.whenLiveDecryptsSettled()
    const events = messages.filter((message) => (message.originId ?? message.id) === content.id)
    const matching = events.filter((message) => deliveredContent(message, content.body))
    return {
      wire: received.filter(({ stanza }) => (stanza.getChild('origin-id', NS_STANZA_ID)?.attrs.id ?? stanza.attrs.id) === content.id)
        .map(({ stanza, carbon }) => summarize(stanza, carbon, content)),
      events: events.length,
      notAddressedWithoutAttachment: events.filter((message) => message.attachment === undefined &&
        message.contentAvailability?.state === 'failed' && message.contentAvailability.reason === 'not-addressed').length,
      delivered: matching.length,
      outgoing: matching.filter((message) => message.isOutgoing).length,
      attachment: matching.filter(({ attachment }) => content.attachment !== undefined &&
        attachment?.url === content.attachment.url && attachment.name === content.attachment.name &&
        attachment.mediaType === content.attachment.mediaType && attachment.size === content.attachment.size).length,
    }
  },
  async focus(peer) { chatStore.getState().setActiveConversation(peer) },
  async archive({ peer, expected }) {
    const { messages: archived } = await client.messages.queryMAM({ with: peer })
    return matchingOrdinals(archived, expected)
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
  async ownLists() {
    const { readOwnDeviceLists, pepAccessFor } = await import(new URL('../../dist/devices.js', import.meta.url).href) as typeof deviceExports
    const { omemo2, legacy } = await readOwnDeviceLists(pepAccessFor(client), jid, { withFingerprints: false })
    if (!omemo2.ok || !legacy.ok) throw new Error('Could not read both own lists')
    return { omemo2: omemo2.devices.map(({ id }) => id), legacy: legacy.devices.map(({ id }) => id) }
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
    unwatch.forEach((stop) => stop())
    try { await client.disconnect({ invalidateFastToken: true }) } finally { client.destroy() }
  },
}

port.on('message', async <K extends keyof PeerRequests>({ seq, kind, input }: { seq: number; kind: K; input: PeerRequests[K]['input'] }) => {
  try {
    port.postMessage({ seq, value: await handlers[kind](input) })
  } catch (error) {
    port.postMessage({ seq, error: error instanceof Error ? error.message : 'Peer command failed' })
  }
})
