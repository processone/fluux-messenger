import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { pinnedStore } from '@fluux/sdk'
import { usePinnedStore } from '@fluux/sdk/react'
import { platform } from '@/platform'
import { useIsDesktop } from './useIsDesktop'
import { useHasHover } from './useHasHover'

/**
 * Whether the app bar, and so pinning to it, is available: always in the
 * desktop shell, on the web only at desktop width with a mouse. The same
 * gate the bar renders by.
 */
export function useAppBarShown(): boolean {
  const isDesktop = useIsDesktop()
  const hasHover = useHasHover()
  return platform().shell === 'desktop' || (isDesktop && hasHover)
}

/** Pin the conversation, or unpin it when it is pinned. */
export function toggleConversationPin(jid: string, kind: 'chat' | 'room'): void {
  const store = pinnedStore.getState()
  if (store.pins.some((p) => p.jid === jid)) store.unpin(jid)
  else store.pin(jid, kind)
}

export interface PinAction {
  pinned: boolean
  label: string
  toggle: () => void
}

/**
 * The "Pin to top bar" / "Unpin from top bar" action for one conversation,
 * or null where the app bar does not show.
 */
export function usePinAction(jid: string, kind: 'chat' | 'room'): PinAction | null {
  const { t } = useTranslation()
  const shown = useAppBarShown()
  const pinned = usePinnedStore((s) => s.pins.some((p) => p.jid === jid))
  const toggle = useCallback(() => toggleConversationPin(jid, kind), [jid, kind])
  if (!shown) return null
  return { pinned, toggle, label: pinned ? t('pins.unpinFromTopBar') : t('pins.pinToTopBar') }
}
