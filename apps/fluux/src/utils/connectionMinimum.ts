import { getBareJid, validateBareJid } from '@fluux/sdk'

function accountKey(jid: string): string {
  const bare = getBareJid(jid.trim()).normalize('NFC').toLowerCase()
  if (!validateBareJid(bare).valid) throw new Error('Minimum connection level requires a valid account address')
  const at = bare.lastIndexOf('@')
  const domain = new URL(`https://${bare.slice(at + 1)}`)
  if (domain.port || domain.username || domain.password || domain.pathname !== '/' || domain.search || domain.hash) {
    throw new Error('Minimum connection level requires a valid account domain')
  }
  const canonical = `${bare.slice(0, at)}@${domain.hostname.replace(/\.$/, '')}`
  return `fluux:tls-minimum:${encodeURIComponent(canonical)}`
}

export function readConnectionMinimum(jid: string): number {
  const key = accountKey(jid)
  let stored: string | null
  try { stored = localStorage.getItem(key) }
  catch { throw new Error('Minimum connection level could not be read: Storage unavailable') }
  if (stored === null) return 0
  if (!/^[0-3]$/.test(stored)) {
    throw new Error('Minimum connection level is invalid or unsupported; choose a supported minimum explicitly')
  }
  return Number(stored)
}

export function saveConnectionMinimum(jid: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw new Error('Minimum connection level is invalid or unsupported')
  }
  localStorage.setItem(accountKey(jid), String(value))
}

export function connectionMinimumForDisplay(jid: string): number {
  if (!validateBareJid(getBareJid(jid.trim())).valid) return 0
  try { return readConnectionMinimum(jid) } catch { return -1 }
}
