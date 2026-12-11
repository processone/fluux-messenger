import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { getStorageScopeJid, type RoomMessage } from '@fluux/sdk'
import { messageRowKey } from './messageRowIdentity'

interface QuoteLayout {
  width: number
  rootFontSize: string
  density?: string
}

type QuoteSize = QuoteLayout & { height: number }

// Room activation rehydrates fresh message objects. Retain only recent geometry, not quote
// content: the new account-scoped lookup may resolve differently or suppress a spam quote.
const previousSizes = new Map<string, QuoteSize>()
const MAX_RECENT_QUOTE_SIZES = 512

function rememberSize(key: string, size: QuoteSize) {
  previousSizes.delete(key)
  previousSizes.set(key, size)
  if (previousSizes.size > MAX_RECENT_QUOTE_SIZES) {
    const oldest = previousSizes.keys().next().value
    if (oldest !== undefined) previousSizes.delete(oldest)
  }
}

function readLayout(list: HTMLElement): QuoteLayout {
  const root = list.ownerDocument.documentElement
  return {
    // The slot's width can grow when its missing height drops the classic scrollbar.
    width: list.getBoundingClientRect().width,
    rootFontSize: getComputedStyle(root).fontSize,
    density: root.dataset.density,
  }
}

const commitLayouts = new WeakMap<HTMLElement, QuoteLayout>()

function layoutForReservation(list: HTMLElement): QuoteLayout {
  const sampled = commitLayouts.get(list)
  if (sampled) return sampled
  // One geometry read feeds all pending slots in this commit. Writing during their layout
  // effects lets the list's own layout effect restore scroll against the reserved heights.
  const layout = readLayout(list)
  commitLayouts.set(list, layout)
  queueMicrotask(() => { commitLayouts.delete(list) })
  return layout
}

export function RoomReplyQuoteLayout({ message, pending, children }: {
  message: RoomMessage
  pending: boolean
  children: ReactNode
}) {
  const slot = useRef<HTMLDivElement>(null)
  const hasQuote = !!children
  const rowKey = messageRowKey(message)
  const key = rowKey && JSON.stringify([getStorageScopeJid(), message.roomJid, rowKey, message.from, message.replyTo?.id, message.replyTo?.to])

  useLayoutEffect(() => {
    if (!key) return
    const node = slot.current
    if (!node) {
      previousSizes.delete(key)
      return
    }
    const list = node.closest<HTMLElement>('[data-message-list]')
    if (!list) return
    if (pending) {
      const previous = previousSizes.get(key)
      if (!previous) return
      const layout = layoutForReservation(list)
      if (layout.width !== previous.width || layout.rootFontSize !== previous.rootFontSize || layout.density !== previous.density) return
      node.style.blockSize = `${previous.height}px`
      return () => { node.style.blockSize = '' }
    }
    const remember = () => {
      const { height } = node.getBoundingClientRect()
      const layout = readLayout(list)
      if (layout.width > 0 && height > 0) rememberSize(key, { ...layout, height })
    }
    // A settled quote has no reservation to validate; take its actual size when leaving it.
    return remember
  }, [key, pending, hasQuote])

  // Contain the quote's bottom margin so it is included in the reserved size.
  return pending || hasQuote
    ? <div ref={slot} className="flow-root" aria-hidden={pending || undefined}>{children}</div>
    : null
}
