import { describe, it, expect } from 'vitest'
import { defaultServiceCompletion, resolveRoomAddress } from './roomAddress'

const SERVICE = 'conference.example.com'

describe('resolveRoomAddress', () => {
  it.each([
    ['lobby', `lobby@${SERVICE}`],
    ['  lobby  ', `lobby@${SERVICE}`],
    ['lobby@', `lobby@${SERVICE}`],
    ['lobby @ ', `lobby@${SERVICE}`],
    ['lobby@muc.other.org', 'lobby@muc.other.org'],
    ['  lobby@muc.other.org  ', 'lobby@muc.other.org'],
  ])('joins %j as %s when the account has a MUC service', (input, expected) => {
    expect(resolveRoomAddress(input, SERVICE)).toBe(expected)
  })

  it.each(['', '   ', '@', `@${SERVICE}`])('forms no address from %j', (input) => {
    expect(resolveRoomAddress(input, SERVICE)).toBeNull()
  })

  // A `/` would move the added service into the resource: `team/x@service`
  // addresses the server `team`.
  it.each(['team/x', 'team/x@', 'Team Chat', 'a:b', 'a"b', "a'b", 'a&b', 'a<b', 'a>b'])(
    'completes no room name that is not a valid address part, such as %j',
    (input) => {
      expect(resolveRoomAddress(input, SERVICE)).toBeNull()
    },
  )

  it('keeps a typed full address unchanged, even one the server will judge', () => {
    expect(resolveRoomAddress('team/x@muc.other.org', SERVICE)).toBe('team/x@muc.other.org')
  })

  it('needs a typed service when the account has none', () => {
    expect(resolveRoomAddress('lobby', null)).toBeNull()
    expect(resolveRoomAddress('lobby@', null)).toBeNull()
    expect(resolveRoomAddress('lobby@muc.other.org', null)).toBe('lobby@muc.other.org')
  })
})

describe('defaultServiceCompletion', () => {
  it.each([
    ['', `@${SERVICE}`],
    ['lobby', `@${SERVICE}`],
    ['lobby@', SERVICE],
    ['lobby@ ', SERVICE],
  ])('completes %j with %s', (input, expected) => {
    expect(defaultServiceCompletion(input, SERVICE)).toBe(expected)
  })

  it('shows nothing once a service is typed', () => {
    expect(defaultServiceCompletion('lobby@m', SERVICE)).toBeNull()
    expect(defaultServiceCompletion('lobby@muc.other.org', SERVICE)).toBeNull()
  })

  it('shows nothing when the account has no MUC service', () => {
    expect(defaultServiceCompletion('lobby', null)).toBeNull()
  })
})
