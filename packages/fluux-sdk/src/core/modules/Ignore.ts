import { xml } from '@xmpp/client'
import { NS_IGNORED_USERS } from '../namespaces'
import type { ModuleDependencies } from './BaseModule'
import { PepNode, type PepCodec, type PepFetch, type PublishOptions } from './PepNode'
import type { IgnoredUser } from '../../stores/ignoreStore'

/** XEP-0223 private storage: owner-only, retained across sessions. */
const IGNORE_NODE_OPTIONS: PublishOptions = {
  persistItems: true,
  accessModel: 'whitelist',
}

type AuthoritativeRead = Extract<PepFetch<IgnoredUser[]>, { status: 'ok' | 'absent' }>
export type IgnoreListRead = Exclude<PepFetch<IgnoredUser[]>, AuthoritativeRead> | (AuthoritativeRead & {
  /** Replace the item this read addressed, or retract it with null. */
  replace: (users: IgnoredUser[] | null) => Promise<void>
})

interface DecodedIgnoreList {
  users: IgnoredUser[]
  complete: boolean
}

/** One item per room, each holding that room's whole ignore list. */
const ignoredUsersCodec: PepCodec<DecodedIgnoreList, IgnoredUser[]> = {
  encode: (users) => xml('ignored-users', { xmlns: NS_IGNORED_USERS },
    ...users.map((user) => {
      const attrs: Record<string, string> = {
        identifier: user.identifier,
        name: user.displayName,
      }
      if (user.jid) attrs.jid = user.jid
      return xml('user', attrs)
    }),
  ),
  decode: (item) => {
    const container = item.getChild('ignored-users', NS_IGNORED_USERS)
    if (!container) return undefined
    const elements = container.getChildren('user')
    const users = elements.flatMap((userEl): IgnoredUser[] => {
      const identifier = userEl.attrs.identifier
      const displayName = userEl.attrs.name
      if (!identifier || !displayName) return []
      const user: IgnoredUser = { identifier, displayName }
      if (userEl.attrs.jid) user.jid = userEl.attrs.jid
      return [user]
    })
    const payloadCount = (el: typeof item) => el.children.filter(child => typeof child !== 'string' || child.trim()).length
    const complete = payloadCount(item) === 1 && payloadCount(container) === users.length &&
      elements.every(user => user.is('user', NS_IGNORED_USERS)) &&
      new Set(users.map(user => user.identifier)).size === users.length
    return { users, complete }
  },
}

/**
 * Ignore module for managing per-room ignored users via PEP (XEP-0223).
 *
 * Stores ignored user lists as private PubSub items, one item per room,
 * following the bookmarks pattern (XEP-0402).
 *
 * This module does not handle incoming stanzas — it only provides
 * request/response methods for fetching and publishing ignore lists.
 */
export class Ignore {
  private readonly node: PepNode<DecodedIgnoreList, IgnoredUser[]>

  constructor(private readonly deps: ModuleDependencies) {
    this.node = new PepNode(deps, NS_IGNORED_USERS, ignoredUsersCodec, IGNORE_NODE_OPTIONS)
  }

  /**
   * Fetch ignored users for a specific room from private PEP storage (XEP-0223).
   * Returns an empty array when no list can be read. Use the ignore store's
   * edit methods for sync; this fallback is not a basis for replacing a list.
   */
  async fetchIgnoredUsersForRoom(roomJid: string): Promise<IgnoredUser[]> {
    const result = await this.node.get({ itemId: roomJid })
    return result.status === 'ok' ? result.items[0]?.users ?? [] : []
  }

  /**
   * The server's answer for a room's list, so that a failed read is not taken
   * for an empty list.
   *
   * @internal
   */
  async readIgnoredUsersForRoom(roomJid: string): Promise<IgnoreListRead> {
    const jid = this.deps.getCurrentJid()
    const result = await this.node.get({ itemId: roomJid, strictItem: true })
    if (result.status === 'unavailable' || result.status === 'refused') return result
    if (result.status === 'ok' && result.items.some(item => !item.complete)) return { status: 'unavailable' }
    const replace = async (users: IgnoredUser[] | null) => {
      if (this.deps.getCurrentJid() !== jid) throw new Error('Ignore list account changed')
      if (users === null) await this.node.retract(roomJid)
      else await this.node.publish(roomJid, users)
    }
    return result.status === 'absent'
      ? { status: 'absent', replace }
      : { status: 'ok', items: result.items.map(item => item.users), replace }
  }

  private async replaceAfterRead(roomJid: string, users: IgnoredUser[] | null): Promise<void> {
    const transport = this.deps.getXmpp()
    if (!transport || !this.deps.getCurrentJid()) throw new Error('Not connected')
    const read = await this.readIgnoredUsersForRoom(roomJid)
    if (read.status === 'refused' || read.status === 'unavailable') {
      throw new Error(`Cannot replace an unread ignore list: read ${read.status}`)
    }
    if (transport !== this.deps.getXmpp()) throw new Error('Ignore list transport changed')
    await read.replace(users)
  }

  /**
   * Replace ignored users in private PEP storage (XEP-0223) after a successful read.
   */
  async setIgnoredUsers(roomJid: string, users: IgnoredUser[]): Promise<void> {
    await this.replaceAfterRead(roomJid, users)
  }

  /**
   * Retract the room's ignore list after a successful read.
   */
  async removeIgnoredUsers(roomJid: string): Promise<void> {
    await this.replaceAfterRead(roomJid, null)
  }
}
