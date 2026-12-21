import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { StorageBackend } from '@fluux/sdk'

// Disposable test storage, not a substitute for the application's sealed store.
export class PeerStorage implements StorageBackend {
  private readonly directory: string

  constructor(directory: string) { this.directory = directory }

  private file(key: string) {
    return join(this.directory, Buffer.from(key).toString('base64url'))
  }

  async get(key: string): Promise<Uint8Array | null> {
    try { return await readFile(this.file(key)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async put(key: string, value: Uint8Array): Promise<void> {
    const file = this.file(key)
    const temporary = `${file}.${crypto.randomUUID()}.tmp`
    await writeFile(temporary, value, { mode: 0o600, flag: 'wx' })
    try { await rename(temporary, file) } finally { await rm(temporary, { force: true }) }
  }

  async delete(key: string): Promise<void> {
    await rm(this.file(key), { force: true })
  }

  async list(prefix: string): Promise<string[]> {
    return (await readdir(this.directory)).filter((file) => !file.endsWith('.tmp'))
      .map((file) => Buffer.from(file, 'base64url').toString()).filter((key) => key.startsWith(prefix))
  }
}
