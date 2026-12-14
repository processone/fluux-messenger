import { raceDeadline } from '../../utils/deadline'
import { getBareJid } from '../jid'

export type SnapshotBucket = 'roster' | 'rooms' | 'profile' | 'serverInfo'
type Bucket = SnapshotBucket | 'session'

export const ACCOUNT_STORAGE_WAIT_MS = 750

export class AccountStorageWrites {
  private readonly accounts = new Map<string, Map<Bucket, Promise<void>>>()

  pending(jid: string, bucket: Bucket): boolean {
    return this.accounts.get(getBareJid(jid))?.has(bucket) ?? false
  }

  enqueue(jid: string, bucket: Bucket, write: () => unknown): Promise<void> {
    jid = getBareJid(jid)
    let buckets = this.accounts.get(jid)
    if (!buckets) this.accounts.set(jid, buckets = new Map())
    const run = async () => { await write() }
    const previous = buckets.get(bucket)
    const pending = (previous ? previous.then(run) : run()).catch(() => {
      // A failed adapter write must not prevent a later write or clear.
    })
    buckets.set(bucket, pending)
    void pending.then(() => {
      if (buckets.get(bucket) === pending) buckets.delete(bucket)
      if (buckets.size === 0) this.accounts.delete(jid)
    })
    return pending
  }

  ready(jid: string, bucket?: Bucket): boolean | Promise<boolean> {
    jid = getBareJid(jid)
    const tail = () => {
      const writes = this.accounts.get(jid)
      return bucket ? writes?.get(bucket) : writes && Promise.all(writes.values())
    }
    let pending = tail()
    if (!pending) return true
    let waiting = true
    const drain = async () => {
      while (waiting && pending) {
        await pending
        pending = tail()
      }
      return waiting
    }
    return raceDeadline(drain(), ACCOUNT_STORAGE_WAIT_MS, () => (waiting = false))
  }
}
