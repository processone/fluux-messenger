import { expect, it, vi } from 'vitest'
import { SessionRepairs } from './SessionRepairs'

const peer = 'alice@example.com'
const device = { jid: peer, deviceId: '5', version: 'omemo2' }

it('binds one confirmation to one device, including across simultaneous requests', async () => {
  const repair = vi.fn().mockResolvedValue(true)
  const requests = new SessionRepairs(repair)
  requests.offer(peer, device, () => true)
  requests.offer(peer, device, () => true)
  requests.offer(peer, { ...device, version: 'legacy' }, () => true)
  expect(requests.snapshot()).toHaveLength(2)
  expect(repair).not.toHaveBeenCalled()
  const [first] = requests.snapshot()
  await Promise.all([requests.confirm(first), requests.confirm(first)])
  expect(repair).toHaveBeenCalledExactlyOnceWith(device, expect.any(Function))
  expect(requests.snapshot().map(r => r.device.version)).toEqual(['legacy'])
  expect(await requests.confirm(first)).toBe(false)
})

it('rejects a stale confirmation and never applies it to a new account or occupant', async () => {
  const repair = vi.fn().mockResolvedValue(true)
  const requests = new SessionRepairs(repair)
  let current = true
  requests.offer(peer, device, () => current)
  const [old] = requests.snapshot()
  current = false
  expect(await requests.confirm(old)).toBe(false)
  requests.clear()
  requests.offer(peer, device, () => true)
  expect(await requests.confirm(old)).toBe(false)
  expect(repair).not.toHaveBeenCalled()
})

it('requires a new click after failure and withdraws all prompts when the device recovers', async () => {
  const repair = vi.fn().mockResolvedValue(false)
  const requests = new SessionRepairs(repair)
  requests.offer(peer, device, () => true)
  requests.offer('team@conference.example.com', device, () => true)
  const [direct, room] = requests.snapshot()
  expect(await requests.confirm(direct)).toBe(false)
  expect(requests.pending(device)).toBe(true)
  requests.resolved(device)
  expect(requests.snapshot()).toEqual([])
  expect(await requests.confirm(room)).toBe(false)
  expect(repair).toHaveBeenCalledTimes(1)
})
