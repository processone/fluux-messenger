import { roomStore, subscribeDiagnostics } from '@fluux/sdk'
import { stopRoomTiming, trackRoomStage } from './roomOpenTiming'

type Observer = {
  log?: Parameters<typeof trackRoomStage>[2]
  visible?: Parameters<typeof trackRoomStage>[3]
}

const observers = new Set<Observer>()
let unsubscribe: (() => void) | undefined

/** Desktop logs and development profiles share one observer of the first visible frame. */
export function observeRoomTiming(observer: Observer) {
  observers.add(observer)
  unsubscribe ??= subscribeDiagnostics(event => {
    if (event.kind !== 'room-open-stage') return
    const state = roomStore.getState()
    const jid = state.activationTarget
    const empty = event.stage === 'activate' && (!jid || !state.messages.get(jid)?.length)
    // trackRoomStage retains the start listeners for this activation.
    if (event.stage !== 'start') return trackRoomStage(event, empty ? null : jid)
    const listeners = [...observers]
    const visible = listeners.filter(listener => listener.visible)
    trackRoomStage(event, jid,
      listeners.find(listener => listener.log)?.log,
      visible.length ? (...args) => {
        for (const listener of visible) if (observers.has(listener)) listener.visible?.(...args)
      } : undefined)
  }, { kinds: ['room-open-stage'] })

  return () => {
    observers.delete(observer)
    if (!observers.size) {
      stopRoomTiming()
      unsubscribe?.()
      unsubscribe = undefined
    }
  }
}
