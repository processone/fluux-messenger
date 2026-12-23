import type { MessageRowRef } from '../../core/types/messageRow'

/** One pending open. Reopening the same destination creates a distinct owner. */
export interface PendingActivation {
  readonly destination: string
  readonly target?: string | MessageRowRef
}

type ActivationDecision =
  | { kind: 'discard' }
  | { kind: 'publish'; destination: string; target: string | MessageRowRef | null }

/**
 * Decide only whether a completed open can publish its selection. The caller
 * owns the lifetime of the operation and checks entity validity after awaits.
 * A targetless publication clears the old jump. A discard leaves it alone.
 *
 * Compared with the stores in tests only until each adapter is migrated.
 */
export function decideActivation(
  completed: PendingActivation,
  owner: PendingActivation | null,
  entityCurrent: boolean,
): ActivationDecision {
  if (!entityCurrent || completed !== owner) return { kind: 'discard' }
  return { kind: 'publish', destination: completed.destination, target: completed.target ?? null }
}
