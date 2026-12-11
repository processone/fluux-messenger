import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { getStorageScopeJid, type RoomMessage } from '@fluux/sdk'
import { messageRowKey } from './messageRowIdentity'

interface QuoteSize {
  width: number
  height: number
  rootFontSize: string
}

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
    const rootFontSize = () => getComputedStyle(node.ownerDocument.documentElement).fontSize
    if (pending) {
      const previous = previousSizes.get(key)
      if (previous && previous.width === node.getBoundingClientRect().width && previous.rootFontSize === rootFontSize()) {
        node.style.blockSize = `${previous.height}px`
        return () => { node.style.blockSize = '' }
      }
      return
    }
    const remember = () => {
      const { width, height } = node.getBoundingClientRect()
      if (width > 0 && height > 0) rememberSize(key, { width, height, rootFontSize: rootFontSize() })
    }
    remember()
    return remember
  }, [key, pending, hasQuote])

  // Contain the quote's bottom margin so it is included in the reserved size.
  return pending || hasQuote
    ? <div ref={slot} className="flow-root" aria-hidden={pending || undefined}>{children}</div>
    : null
}
