import type { TrustState } from '@fluux/sdk'

export type KeyDecision = { decision: 'held'; by: 'policy' } | {
  decision: 'verified' | 'tofu' | 'untrusted'
  by: 'user' | 'blind-trust' | 'legacy'
}

export function surface(record: KeyDecision | undefined): TrustState {
  return !record || record.decision === 'held' ? 'unknown' : record.decision
}

export function allowsEncryption(record: KeyDecision | undefined): boolean {
  return record?.decision === 'tofu' || record?.decision === 'verified'
}

export function resolveKeyDecision(existing: KeyDecision | undefined, mustWait: boolean, usable: boolean): KeyDecision | undefined {
  if (existing) return existing
  if (mustWait) return { decision: 'held', by: 'policy' }
  if (usable) return { decision: 'tofu', by: 'blind-trust' }
  return undefined
}
