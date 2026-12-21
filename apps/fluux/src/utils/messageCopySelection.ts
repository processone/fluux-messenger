/** WebKit may end a drag inside the next bubble before selecting any of its text. */
export function boundaryOnlyEndBubble(range: Range): Element | null {
  const { endContainer, endOffset } = range
  if (endOffset !== 0) return null

  const endElement = endContainer instanceof Element ? endContainer : endContainer.parentElement
  const bubble = endElement?.closest('[data-message-body]')
  if (!bubble) return null

  // Avatar initials and hover controls are outside the selectable message column.
  const prefix = bubble.ownerDocument.createRange()
  prefix.setStart(bubble.querySelector('[data-msg-column]') ?? bubble, 0)
  prefix.setEnd(endContainer, endOffset)
  return prefix.toString().length === 0 ? bubble : null
}
