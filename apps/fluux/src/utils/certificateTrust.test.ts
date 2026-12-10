import { describe, it, expect } from 'vitest'
import { formatFingerprint, normalizeFingerprint } from './certificateTrust'

// Source: the captain's fingerprint-check answer: case, colons and spaces never matter; only an exact 64-digit match does.
const digits = 'ab01'.repeat(16)

// Source: a defect seen in the review panel: the fingerprint wrapped in the middle of a byte, which is hard to compare.
describe('formatFingerprint', () => {
  it('leaves a space after every eight bytes, so a line wraps only between bytes', () => {
    expect(formatFingerprint(digits)).toBe(
      'AB:01:AB:01:AB:01:AB:01: AB:01:AB:01:AB:01:AB:01: AB:01:AB:01:AB:01:AB:01: AB:01:AB:01:AB:01:AB:01',
    )
  })
})

describe('normalizeFingerprint', () => {
  it('ignores case, colons and spaces', () => {
    expect(normalizeFingerprint(formatFingerprint(digits))).toBe(digits)
    expect(normalizeFingerprint(` ${digits.toUpperCase()} `)).toBe(digits)
    expect(normalizeFingerprint(digits.match(/.{4}/g)!.join(' '))).toBe(digits)
  })
  it.each([digits.slice(1), digits + 'a', 'g' + digits.slice(1), ''])('refuses %j', (value) => {
    expect(normalizeFingerprint(value)).toBeNull()
  })
})
