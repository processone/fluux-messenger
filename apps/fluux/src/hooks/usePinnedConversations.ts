import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { pinnedStore, type PinnedConversation } from '@fluux/sdk'
import { parseJid } from '@fluux/sdk/core'
import { usePinnedStore } from '@fluux/sdk/react'
import { platform } from '@/platform'
import { useIsDesktop } from './useIsDesktop'
import { useHasHover } from './useHasHover'

/**
 * Whether the app bar and its Alt+P shortcut are available: always in the
 * desktop shell, on the web only at desktop width with a mouse.
 */
export function useAppBarShown(): boolean {
  const isDesktop = useIsDesktop()
  const hasHover = useHasHover()
  return platform().shell === 'desktop' || (isDesktop && hasHover)
}

function getPinJid(jid: string, kind: PinnedConversation['kind']): string {
  const { bare, local, domain } = parseJid(jid)
  if (!local || /\s/.test(bare)) return ''
  if (bare.includes('@')) return domain && !domain.includes('@') ? bare : ''
  // XMPP services can send direct messages from a domain-only JID; a MUC needs a room name.
  return kind === 'chat' ? bare : ''
}

/** Pin the conversation, or unpin it when it is pinned. */
export function toggleConversationPin(jid: string, kind: PinnedConversation['kind']): void {
  const bare = getPinJid(jid, kind)
  if (!bare) return
  const store = pinnedStore.getState()
  const pin = store.pins.find((p) => p.jid === bare)
  if (!pin) store.pin(bare, kind)
  else if (pin.kind === kind) store.unpin(bare)
}

export interface PinAction {
  pinned: boolean
  label: string
  toggle: () => void
}

/** Sidebar and header menus use the account pins even when the app bar is hidden. */
export function usePinAction(jid: string, kind: PinnedConversation['kind']): PinAction | null {
  const { t } = useTranslation()
  const bare = getPinJid(jid, kind)
  const pinnedKind = usePinnedStore((s) => s.pins.find((p) => p.jid === bare)?.kind)
  const toggle = useCallback(() => toggleConversationPin(bare, kind), [bare, kind])
  // The account list has only one slot per bare address, not one per kind.
  if (!bare || (pinnedKind && pinnedKind !== kind)) return null
  const pinned = pinnedKind === kind
  const label = kind === 'chat'
    ? (pinned ? t('pins.unpinChat') : t('pins.pinChat'))
    : (pinned ? t('pins.unpinRoom') : t('pins.pinRoom'))
  return { pinned, label, toggle }
}
