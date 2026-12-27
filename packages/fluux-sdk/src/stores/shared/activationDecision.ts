import type { MessageRowRef } from '../../core/types/messageRow'

/** One pending open. Reopening the same destination creates a distinct owner. */
export type PendingActivation = {
  readonly destination: string
  readonly target?: string | MessageRowRef
} | {
  readonly roomJid: string
  readonly targetMessageId?: string | MessageRowRef
}

type ActivationDecision =
  | { kind: 'discard' }
  | { kind: 'publish'; destination: string; target: string | MessageRowRef | null }

/**
 * Decide only whether a completed open can publish its selection. The caller
 * supplies the operation itself, never a copy. A null target means no explicit
 * jump was requested. The store decides how to handle an already active view.
 */
export function decideActivation(
  completed: PendingActivation,
  owner: PendingActivation | null,
  current: boolean,
): ActivationDecision {
  if (!current || completed !== owner) return { kind: 'discard' }
  if ('roomJid' in completed) {
    return { kind: 'publish', destination: completed.roomJid, target: completed.targetMessageId ?? null }
  }
  return { kind: 'publish', destination: completed.destination, target: completed.target ?? null }
}
