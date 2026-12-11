/**
 * A wire position can be released only when every operation that owns its
 * recovery has finished. The receipt adds no message content to session storage.
 */
class ArrivalReceipt {
  private remaining = 1

  constructor(private release: (() => void) | null) {}

  hold(): (() => void) | undefined {
    if (!this.release) return undefined
    this.remaining++
    let completed = false
    return () => {
      if (completed) return
      completed = true
      this.finish()
    }
  }

  finish(): void {
    if (--this.remaining !== 0) return
    const release = this.release
    this.release = null
    release?.()
  }
}

const receipts = new WeakMap<object, ArrivalReceipt>()

/** A carbon's forwarded stanza and a store row still belong to the outer wire position. */
export function shareInboundRecovery(source: object, target: object): void {
  const receipt = receipts.get(source)
  if (receipt) receipts.set(target, receipt)
}

export function hasInboundRecovery(subject: object): boolean {
  return receipts.has(subject)
}

export function holdInboundRecovery(subject: object): (() => void) | undefined {
  return receipts.get(subject)?.hold()
}

/** Pending positions are inserted in wire order, including when an inline replay is released. */
export class InboundRecovery {
  private positions: { id: string; pending: Set<number> } | undefined

  constructor(private readonly onAdvance: () => void) {}

  through(id: string | null | undefined, received: number): number {
    if (!this.positions || this.positions.id !== id) return received
    const first = this.positions.pending.values().next()
    return first.done ? received : Math.min(received, first.value - 1)
  }

  deliver(id: string, position: number, stanza: object, dispatch: () => void): void {
    if (this.positions?.id !== id) this.positions = { id, pending: new Set() }
    const { pending } = this.positions
    pending.add(position)
    const receipt = new ArrivalReceipt(() => {
      const firstPending = pending.values().next().value === position
      pending.delete(position)
      if (firstPending && this.positions?.pending === pending) this.onAdvance()
    })
    receipts.set(stanza, receipt)
    dispatch()
    receipt.finish()
  }
}
