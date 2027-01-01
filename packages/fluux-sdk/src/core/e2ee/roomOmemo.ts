import { xml, type Element } from '@xmpp/client'
import { getBareJid, getResource, validateBareJid } from '../jid'
import { NS_DELAY, NS_MUC_USER, NS_OCCUPANT_ID, NS_STANZA_ID } from '../namespaces'
import type { StoreBindings } from '../types'
import type { E2EEManager } from './E2EEManager'
import type { InboundSource, SecurityContext } from './types'

const modern = 'urn:xmpp:omemo:2'
const legacy = 'eu.siacs.conversations.axolotl'
const envelope = (el: Element) => el.is('encrypted', modern) || el.is('encrypted', legacy)

export function isRoomOmemo(stanza: Element): boolean {
  return stanza.attrs.type === 'groupchat' && stanza.children.some(c => typeof c !== 'string' && envelope(c))
}

export interface RoomText {
  body: string
  securityContext: SecurityContext
  authoredAt?: Date
}
interface Echo extends RoomText {
  wire: string
  expires: number
}

// An echo is not encrypted to the sending installation. Match the complete
// envelopes as well as the sender and origin, even when the server rewrites id.
const sent = new WeakMap<E2EEManager, Map<string, Echo>>()
function wire(stanza: Element): string {
  function canonical(el: Element): unknown {
    return [el.name, Object.entries(el.attrs).sort(), el.children.map(c => typeof c === 'string' ? c : canonical(c))]
  }
  return JSON.stringify(stanza.children.filter((c): c is Element => typeof c !== 'string' && envelope(c)).map(canonical))
}

export function rememberRoomSend(manager: E2EEManager, stanza: Element, body: string,
  localDevice: SecurityContext['authenticatedDevice']): () => void {
  const echoes = sent.get(manager) ?? new Map<string, Echo>()
  sent.set(manager, echoes)
  const key = JSON.stringify([stanza.attrs.to, stanza.attrs.id])
  const entry: Echo = {
    wire: wire(stanza), body, expires: Date.now() + 120_000,
    securityContext: { protocolId: 'omemo:2', trust: 'tofu', authenticatedDevice: localDevice },
  }
  echoes.set(key, entry)
  if (echoes.size > 128) echoes.delete(echoes.keys().next().value!)
  const expires = entry.expires
  const forget = () => { if (echoes.get(key)?.expires === expires) echoes.delete(key) }
  const timer = setTimeout(forget, 120_000)
  return () => { clearTimeout(timer); forget() }
}

// A sealed room stanza is never replayed after an interruption, because the
// room's members or devices may have changed. Its text stays with the queued
// stanza, in memory only, so it can be offered back for a fresh send.
const queuedTexts = new WeakMap<Element, string>()
export function rememberQueuedRoomText(stanza: Element, body: string): void {
  queuedTexts.set(stanza, body)
}
export function queuedRoomText(stanza: Element): string | undefined {
  return queuedTexts.get(stanza)
}

const outgoing = new WeakMap<Element, boolean>()
export function roomOutgoing(stanza: Element): boolean | undefined {
  return outgoing.get(stanza)
}

export interface RoomInput {
  roomStore?: Pick<StoreBindings['room'], 'getRoom' | 'getMessage' | 'getMessageByArchiveId'>
  archiveId?: string
  historicalDelivery?: boolean
}

/** Capture current presence before any await. Never use a current nickname for an old message. */
export function prepareRoomInput(stanza: Element, room: string, source: InboundSource, options: RoomInput) {
  const from = stanza.attrs.from ?? ''
  const nick = getResource(from)
  const history = source === 'archive' || options.historicalDelivery || !!stanza.getChild('delay', NS_DELAY)
  const joinedRoom = history ? undefined : options.roomStore?.getRoom(room)
  const live = joinedRoom?.joined && nick ? joinedRoom.occupants.get(nick) : undefined
  const occupantId = stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id
  const items = stanza.getChildren('x', NS_MUC_USER).flatMap(x => x.getChildren('item', NS_MUC_USER))
  const recorded = items.length === 1 ? items[0].attrs.jid : undefined
  const conflicting = occupantId && live?.occupantId && occupantId !== live.occupantId
  const jid = source === 'archive' ? recorded : conflicting ? undefined : live?.jid
  const bare = getBareJid(jid ?? '')
  const sender = nick && getBareJid(from) === room && bare !== room && bare === bare.trim() &&
    validateBareJid(bare).valid ? bare : undefined
  const ids = stanza.getChildren('stanza-id', NS_STANZA_ID).filter(el => el.attrs.by === room)
  const id = options.archiveId ?? (ids.length === 1 ? ids[0].attrs.id : undefined)
  const origins = stanza.getChildren('origin-id', NS_STANZA_ID)
  const origin = origins.length === 1 ? origins[0].attrs.id : undefined
  // Only authenticated text may supply content. Keep a locally resolved author
  // in the ciphertext stash so a later retry cannot consult a reassigned nick.
  stanza.children = stanza.children.filter(c => typeof c !== 'string' && (envelope(c) ||
    c.is('delay', NS_DELAY) || c.is('occupant-id', NS_OCCUPANT_ID) || (origin && c === origins[0])))
  if (id) stanza.children.push(xml('stanza-id', { xmlns: NS_STANZA_ID, id, by: room }))
  if (sender) stanza.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: sender })))
  outgoing.set(stanza, false)
  return { sender, id, origin }
}

export function markRoomAuthor(stanza: Element, own: boolean): void {
  outgoing.set(stanza, own)
}

export async function knownRoomText(manager: E2EEManager, stanza: Element, room: string, sender: string,
  id: string | undefined, origin: string | undefined, store: RoomInput['roomStore']): Promise<RoomText | undefined> {
  if (origin && sender === manager.getAccountJid()) {
    const echoes = sent.get(manager)
    const key = JSON.stringify([room, origin])
    const echo = echoes?.get(key)
    if (echo && echo.expires > Date.now() && echo.wire === wire(stanza)) {
      echoes!.delete(key)
      return echo
    }
  }
  if (!id) return
  const resident = stanza.attrs.id && store?.getMessage?.(room, stanza.attrs.id)
  let row = resident && resident.stanzaId === id ? resident : undefined
  if (!row) {
    try { row = await store?.getMessageByArchiveId?.(room, id) ?? undefined }
    catch { return } // A cache miss or read failure still allows normal decryption.
  }
  if (!row || row.roomJid !== room || row.stanzaId !== id || row.isRetracted || row.encryptedPayload ||
      row.securityContext?.protocolId !== 'omemo:2' || row.securityContext.trust === 'rejected' ||
      row.securityContext.authenticatedDevice?.jid !== sender ||
      (row.contentAvailability && row.contentAvailability.state !== 'ready')) return
  return { body: row.body, securityContext: row.securityContext, authoredAt: row.timestamp }
}
