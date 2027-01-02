/** The fields the delivery-channel clause reads. */
export interface DeliveryFields {
  receivedAt?: Date | number
  timestamp?: Date | number
  isDelayed?: boolean
  isOutgoing?: boolean
}

/**
 * Whether a room stanza reached the client as a FIRST delivery: the room is
 * broadcasting it now, once. Every channel that re-delivers a message the
 * client may already hold marks itself — MAM results and XEP-0045 discussion
 * history carry a XEP-0203 delay stamp, XEP-0198 §4 asks a server to stamp
 * what it re-sends, and one's own reflection is outgoing.
 */
export function isFirstDelivery(m: DeliveryFields): boolean {
  return m.isDelayed !== true && m.isOutgoing !== true
}

export function finiteInstant(value: Date | number | undefined): number | undefined {
  if (value === undefined) return undefined
  const instant = +value
  return Number.isFinite(instant) ? instant : undefined
}

/** The instant the copy reached the client, on the client's clock; unknown for older rows. */
export function receiptInstant(m: DeliveryFields): number | undefined {
  return finiteInstant(m.receivedAt)
}

/**
 * Whether a retraction received at `retractedAt` cannot be about `message`: a
 * first delivery received AFTER it, since a room delivers a message before any
 * retraction of it. Use the local receipt instant of the row the copy re-delivers
 * (`adoptDeliveryEvidence`), not the copy's own timestamp. The deletion time can
 * come from the room archive for moderation. A shared client or origin ID cannot
 * override this evidence, because the sender can reuse either ID.
 */
export function retractionPrecedesDelivery(message: DeliveryFields, retractedAt: Date | number): boolean {
  if (!isFirstDelivery(message)) return false
  const received = receiptInstant(message)
  return received !== undefined && received > +retractedAt
}
