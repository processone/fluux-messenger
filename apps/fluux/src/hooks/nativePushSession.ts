import type { PushAppServerRegistration, PushStatus } from '@fluux/sdk'

export interface XmppPushRegistration {
  enable(registration: PushAppServerRegistration): Promise<void>
  disable(registration: PushAppServerRegistration, timeoutMs?: number, options?: { preserveStatus?: boolean }): Promise<void>
}

export interface PushSession {
  generation: number
  session: number
  ending: boolean
  pending: Promise<void>
}

export function newPushSession(): PushSession {
  return { generation: 0, session: 0, ending: false, pending: Promise.resolve() }
}

// A server disable must follow any enable already on the wire.
export function enqueuePushChange<T>(state: PushSession, operation: () => Promise<T>): Promise<T> {
  const result = state.pending.then(operation)
  state.pending = result.then(() => {}, () => {})
  return result
}

export function registrationNeeded(status: PushStatus, optedIn: boolean, routeChanged: boolean): boolean {
  return optedIn && (status === 'available' || status === 'failed' || (status === 'enabled' && routeChanged))
}
