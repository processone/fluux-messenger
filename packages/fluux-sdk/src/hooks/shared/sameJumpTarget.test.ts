import { describe, expect, it } from 'vitest'
import { sameJumpTarget } from './sameJumpTarget'

describe('sameJumpTarget', () => {
  it('accepts both spellings of a bare ID, but never a missing target', () => {
    expect(sameJumpTarget('42', { id: '42' })).toBe(true)
    expect(sameJumpTarget({ id: '42' }, '42')).toBe(true)
    expect(sameJumpTarget(null, null)).toBe(false)
    expect(sameJumpTarget('42', null)).toBe(false)
    expect(sameJumpTarget(null, '42')).toBe(false)
  })

  it('keeps discriminators when the client ID is reused', () => {
    const row = { id: '42', occupantId: 'alice', stanzaId: 'one' }
    expect(sameJumpTarget('42', row)).toBe(false)
    expect(sameJumpTarget(row, { ...row, occupantId: 'bob' })).toBe(false)
    const chat = { id: '42', ownArchiveId: 'one', ownArchiveBy: 'alice@example.org' }
    expect(sameJumpTarget(chat, { ...chat })).toBe(true)
    expect(sameJumpTarget(chat, { ...chat, ownArchiveBy: 'bob@example.org' })).toBe(false)
  })
})
