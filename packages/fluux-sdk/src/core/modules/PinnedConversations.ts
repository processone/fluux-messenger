import { xml } from '@xmpp/client'
import type { Element } from '@xmpp/client'
import { NS_PINNED_CONVERSATIONS } from '../namespaces'
import type { ModuleDependencies } from './BaseModule'
import { PepNode, type PepCodec, type PublishOptions } from './PepNode'
import type { PinnedConversation } from '../types/pinned'

/** XEP-0223 private storage: owner-only, retained across sessions. */
const PINNED_NODE_OPTIONS: PublishOptions = {
  persistItems: true,
  accessModel: 'whitelist',
}

/** The whole ordered list lives in one item that every publish replaces. */
const CURRENT_ITEM_ID = 'current'

const pinnedCodec: PepCodec<PinnedConversation[]> = {
  encode: (pins) => xml('pinned', { xmlns: NS_PINNED_CONVERSATIONS },
    ...pins.map((pin) => xml('pin', { jid: pin.jid, type: pin.kind })),
  ),
  decode: (item) => {
    const container = item.getChild('pinned', NS_PINNED_CONVERSATIONS)
    if (!container) return undefined
    const pins: PinnedConversation[] = []
    const seen = new Set<string>()
    for (const el of container.getChildren('pin')) {
      const jid = el.attrs.jid
      // An unknown type is skipped, so a later protocol revision adding kinds does not break this reader.
      const kind = el.attrs.type === 'chat' || el.attrs.type === 'room' ? el.attrs.type : undefined
      if (!jid || !kind || seen.has(jid)) continue
      seen.add(jid)
      pins.push({ jid, kind })
    }
    return pins
  },
}

/** Read a pinned-conversations `<item>` (the fetch path and the live notification share it). */
export function parsePinnedItem(item: Element | undefined): PinnedConversation[] | undefined {
  return item ? pinnedCodec.decode(item) : undefined
}

/** What a read of the node established. `ok` carries the authoritative list, possibly empty. */
export type PinnedFetch =
  | { status: 'ok'; pins: PinnedConversation[] }
  | { status: 'absent' }
  | { status: 'refused' }
  | { status: 'unavailable' }

/**
 * Pinned conversation shortcuts kept in a private PEP node
 * (docs/XEP-PINNED_CONVERSATIONS.md). The module only reads and publishes;
 * the side effect owns when.
 */
export class PinnedConversations {
  private readonly node: PepNode<PinnedConversation[]>

  constructor(deps: ModuleDependencies) {
    this.node = new PepNode(deps, NS_PINNED_CONVERSATIONS, pinnedCodec, PINNED_NODE_OPTIONS)
  }

  async fetch(timeoutMs?: number): Promise<PinnedFetch> {
    const result = await this.node.get({ itemId: CURRENT_ITEM_ID, timeoutMs })
    if (result.status === 'ok') return { status: 'ok', pins: result.items[0] ?? [] }
    if (result.status === 'refused') return { status: 'refused' }
    return { status: result.status }
  }

  /** Replace the whole list. Rejects when the server refuses or does not answer. */
  async publish(pins: PinnedConversation[]): Promise<void> {
    await this.node.publish(CURRENT_ITEM_ID, pins)
  }
}
