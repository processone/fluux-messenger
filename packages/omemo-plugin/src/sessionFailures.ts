import type { PluginStorage } from '@fluux/sdk'

/**
 * How many different live messages from one device must fail in a row before its session is
 * replaced. Anyone able to inject a stanza can fake one failure.
 */
export const FAILURES_BEFORE_REPAIR = 3

/** A session is replaced on failures alone at most this often, so faked ones cannot keep us replacing it. */
export const REPAIR_INTERVAL_MS = 24 * 60 * 60 * 1000

interface FailureRecord {
  /** Digests of the failed messages, so a message delivered again counts once. */
  failed: string[]
  repairedAt?: number
}

/**
 * Tells a session that stopped matching the other device from a stray unreadable message.
 * Kept across restarts, since a device may write only once per run. A storage error is reported
 * and never thrown: the message at hand has already moved its session on, and must still be shown.
 */
export class SessionFailures {
  private readonly records = new Map<string, FailureRecord>()
  private readonly tails = new Map<string, Promise<FailureRecord>>()

  constructor(
    private readonly storage: PluginStorage,
    private readonly now: () => number,
    private readonly onStorageError: (err: unknown) => void,
  ) {}

  /** Counts a message no session opened. Resolves whether the session should now be replaced. */
  failed(device: string, message: string): Promise<boolean> {
    return this.change(device, (record) => {
      if (this.resting(record) || record.failed.includes(message)) return
      record.failed = [...record.failed, message].slice(0, FAILURES_BEFORE_REPAIR)
    }).then((record) => this.due(record))
  }

  /** A message opened, so the session works. */
  async opened(device: string): Promise<void> {
    await this.change(device, (record) => { record.failed = [] })
  }

  async replaced(device: string): Promise<void> {
    await this.change(device, (record) => {
      record.failed = []
      record.repairedAt = this.now()
    })
  }

  async isDue(device: string): Promise<boolean> {
    return this.due(await this.change(device, () => {}))
  }

  private due(record: FailureRecord): boolean {
    return record.failed.length >= FAILURES_BEFORE_REPAIR && !this.resting(record)
  }

  private resting({ repairedAt }: FailureRecord): boolean {
    const elapsed = this.now() - (repairedAt ?? NaN)
    return elapsed >= 0 && elapsed < REPAIR_INTERVAL_MS
  }

  private change(device: string, apply: (record: FailureRecord) => void): Promise<FailureRecord> {
    const run = (this.tails.get(device) ?? Promise.resolve()).then(async () => {
      const key = `session-failures/${device}`
      const record = this.records.get(device) ?? await this.load(key)
      const next = { ...record }
      apply(next)
      this.records.set(device, next)
      if (next.failed.length !== record.failed.length || next.repairedAt !== record.repairedAt) {
        await this.storage.put(key, new TextEncoder().encode(JSON.stringify(next))).catch(this.onStorageError)
      }
      return next
    })
    this.tails.set(device, run)
    void run.then(() => { if (this.tails.get(device) === run) this.tails.delete(device) })
    return run
  }

  private async load(key: string): Promise<FailureRecord> {
    try {
      const bytes = await this.storage.get(key)
      if (bytes) return JSON.parse(new TextDecoder().decode(bytes)) as FailureRecord
    } catch (err) {
      this.onStorageError(err)
    }
    return { failed: [] }
  }
}
