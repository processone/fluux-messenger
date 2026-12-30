import { xml, type Element } from '@xmpp/client'
import { generateUUID } from '../../utils/uuid'
import { hasErrorCondition } from '../../utils/xmppError'
import { getBareJid, validateBareJid } from '../jid'
import { NS_DISCO_INFO, NS_MUC_ADMIN } from '../namespaces'
import { supportsOmemoRoom } from '../roomCapabilities'
import type { OmemoRoomBlockReason, OmemoRoomRecipients } from '../types/room'
import type { ModuleDependencies } from './BaseModule'

function validBare(jid: string): boolean {
  return jid === jid.trim() && jid === getBareJid(jid) && validateBareJid(jid).valid
}

function queryResult(response: Element, room: string, ns: string): Element | undefined {
  if (!response.is('iq') || response.attrs.type !== 'result' || response.attrs.from !== room) return
  const children = response.children.filter(child => typeof child !== 'string')
  if (children.length === 1 && children[0].is('query', ns)) return children[0]
}

/**
 * XEP-0384 §5.8. Each attempt obtains fresh evidence. Only a token is kept
 * between calls, never an address list that could outlive a revocation.
 */
export class OmemoRoomResolver {
  private readonly attempts = new Map<string, symbol>()
  private readonly changes = new Map<string, Set<symbol>>()

  constructor(private readonly deps: ModuleDependencies) {}

  isTracking(roomJid: string): boolean {
    return this.attempts.has(roomJid)
  }

  invalidate(roomJid: string): void {
    if (this.attempts.delete(roomJid)) {
      this.deps.emitSDK('room:omemo-recipients', { roomJid, status: 'blocked', reason: 'stale' })
    }
  }

  /** Keep concurrent resolutions blocked until every outstanding room edit finishes. */
  beginChange(roomJid: string): () => void {
    const edits = this.changes.get(roomJid) ?? new Set<symbol>()
    const token = Symbol()
    edits.add(token)
    this.changes.set(roomJid, edits)
    this.invalidate(roomJid)
    return () => {
      edits.delete(token)
      if (!edits.size && this.changes.get(roomJid) === edits) this.changes.delete(roomJid)
    }
  }

  reset(): void {
    this.changes.clear()
    for (const room of [...this.attempts.keys()]) this.invalidate(room)
  }

  async resolve(roomJid: string, sameConnection: () => boolean): Promise<OmemoRoomRecipients> {
    const account = getBareJid(this.deps.getCurrentJid() ?? '')
    const joined = () => {
      const room = this.deps.stores?.room.getRoom(roomJid)
      return !!room?.joined && !room.isJoining
    }
    const token = Symbol()
    this.attempts.set(roomJid, token)
    const isCurrent = () => this.attempts.get(roomJid) === token && sameConnection() && joined()
    const block = (reason: OmemoRoomBlockReason): OmemoRoomRecipients => {
      if (this.attempts.get(roomJid) !== token) return { status: 'blocked', reason: 'stale' }
      this.attempts.delete(roomJid)
      if (!sameConnection()) return { status: 'blocked', reason: 'stale' }
      this.deps.emitSDK('room:omemo-recipients', { roomJid, status: 'blocked', reason })
      return { status: 'blocked', reason }
    }
    if (!validBare(roomJid) || !validBare(account) || !this.deps.getXmpp() || !joined()) return block('not-joined')
    if (this.changes.has(roomJid)) return block('stale')
    this.deps.emitSDK('room:omemo-recipients', { roomJid, status: 'pending' })
    const request = async (ns: string, ...children: Element[]) => {
      const iq = xml('iq', { type: 'get', to: roomJid, id: generateUUID() }, xml('query', { xmlns: ns }, ...children))
      return queryResult(await this.deps.sendIQ(iq, 10_000), roomJid, ns)
    }

    try {
      if (!isCurrent()) return block('stale')
      const info = await request(NS_DISCO_INFO)
      if (!isCurrent()) return block('stale')
      if (!info || info.attrs.node !== undefined) return block('invalid-response')
      const features = info.getChildren('feature', NS_DISCO_INFO).map(f => f.attrs.var)
      if (!supportsOmemoRoom(features)) return block('ineligible')

      const members = new Map<string, string>()
      for (const affiliation of ['member', 'admin', 'owner']) {
        const query = await request(NS_MUC_ADMIN, xml('item', { affiliation }))
        if (!isCurrent()) return block('stale')
        if (!query) return block('invalid-response')
        for (const item of query.children) {
          if (typeof item === 'string' && !item.trim()) continue
          if (typeof item === 'string' || !item.is('item', NS_MUC_ADMIN) ||
              item.attrs.affiliation !== affiliation) return block('invalid-response')
          const jid = getBareJid(item.attrs.jid ?? '')
          if (!validBare(jid)) return block('invalid-response')
          // A promotion between queries can produce contradictory snapshots.
          if (members.has(jid) && members.get(jid) !== affiliation) return block('stale')
          members.set(jid, affiliation)
        }
      }
      if (!members.has(account)) return block('not-affiliated')
      // A known occupant can expose an incomplete reply, but presence alone
      // must never add a recipient who is absent from the affiliation lists.
      const room = this.deps.stores?.room.getRoom(roomJid)
      if (!room?.joined || room.isJoining) return block('stale')
      for (const occupant of room.occupants.values()) {
        if (!occupant.jid || !members.has(getBareJid(occupant.jid))) return block('incomplete')
      }
      const jids = Object.freeze([...members.keys()].sort())
      this.deps.emitSDK('room:omemo-recipients', { roomJid, status: 'ready', count: jids.length })
      if (!isCurrent()) return block('stale')
      return Object.freeze({ status: 'ready', roomJid, account, jids, isCurrent })
    } catch (error) {
      if (!isCurrent()) return block('stale')
      return block(hasErrorCondition(error, 'forbidden') ? 'forbidden' : 'unavailable')
    }
  }
}
