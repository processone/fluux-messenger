import { beforeEach, expect, it, vi } from 'vitest'
import { createPluginStorage } from '@fluux/sdk'
import { LocalStorageStorageBackend } from './LocalStorageStorageBackend'
import { NativeOpenPgpStorage } from './NativeOpenPgpStorage'

const jid = 'alice@example.org'
const scope = 'e2ee/openpgp'
const legacy = (account = jid) => createPluginStorage(new LocalStorageStorageBackend(account), scope)
const bytes = new Uint8Array([0, 255, 7])
beforeEach(() => localStorage.clear())

it('migrates only the current account and ignores a stale webview copy on restart', async () => {
  await legacy().put('trust-records', bytes)
  await legacy().put('trust-seal', bytes)
  await legacy('bob@example.org').put('trust-records', bytes)
  const invoke = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(1)
  const storage = createPluginStorage(new NativeOpenPgpStorage(jid, invoke), scope)
  expect(await storage.get('trust-records')).toEqual(bytes)
  expect(invoke).toHaveBeenLastCalledWith('openpgp_trust_commit', {
    account: jid, expected: 0, entries: { 'trust-records': 'AP8H', 'trust-seal': 'AP8H' },
  })
  expect(await legacy().list('')).toEqual([])
  expect(await legacy('bob@example.org').get('trust-records')).toEqual(bytes)
  await legacy().put('trust-records', bytes)
  invoke.mockResolvedValueOnce({ revision: 2, entries: { 'trust-records': 'AQ==' } })
  const restarted = createPluginStorage(new NativeOpenPgpStorage(jid, invoke), scope)
  expect(await restarted.get('trust-records')).toEqual(new Uint8Array([1]))
  expect(invoke).toHaveBeenCalledTimes(3)
})

it('preserves the original on failed migration and never falls back on native read failure', async () => {
  await legacy().put('trust-records', bytes)
  const failedCommit = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('unavailable'))
  await expect(new NativeOpenPgpStorage(jid, failedCommit).list('')).rejects.toThrow('unavailable')
  expect(await legacy().get('trust-records')).toEqual(bytes)
  // A commit would succeed here, so importing the webview copy after the failed read would be visible.
  const failedRead = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(1)
  await expect(new NativeOpenPgpStorage(jid, failedRead).list('')).rejects.toThrow('unavailable')
  expect(failedRead).toHaveBeenCalledOnce()
  expect(await legacy().get('trust-records')).toEqual(bytes)
})

it('keeps the previous snapshot until a batch is durably acknowledged', async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ revision: 4, entries: { 'trust-records': 'AQ==' } })
    .mockRejectedValueOnce(new Error('disk full'))
  const storage = createPluginStorage(new NativeOpenPgpStorage(jid, invoke), scope)
  await expect(storage.applyBatch!(new Map([['trust-records', bytes], ['trust-seal', bytes]]))).rejects.toThrow('disk full')
  expect(await storage.get('trust-records')).toEqual(new Uint8Array([1]))
  expect(await storage.get('trust-seal')).toBeNull()
})
