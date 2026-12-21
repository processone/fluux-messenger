/** WebKit may end a drag inside the next bubble before selecting any of its text. */
export function boundaryOnlyEndBubble(range: Range): Element | null {
  const { endContainer, endOffset } = range
  if (endOffset !== 0) return null

  const endElement = endContainer instanceof Element ? endContainer : endContainer.parentElement
  const bubble = endElement?.closest('[data-message-body]')
  if (!bubble) return null

  const doc = bubble.ownerDocument
  const prefix = doc.createRange()
  prefix.setStart(bubble, 0)
  prefix.setEnd(endContainer, endOffset)

  // Range.toString() includes text the drag cannot highlight, including transparent gutter times.
  const text = doc.createTreeWalker(bubble, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (prefix.comparePoint(node, 0) > 0) return NodeFilter.FILTER_REJECT
      if (node instanceof Element) {
        const style = getComputedStyle(node)
        if (style.display === 'none' || style.opacity === '0' ||
            style.userSelect === 'none' || style.getPropertyValue('-webkit-user-select') === 'none') {
          return NodeFilter.FILTER_REJECT
        }
        return NodeFilter.FILTER_SKIP
      }
      if (!(node instanceof Text) || node.length === 0 || prefix.comparePoint(node, 1) !== 0 || !node.parentElement) {
        return NodeFilter.FILTER_SKIP
      }
      const { visibility } = getComputedStyle(node.parentElement)
      return visibility === 'hidden' || visibility === 'collapse' ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT
    },
  })
  return text.nextNode() ? null : bubble
}
