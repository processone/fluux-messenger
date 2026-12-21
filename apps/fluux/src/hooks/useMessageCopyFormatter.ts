/**
 * useMessageCopyFormatter - Formats copied message content with proper date headers.
 *
 * When copying across multiple messages, this hook ensures:
 * 1. A date header is always included at the top
 * 2. Messages are formatted consistently: "Nick HH:MM\nMessage"
 *
 * Two collection paths feed the same pure formatter (`buildCopyText`):
 *  - DOM path (default / non-virtualized): read each mounted row's `data-message-*`
 *    attributes for the rows the selection intersects.
 *  - Store-backed path (virtualized callers pass `messages` + `formatForCopy`):
 *    reconstruct the selected range from the in-memory array when both endpoints
 *    identify unique messages. Otherwise, copy the intersecting bubbles so a reused
 *    client ID cannot include an unselected message.
 *
 * NOTE (verified on Blink, DOM-spec, same on WebKit): a selection can only ever be
 * WITHIN the mounted window. Virtualized rows are removed from the DOM as they scroll
 * out, and removing a node relocates any live Range boundary to the parent — so the
 * browser COLLAPSES a selection the instant it would span an unmounted row. There is
 * therefore no "spanning unmounted rows" case to recover; copying across rows that are
 * far off-screen is not achievable with DOM virtualization (a known limitation vs the
 * old full-mount behavior).
 */

import { useEffect, useRef, useState } from 'react'
import { buildCopyText, type CopyMessageMeta } from '@/utils/buildCopyText'
import { boundaryOnlyEndBubble } from '@/utils/messageCopySelection'

interface UseMessageCopyFormatterOptions<T extends { id: string }> {
  /** Callback ref setter - returns the element when set */
  containerRef: React.RefObject<HTMLElement | null>
  /** Locale for date formatting */
  locale?: string
  enabled?: boolean
  /** Ordered store rows for virtualized copy; without them, copy the mounted bubbles. */
  messages?: T[]
  /** Maps a message to its copy metadata, faithful to the rendered bubble (the caller
   *  resolves the display name / time the same way it builds the row). */
  formatForCopy?: (message: T) => CopyMessageMeta
}

/** Resolve the message-row id a selection boundary falls within. The boundary is always
 *  on a mounted row (a selection can't span unmounted virtualized rows — the browser
 *  collapses it; see the file header), so `closest()` finds the `data-message-id`. */
function rowIdAtBoundary(node: Node): string | null {
  const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element | null)
  return el?.closest?.('[data-message-id]')?.getAttribute('data-message-id') ?? null
}

function uniqueMessageIndex(messages: readonly { id: string }[], id: string): number {
  let match = -1
  for (const [index, message] of messages.entries()) {
    if (message.id !== id) continue
    if (match !== -1) return -1
    match = index
  }
  return match
}

/** Collect copy metadata from the mounted bubbles the selection intersects (DOM path). */
function collectDomSelection(container: HTMLElement, range: Range, untouchedEnd: Element | null): CopyMessageMeta[] {
  // The list wrapper also carries the sender and id, but only the bubble has copy text.
  const elements = container.querySelectorAll<HTMLElement>('[data-message-body]')
  const meta: CopyMessageMeta[] = []

  elements.forEach((el) => {
    if (el === untouchedEnd || !range.intersectsNode(el)) return
    const { messageId = '', messageFrom = '', messageTime = '', messageBody = '', messageDate = '' } = el.dataset
    meta.push({ id: messageId, from: messageFrom, time: messageTime, body: messageBody, date: messageDate })
  })
  return meta
}

/**
 * Formats the selected content when copying from the message list.
 * Ensures date context is always present at the top.
 */
export function useMessageCopyFormatter<T extends { id: string } = { id: string }>({
  containerRef,
  locale = 'en',
  enabled = true,
  messages,
  formatForCopy,
}: UseMessageCopyFormatterOptions<T>): void {
  // Track container element in state to trigger effect when ref is set
  const [container, setContainer] = useState<HTMLElement | null>(null)

  // Latest-refs so the copy listener reads current data WITHOUT re-binding on every
  // new message (re-subscribing the listener per message would be wasteful churn).
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const formatForCopyRef = useRef(formatForCopy)
  formatForCopyRef.current = formatForCopy

  // Sync ref to state (check on every render)
  useEffect(() => {
    if (containerRef.current !== container) {
      setContainer(containerRef.current)
    }
  }, [containerRef, container])

  useEffect(() => {
    if (!container || !enabled) return

    const handleCopy = (e: ClipboardEvent) => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) return

      // Check if selection is within our container
      const range = selection.getRangeAt(0)
      if (!container.contains(range.commonAncestorContainer)) return

      // Check if selection is entirely within a single message bubble.
      // If so, let the browser's default copy behavior handle it (partial text).
      const startMessage = range.startContainer.parentElement?.closest('[data-message-id]')
      const endMessage = range.endContainer.parentElement?.closest('[data-message-id]')
      if (startMessage && endMessage && startMessage === endMessage) {
        return
      }

      const setClipboard = (text: string | null) => {
        if (text == null) return
        e.preventDefault()
        e.clipboardData?.setData('text/plain', text)
      }

      const untouchedEnd = boundaryOnlyEndBubble(range)

      // The store gives the ordered span, but a client ID shared by multiple rows
      // cannot identify an endpoint. Only the DOM can tell those rows apart.
      const msgs = messagesRef.current
      const format = formatForCopyRef.current
      if (msgs && format) {
        const startId = rowIdAtBoundary(range.startContainer)
        const endId = rowIdAtBoundary(range.endContainer)
        if (startId && endId && startId !== endId) {
          const i0 = uniqueMessageIndex(msgs, startId)
          const i1 = uniqueMessageIndex(msgs, endId)
          if (i0 !== -1 && i1 !== -1) {
            const lo = Math.min(i0, i1)
            const hi = Math.max(i0, i1)
            const selected = msgs.slice(lo, hi + 1)
            const selectedRows = untouchedEnd ? selected.filter((message) => message.id !== endId) : selected
            setClipboard(buildCopyText(selectedRows.map(format), { locale }))
            return
          }
        }
      }

      setClipboard(buildCopyText(collectDomSelection(container, range, untouchedEnd), { locale }))
    }

    container.addEventListener('copy', handleCopy)
    return () => container.removeEventListener('copy', handleCopy)
  }, [container, enabled, locale])
}
