import { describe, expect, it } from 'vitest'
import { decideActivation } from './activationDecision'

describe('activation publication', () => {
  const opening = { destination: 'b@example.org', target: '42' }

  it('distinguishes two opens even if the destination and target are identical', () => {
    expect(decideActivation(opening, { ...opening }, true)).toEqual({ kind: 'discard' })
  })

  it('discards after cancellation or invalidation of the original entity', () => {
    expect(decideActivation(opening, null, true)).toEqual({ kind: 'discard' })
    expect(decideActivation(opening, opening, false)).toEqual({ kind: 'discard' })
  })

  it('explicitly clears the previous jump on a valid ordinary open', () => {
    const ordinary = { destination: opening.destination }
    expect(decideActivation(ordinary, ordinary, true)).toEqual({
      kind: 'publish', destination: opening.destination, target: null,
    })
  })

  it('publishes the latest target on a reused operation with all row discriminators', () => {
    const request = { destination: opening.destination, target: { id: '42', stanzaId: 'old' } }
    const owner = request
    const target = { id: '42', stanzaId: 'new', occupantId: 'bob' }
    owner.target = target
    expect(decideActivation(request, owner, true)).toEqual({
      kind: 'publish', destination: opening.destination, target,
    })
  })
})
