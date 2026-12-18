// Intent: the OMEMO trust lifecycle separates a held key from an explicit refusal.
import { describe, it, expect } from 'vitest'
import { allowsEncryption, resolveKeyDecision, surface } from './trust'

describe('OMEMO key decisions', () => {
  it('records blind trust for a usable key without a reason to hold it', () => {
    expect(resolveKeyDecision(undefined, false, true)).toEqual({ decision: 'tofu', by: 'blind-trust' })
  })
  it('stores a hold rather than a refusal when a decision is needed', () => {
    expect(resolveKeyDecision(undefined, true, true)).toEqual({ decision: 'held', by: 'policy' })
  })
  it('keeps an explicit acceptance even when a new key would be held', () => {
    expect(resolveKeyDecision({ decision: 'tofu', by: 'user' }, true, true)).toEqual({ decision: 'tofu', by: 'user' })
  })
  it('surfaces a waiting key as unknown and an explicit refusal as untrusted', () => {
    expect(surface({ decision: 'held', by: 'policy' })).toBe('unknown')
    expect(surface({ decision: 'untrusted', by: 'user' })).toBe('untrusted')
  })
  it('keeps a legacy acceptance without inventing who decided', () => {
    expect(resolveKeyDecision({ decision: 'tofu', by: 'legacy' }, false, true)).toEqual({ decision: 'tofu', by: 'legacy' })
  })
  it('allows encryption to verified and accepted keys but not to a key with no record', () => {
    expect(allowsEncryption({ decision: 'verified', by: 'user' })).toBe(true)
    expect(allowsEncryption({ decision: 'tofu', by: 'blind-trust' })).toBe(true)
    expect(allowsEncryption(undefined)).toBe(false)
  })
  it('keeps a hold when the reason for new holds no longer applies', () => {
    expect(resolveKeyDecision({ decision: 'held', by: 'policy' }, false, true)).toEqual({ decision: 'held', by: 'policy' })
  })
  it('keeps a refusal even without a verified key', () => {
    expect(resolveKeyDecision({ decision: 'untrusted', by: 'user' }, false, true)).toEqual({ decision: 'untrusted', by: 'user' })
  })
  it('does not blind-trust a missing or unusable key', () => {
    expect(resolveKeyDecision(undefined, false, false)).toBeUndefined()
  })
})
