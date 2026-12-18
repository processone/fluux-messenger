/**
 * Native certificate trust: one server key or unmigrated leaf per account. The native proxy owns every decision; these calls only carry what the person confirms and read
 * what the refused attempt presented. The web has no such commands.
 */

export interface CertificateReview {
  /** Single-use native challenge from the refused attempt. */
  challenge: string
  kind: 'unknown-issuer' | 'changed' | 'key-changed'
  account: string
  domain: string
  host: string
  port: number
  route: 'direct-tls' | 'starttls'
  /** SHA-256 of the presented leaf’s DER SubjectPublicKeyInfo, 64 lowercase hex digits. */
  fingerprint: string
  /** The saved fingerprint; the refusal kind says whether it was a leaf or key pin. */
  savedFingerprint: string | null
  presentedLeafFingerprint: string
  /** Unix seconds. */
  notBefore: number
  notAfter: number
  /** False for a changed certificate with a wrong name or expired dates. */
  reviewable: boolean
}

export interface TrustedCertificate {
  pinKind: 'leaf-sha256' | 'spki-sha256'
  domain: string
  fingerprint: string
  host: string
  port: number
  route: 'direct-tls' | 'starttls'
  savedAt: number
}

async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args)
}

export const getCertificateReview = (account: string) =>
  call<CertificateReview | null>('get_certificate_review', { account })

export const trustCertificate = (account: string, challenge: string, fingerprint: string) =>
  call<void>('trust_certificate', { account, challenge, fingerprint })

export const withdrawCertificateReview = (account: string, challenge: string) =>
  call<void>('withdraw_certificate_review', { account, challenge })

export const getTrustedCertificate = (account: string) =>
  call<TrustedCertificate | null>('get_trusted_certificate', { account })

export const forgetTrustedCertificate = (account: string) =>
  call<void>('forget_trusted_certificate', { account })

/** Case, colons and spaces never matter; only all 64 hex digits do. */
export function normalizeFingerprint(input: string): string | null {
  const digits = input.replace(/[\s:]/g, '').toLowerCase()
  return /^[0-9a-f]{64}$/.test(digits) ? digits : null
}

/** Groups of two digits, so a long fingerprint can be read and compared. A space follows every eight. */
export function formatFingerprint(fingerprint: string): string {
  return fingerprint.toUpperCase().match(/.{2}/g)?.join(':').replace(/(?:..:){8}/g, '$& ') ?? fingerprint
}
