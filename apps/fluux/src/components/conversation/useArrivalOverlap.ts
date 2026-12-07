import { useLayoutEffect } from 'react'
import { chatStore, roomStore } from '@fluux/sdk'
import { noteScrollOverlap } from './scrollGestureTelemetry'
import { isSlowMomentSamplingEnabled } from './slowMomentSwitch'

type Arrivals = { lastArrivedMessage: Map<string, unknown> }

/**
 * Mark the open scroll gesture when a live message reaches this conversation. The stores replace
 * `lastArrivedMessage` only for a delivery classified as live, so history loads and archive
 * lookups never count, whatever the list then does about the position.
 */
export function useArrivalOverlap(conversationId: string): void {
  useLayoutEffect(() => {
    if (!isSlowMomentSamplingEnabled()) return
    const onChange = (state: Arrivals, previous: Arrivals) => {
      const message = state.lastArrivedMessage.get(conversationId)
      if (message && message !== previous.lastArrivedMessage.get(conversationId)) noteScrollOverlap('arrival')
    }
    const stopChat = chatStore.subscribe(onChange)
    const stopRoom = roomStore.subscribe(onChange)
    return () => {
      stopChat()
      stopRoom()
    }
  }, [conversationId])
}
