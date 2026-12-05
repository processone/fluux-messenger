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

/** The one spelling of an account that the saved floor, native policy and retirement all key on. */
export function canonicalAccount(jid: string): string {
  const bare = getBareJid(jid.trim()).normalize('NFC').toLowerCase()
  if (!validateBareJid(bare).valid) throw new ConnectionError('Minimum connection level requires a valid account address', 'connection-policy')
  const at = bare.lastIndexOf('@')
  const domain = new URL(`https://${bare.slice(at + 1)}`)
  if (domain.port || domain.username || domain.password || domain.pathname !== '/' || domain.search || domain.hash) {
    throw new ConnectionError('Minimum connection level requires a valid account domain', 'connection-policy')
  }
  return `${bare.slice(0, at)}@${domain.hostname.replace(/\.$/, '')}`
}
function accountKey(jid: string): string {
  return `fluux:tls-minimum:${encodeURIComponent(canonicalAccount(jid))}`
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

interface Retirement {
  /** Retires what the platform holds under the old floor; a rejection refuses the change. */
  begin: (account: string) => Promise<void>
  /** The change has been saved or refused: what `begin` held off may report the saved floor again. */
  end: (account: string) => void
}
let retirement: Retirement | undefined
/** A platform that keeps credentials or snapshots elsewhere registers how to retire them first. */
export function setMinimumRetirement(hook: Retirement | undefined): void { retirement = hook }

const pendingSaves = new Map<string, Promise<void>>()
/** Resolves once no floor change for the account is in flight, whatever its outcome. */
export async function whenMinimumSaved(jid: string): Promise<void> {
  let account: string
  try { account = canonicalAccount(jid) } catch { return }
  while (pendingSaves.has(account)) await pendingSaves.get(account)!.catch(() => {})
}

/**
 * Applies a floor chosen in the interface. Whatever the platform holds under the old floor is
 * retired first, and a retirement that cannot be confirmed refuses the change, so the new floor
 * never takes effect while an older authority can still act. Sign-in waits on `whenMinimumSaved`
 * so it cannot open a socket under the old floor while this runs.
 */
export function commitConnectionMinimum(jid: string, value: number): Promise<void> {
  let account: string
  try { account = canonicalAccount(jid) } catch (error) { return Promise.reject(error) }
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    return Promise.reject(new Error('Minimum connection level is invalid or unsupported'))
  }
  const previous = pendingSaves.get(account)
  const run = (async () => {
    await previous?.catch(() => {})
    try {
      await retirement?.begin(account)
      saveConnectionMinimum(jid, value)
    } finally { retirement?.end(account) }
  })()
  const tracked = run.catch(() => {}).finally(() => { if (pendingSaves.get(account) === tracked) pendingSaves.delete(account) })
  pendingSaves.set(account, tracked)
  return run
}

export function connectionMinimumForDisplay(jid: string): number {
  if (!validateBareJid(getBareJid(jid.trim())).valid) return 0
  try { return readConnectionMinimum(jid) } catch { return -1 }
}
