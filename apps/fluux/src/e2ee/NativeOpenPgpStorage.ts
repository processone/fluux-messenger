import type { StorageBackend } from '@fluux/sdk'
import { LocalStorageStorageBackend } from './LocalStorageStorageBackend'

type Snapshot = { revision: number; entries: Record<string, string> }
type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>
const prefix = 'e2ee/openpgp\0'

function encode(value: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < value.length; i += 8192) binary += String.fromCharCode(...value.subarray(i, i + 8192))
  return btoa(binary)
}

function name(key: string): string {
  if (!key.startsWith(prefix)) throw new Error('Unexpected OpenPGP storage namespace')
  return key.slice(prefix.length)
}

/** A desktop session owns one revision. A stale session cannot replace a newer snapshot. */
export class NativeOpenPgpStorage implements StorageBackend {
  private snapshot?: Promise<Snapshot>
  private writes = Promise.resolve()

  constructor(private readonly account: string, private readonly invoke: Invoke) {}

  private async open(): Promise<Snapshot> {
    const account = this.account
    const saved = await this.invoke<Snapshot | null>('openpgp_trust_read', { account })
    const legacy = new LocalStorageStorageBackend(account)
    // Only absence authorizes import. A refused or unreadable store must not
    // cause an old WebKit copy to replace a newer decision.
    let snapshot = saved
    if (saved === null) {
      const entries: Record<string, string> = {}
      for (const key of await legacy.list(prefix)) {
        const value = await legacy.get(key)
        if (!value) throw new Error('Unreadable legacy OpenPGP trust entry')
        entries[name(key)] = encode(value)
      }
      snapshot = await this.commit(0, entries)
    }
    if (!snapshot) throw new Error('OpenPGP trust storage unavailable')
    // Repeat cleanup after an interrupted migration. Native data wins even
    // when the webview restored the old entries on restart.
    try {
      for (const key of await legacy.list(prefix)) await legacy.delete(key)
    } catch { /* a later launch can finish cleanup */ }
    return snapshot
  }

  private async commit(expected: number, entries: Record<string, string>): Promise<Snapshot> {
    const revision = await this.invoke<number>('openpgp_trust_commit', { account: this.account, expected, entries })
    if (revision !== expected + 1) throw new Error('OpenPGP trust commit was not confirmed')
    return { revision, entries }
  }

  private read(): Promise<Snapshot> {
    return this.snapshot ??= this.open()
  }

  async get(key: string): Promise<Uint8Array | null> {
    await this.writes
    const { entries } = await this.read()
    const id = name(key)
    return Object.hasOwn(entries, id) ? Uint8Array.from(atob(entries[id]), c => c.charCodeAt(0)) : null
  }

  async list(start: string): Promise<string[]> {
    await this.writes
    return Object.keys((await this.read()).entries).map(key => prefix + key).filter(key => key.startsWith(start))
  }

  put(key: string, value: Uint8Array): Promise<void> {
    return this.applyBatch(new Map([[key, value]]))
  }

  delete(key: string): Promise<void> {
    return this.applyBatch(new Map([[key, null]]))
  }

  applyBatch(changes: ReadonlyMap<string, Uint8Array | null>): Promise<void> {
    const updates = Array.from(changes, ([key, value]) => [name(key), value === null ? null : encode(value)] as const)
    const write = this.writes.then(async () => {
      const previous = await this.read()
      const entries = { ...previous.entries }
      let changed = false
      for (const [key, value] of updates) {
        if ((entries[key] ?? null) === value) continue
        changed = true
        if (value === null) delete entries[key]
        else entries[key] = value
      }
      if (!changed) return
      const committed = await this.commit(previous.revision, entries)
      this.snapshot = Promise.resolve(committed)
    })
    this.writes = write.catch(() => {})
    return write
  }
}
