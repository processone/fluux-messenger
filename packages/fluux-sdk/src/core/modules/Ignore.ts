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
    return { users, complete: users.length === elements.length }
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

  constructor(deps: ModuleDependencies) {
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
  async readIgnoredUsersForRoom(roomJid: string): Promise<PepFetch<IgnoredUser[]>> {
    const result = await this.node.get({ itemId: roomJid, strictItem: true })
    if (result.status !== 'ok') return result
    if (result.items.some(item => !item.complete)) return { status: 'unavailable' }
    return { status: 'ok', items: result.items.map(item => item.users) }
  }

  /**
   * Save ignored users for a room to private PEP storage (XEP-0223).
   */
  async setIgnoredUsers(roomJid: string, users: IgnoredUser[]): Promise<void> {
    await this.node.publish(roomJid, users)
  }

  /**
   * Remove ignored users list for a room from PEP storage.
   * Called when a room's ignore list becomes empty.
   */
  async removeIgnoredUsers(roomJid: string): Promise<void> {
    await this.node.retract(roomJid)
  }
}
