import { useLayoutEffect, useRef } from 'react'
import { noteScrollOverlap } from './scrollGestureTelemetry'

/**
 * Mark the open scroll gesture when a live message reaches this conversation. The SDK's ingress
 * token advances only for accepted message events, so history loads and window shifts never count,
 * whatever the list then decides to do about the position.
 */
export function useArrivalOverlap(conversationId: string, ingressVersion: number | undefined): void {
  const seen = useRef({ conversationId, ingressVersion: ingressVersion ?? 0 })
  useLayoutEffect(() => {
    const version = ingressVersion ?? 0
    const previous = seen.current
    seen.current = { conversationId, ingressVersion: version }
    if (previous.conversationId === conversationId && version > previous.ingressVersion) {
      noteScrollOverlap('arrival')
    }
  }, [conversationId, ingressVersion])
}
