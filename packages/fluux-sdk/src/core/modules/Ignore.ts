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

function isValidIgnoreList(users: IgnoredUser[]): boolean {
  return users.every(user => typeof user?.identifier === 'string' && user.identifier !== '' &&
    typeof user.displayName === 'string' && user.displayName !== '') &&
    new Set(users.map(user => user.identifier)).size === users.length
}

/** One item per room, each holding that room's whole ignore list. */
const ignoredUsersCodec: PepCodec<IgnoredUser[]> = {
  encode: (users) => {
    if (!isValidIgnoreList(users)) throw new Error('Invalid ignore list: entries require unique identifiers and names')
    return xml('ignored-users', { xmlns: NS_IGNORED_USERS }, ...users.map((user) => {
      const attrs: Record<string, string> = {
        identifier: user.identifier,
        name: user.displayName,
      }
      if (user.jid) attrs.jid = user.jid
      return xml('user', attrs)
    }))
  },
  decode: (item) => {
    const container = item.getChild('ignored-users', NS_IGNORED_USERS)
    if (!container) return undefined
    const elements = container.getChildren('user', NS_IGNORED_USERS)
    const payloadCount = (el: typeof item) => el.children.filter(child => typeof child !== 'string' || child.trim()).length
    if (payloadCount(item) !== 1 || payloadCount(container) !== elements.length) return undefined
    const users = elements.map(({ attrs }): IgnoredUser => {
      const user: IgnoredUser = { identifier: attrs.identifier, displayName: attrs.name }
      if (attrs.jid) user.jid = attrs.jid
      return user
    })
    return isValidIgnoreList(users) ? users : undefined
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
  private readonly node: PepNode<IgnoredUser[]>

  constructor(private readonly deps: ModuleDependencies) {
    this.node = new PepNode(deps, NS_IGNORED_USERS, ignoredUsersCodec, IGNORE_NODE_OPTIONS)
  }

  /**
   * Fetch ignored users for a specific room from private PEP storage (XEP-0223).
   * Returns an empty array only when the server confirms the list is empty or absent.
   *
   * @throws If the room's ignore list cannot be read.
   */
  async fetchIgnoredUsersForRoom(roomJid: string): Promise<IgnoredUser[]> {
    const read = await this.requireRead(roomJid)
    return read.status === 'ok' ? read.items[0] ?? [] : []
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
    const replace = async (users: IgnoredUser[] | null) => {
      if (this.deps.getCurrentJid() !== jid) throw new Error('Ignore list account changed')
      if (users === null) await this.node.retract(roomJid)
      else await this.node.publish(roomJid, users)
    }
    return { ...result, replace }
  }

  private async requireRead(roomJid: string): Promise<Extract<IgnoreListRead, { status: 'ok' | 'absent' }>> {
    const read = await this.readIgnoredUsersForRoom(roomJid)
    if (read.status === 'refused' || read.status === 'unavailable') {
      throw new Error(`Cannot use an unread ignore list: read ${read.status}`)
    }
    return read
  }

  private async replaceAfterRead(roomJid: string, users: IgnoredUser[] | null): Promise<void> {
    const transport = this.deps.getXmpp()
    if (!transport || !this.deps.getCurrentJid()) throw new Error('Not connected')
    const read = await this.requireRead(roomJid)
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
