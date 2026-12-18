import { getBareJid } from '@fluux/sdk'

export type WindowsMessageToastKind = 'conversation' | 'room'

const tails = new Map<string, Promise<unknown>>()

export function queueWindowsMessageToast<T>(
  account: string, kind: WindowsMessageToastKind, target: string, submit: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([account, kind, getBareJid(target)])
  const previous = tails.get(key)
  const next = previous ? previous.then(submit, submit) : Promise.resolve().then(submit)
  tails.set(key, next)
  const release = () => { if (tails.get(key) === next) tails.delete(key) }
  // The UI's foreground deadline may expire before IPC finishes. Only the real
  // completion can release the next operation for this group.
  void next.then(release, release)
  return next
}
