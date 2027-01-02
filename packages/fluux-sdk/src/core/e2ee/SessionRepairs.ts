import type { DeviceIdentifier } from './types'

interface RepairOffer {
  readonly conversation: string
  readonly device: Readonly<DeviceIdentifier>
}

function matches(a: DeviceIdentifier, b: DeviceIdentifier) {
  return a.jid === b.jid && a.deviceId === b.deviceId && a.version === b.version
}

/** Account-local, live-only suggestions. An offer is not authority to start a session. */
export class SessionRepairs {
  private offers: readonly RepairOffer[] = []
  private guards = new Map<RepairOffer, () => boolean>()
  private listeners = new Set<() => void>()
  private busy = new Set<RepairOffer>()

  constructor(private readonly repair: (device: DeviceIdentifier, current: () => boolean) => Promise<boolean>) {}

  snapshot = () => this.offers
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish() {
    this.offers = Object.freeze([...this.guards.keys()])
    for (const listener of this.listeners) listener()
  }

  offer(conversation: string, device: DeviceIdentifier, current: () => boolean) {
    if (!current()) return
    const previous = this.offers.find(r => r.conversation === conversation && matches(r.device, device))
    if (previous && this.guards.get(previous)?.()) return
    if (previous) this.guards.delete(previous)
    // An unauthenticated sender can vary its device ID. Bound retained suggestions.
    if (this.guards.size >= 64) this.guards.delete(this.offers[0])
    this.guards.set(Object.freeze({ conversation, device: Object.freeze({ ...device }) }), current)
    this.publish()
  }

  pending(device: DeviceIdentifier) {
    return this.offers.some(r => matches(r.device, device) && this.guards.get(r)?.())
  }

  resolved(device: DeviceIdentifier) {
    for (const offer of this.offers) {
      if (matches(offer.device, device)) this.guards.delete(offer)
    }
    if (this.guards.size !== this.offers.length) this.publish()
  }

  /** Only call from the user's positive confirmation for this exact offer. */
  async confirm(offer: RepairOffer): Promise<boolean> {
    const current = () => this.guards.get(offer)?.() === true
    if (!current()) {
      if (this.guards.delete(offer)) this.publish()
      return false
    }
    if ([...this.busy].some(r => matches(r.device, offer.device))) return false
    this.busy.add(offer)
    try {
      const sent = await this.repair(offer.device, current)
      if (sent) this.resolved(offer.device)
      return sent
    } finally {
      this.busy.delete(offer)
    }
  }

  clear() {
    this.guards.clear()
    if (this.offers.length) this.publish()
  }
}
