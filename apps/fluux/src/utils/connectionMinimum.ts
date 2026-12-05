import { ConnectionError, getBareJid, validateBareJid } from '@fluux/sdk'

const minimumChanged = 'fluux:tls-minimum-changed'

export function subscribeConnectionMinimum(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith('fluux:tls-minimum:')) onChange()
  }
  window.addEventListener(minimumChanged, onChange)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(minimumChanged, onChange)
    window.removeEventListener('storage', onStorage)
  }
}

function accountKey(jid: string): string {
  const bare = getBareJid(jid.trim()).normalize('NFC').toLowerCase()
  if (!validateBareJid(bare).valid) throw new ConnectionError('Minimum connection level requires a valid account address', 'connection-policy')
  const at = bare.lastIndexOf('@')
  const domain = new URL(`https://${bare.slice(at + 1)}`)
  if (domain.port || domain.username || domain.password || domain.pathname !== '/' || domain.search || domain.hash) {
    throw new ConnectionError('Minimum connection level requires a valid account domain', 'connection-policy')
  }
  const canonical = `${bare.slice(0, at)}@${domain.hostname.replace(/\.$/, '')}`
  return `fluux:tls-minimum:${encodeURIComponent(canonical)}`
}

export function readConnectionMinimum(jid: string): number {
  const key = accountKey(jid)
  let stored: string | null
  try { stored = localStorage.getItem(key) }
  catch { throw new ConnectionError('Minimum connection level could not be read: Storage unavailable', 'connection-policy') }
  if (stored === null) return 0
  if (!/^[0-3]$/.test(stored)) {
    throw new ConnectionError('Minimum connection level is invalid or unsupported; choose a supported minimum explicitly', 'connection-policy')
  }
  return Number(stored)
}

export function saveConnectionMinimum(jid: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw new ConnectionError('Minimum connection level is invalid or unsupported', 'connection-policy')
  }
  localStorage.setItem(accountKey(jid), String(value))
  window.dispatchEvent(new Event(minimumChanged))
}

type Retirement = (jid: string) => Promise<void>
let retire: Retirement | undefined
/** A platform that keeps credentials or snapshots elsewhere registers how to retire them first. */
export function setMinimumRetirement(hook: Retirement | undefined): void { retire = hook }

/**
 * Applies a floor chosen in the interface. Whatever the platform holds under the old floor is
 * retired first, and a retirement that cannot be confirmed refuses the change, so the new floor
 * never takes effect while an older authority can still act.
 */
export async function commitConnectionMinimum(jid: string, value: number): Promise<void> {
  accountKey(jid)
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw new Error('Minimum connection level is invalid or unsupported')
  }
  if (retire) await retire(jid)
  saveConnectionMinimum(jid, value)
}

export function connectionMinimumForDisplay(jid: string): number {
  if (!validateBareJid(getBareJid(jid.trim())).valid) return 0
  try { return readConnectionMinimum(jid) } catch { return -1 }
}
