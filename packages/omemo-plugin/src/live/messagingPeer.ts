import { parentPort, workerData } from 'node:worker_threads'
import { XMPPClient, setLogSink, type FileAttachment, type Message } from '@fluux/sdk/core'
import { subscribeDiagnostics } from '@fluux/sdk'
import { parse } from 'ltx'
import { NS_CARBONS, NS_FILE_METADATA, NS_FALLBACK, NS_FORWARD, NS_OOB, NS_PING, NS_STANZA_ID, xml, type Element } from '@fluux/sdk/xmpp'
import type * as pluginExports from '../index'
import type * as deviceExports from '../devices'

const protocols = { omemo2: 'urn:xmpp:omemo:2', legacy: 'eu.siacs.conversations.axolotl' } as const
export type Protocol = keyof typeof protocols
const versions = Object.keys(protocols) as Protocol[]

export interface PeerOptions {
  ws: string
  user: string
  resource: string
  formats: Protocol[]
}

type Content = { body: string; attachment?: FileAttachment }
type Wire = {
  carbon: 'sent' | 'received' | null
  format: Protocol[]
  recipients: Record<Protocol, { device: number; jid?: string }[]>
  hasClearContent: boolean
  hasClearAttachment: boolean
}

export interface PeerRequests {
  connect: { input: undefined; output: { jid: string; device: number } }
  send: { input: Content & { to: string }; output: { id?: string; code?: string; outgoing: Wire[] } }
  wait: { input: { id: string; body: string }; output: { received: true } }
  observe: { input: Content & { id: string }; output: { wire: Wire[]; events: number; delivered: number; outgoing: number; attachment: number; notAddressedWithoutAttachment: number } }
  disconnect: { input: undefined; output: undefined }
}

const port = parentPort
if (!port) throw new Error('The live messaging peer must run in its own worker')
const options = workerData as PeerOptions
setLogSink(() => undefined)

class LiveClient extends XMPPClient {
  async barrier(): Promise<void> {
    await this.sendIQ(xml('iq', { type: 'get' }, xml('ping', { xmlns: NS_PING })), 5_000)
  }
}

const client = new LiveClient()
let protocolId: string | undefined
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

const handlers: { [K in keyof PeerRequests]: (input: PeerRequests[K]['input']) => Promise<PeerRequests[K]['output']> } = {
  async connect() {
    // Use packaged entries inside each worker so every device has its own SDK stores.
    const { OmemoPlugin } = await import(new URL('../../dist/index.js', import.meta.url).href) as typeof pluginExports
    const { pepAccessFor, removeOwnDevices } = await import(new URL('../../dist/devices.js', import.meta.url).href) as typeof deviceExports
    const jid = `${options.user}@localhost`
    await client.connect({ jid: `${jid}/${options.resource}`, password: `pw-${options.user}-1`, server: options.ws, skipDiscovery: true })
    const plugin = new OmemoPlugin()
    protocolId = plugin.descriptor.id
    if (!client.e2ee) throw new Error('No SDK encryption manager after connect')
    await client.e2ee.register(plugin)
    client.e2ee.setSendPolicy('strict')
    const identity = await plugin.ensureIdentity()
    const device = Number(identity.devices?.[0]?.deviceId)
    if (!Number.isSafeInteger(device) || device <= 0) throw new Error('No published device ID')
    for (const version of versions.filter((candidate) => !options.formats.includes(candidate))) {
      const result = await removeOwnDevices(pepAccessFor(client), jid, version, [device])
      if (result.removed[0] !== device) throw new Error('The capability mask did not remove the device from PEP')
    }
    await client.barrier()
    return { jid, device }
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
  async disconnect() {
    unwatch.forEach((stop) => stop())
    try { await client.disconnect() } finally { client.destroy() }
  },
}

port.on('message', async <K extends keyof PeerRequests>({ seq, kind, input }: { seq: number; kind: K; input: PeerRequests[K]['input'] }) => {
  try {
    port.postMessage({ seq, value: await handlers[kind](input) })
  } catch (error) {
    port.postMessage({ seq, error: error instanceof Error ? error.message : 'Peer command failed' })
  }
})
