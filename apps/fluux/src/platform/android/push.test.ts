/* eslint-disable @typescript-eslint/triple-slash-reference -- The protocol harness uses the SDK's ambient XMPP types. */
/// <reference path="../../../../../packages/fluux-sdk/src/xmpp.d.ts" />
/// <reference path="../../../../../packages/fluux-sdk/src/types/ltx.d.ts" />
/* eslint-enable @typescript-eslint/triple-slash-reference */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { connectionStore, type PushStatus } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { xml, type Element } from '@xmpp/client'
import { Push } from '../../../../../packages/fluux-sdk/src/core/modules/Push'
import type { ModuleDependencies } from '../../../../../packages/fluux-sdk/src/core/modules/BaseModule'
import { invoke } from '@tauri-apps/api/core'
import { connectAndroidPush, endAndroidPushAccount, installAndroidPushProvider, prepareAndroidPushAccount, readAndroidPushStatus, retryAndroidPush, setAndroidPushOptIn } from './push'

vi.mock('@fluux/sdk', async () => ({
  connectionStore: (await import('../../../../../packages/fluux-sdk/src/stores/connectionStore')).connectionStore,
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@/hooks/useNotificationPermission', () => ({ requestNotificationPermission: async () => true }))

const route = 'disposable-direct-alerts'
const account = 'alix@chat.example.test'
const registration = { jid: 'push.chat.example.test', node: 'devices/handset' }
const register = vi.fn<(generation: string) => Promise<typeof registration>>()
const revoke = vi.fn(async (_generation: string, _timeoutMs: number) => {})
const iq: Element[] = []
const xmpp = new Push({
  getCurrentJid: () => connectionStore.getState().jid,
  getXmpp: () => null,
  sendIQ: async (request: Element) => {
    iq.push(request)
    return xml('iq', { type: 'result', id: request.attrs.id })
  },
  emitSDK: (event, payload) => {
    if (event === 'connection:push-status' && payload && 'status' in payload) {
      pushState(payload.status as PushStatus)
    }
  },
} as ModuleDependencies)
let stop: () => void
let optedIn: boolean
let generation: string | undefined
let available: boolean
const operations: string[] = []
let onPhase: ((payload: { kind: 'fresh' | 'resumed' }) => void) | undefined
let onPushState: ((payload: { status: PushStatus }) => void) | undefined
const subscribe = ((event: string, handler: never) => {
  if (event === 'connection:session') onPhase = handler
  if (event === 'connection:push-status') onPushState = handler
  return () => { onPhase = onPushState = undefined }
}) as XMPPClient['subscribe']
const client = { push: xmpp, subscribe }
const transition = (kind: 'online' | 'resumed') => onPhase?.({ kind: kind === 'online' ? 'fresh' : 'resumed' })
function pushState(status: PushStatus) {
  connectionStore.getState().setPushStatus(status)
  onPushState?.({ status })
}
let bridgeReject: string | undefined

beforeAll(() => installAndroidPushProvider({ route, register, revoke }))
beforeEach(async () => {
  vi.clearAllMocks()
  register.mockReset().mockResolvedValue(registration)
  operations.length = 0
  iq.length = 0
  optedIn = false
  available = true
  bridgeReject = undefined
  generation = undefined
  vi.mocked(invoke).mockImplementation(async (_command, input) => {
    const args = (input as { args: { operation: string; optedIn?: boolean; generation?: string } }).args
    operations.push(args.operation)
    if (bridgeReject === args.operation) throw new Error("Unavailable fixture bridge")
    if (!available) return { available: false }
    if (args.operation === 'preference') optedIn = args.optedIn === true
    if (args.operation === 'revoke') optedIn = false
    if (args.operation === 'activate') generation = args.generation
    const result = {
      available, route, optedIn, permission: true, lease: 'native-owner-lease',
      registered: generation !== undefined,
      ...(generation && { generation, registration }),
      activated: args.operation === 'activate',
    }
    if (args.operation === 'revoke' || args.operation === 'disarm' || (args.operation === 'preference' && !args.optedIn)) generation = undefined
    return result
  })
  connectionStore.getState().setJid(`${account}/Fluux`)
  connectionStore.getState().setStatus('online')
  pushState('available')
  stop = connectAndroidPush(client)
  await prepareAndroidPushAccount(account)
})
afterEach(async () => {
  connectionStore.getState().setStatus('disconnected')
  await endAndroidPushAccount()
  stop()
})

it('keeps the approved Android path off without a qualified native route or explicit opt-in', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  expect(register).not.toHaveBeenCalled()
  available = false
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(readAndroidPushStatus().provider).toBeNull())
  expect(register).not.toHaveBeenCalled()
  expect(iq).toHaveLength(0)
})

it('uses XEP-0357 once for opt-in, not again on warm return unless a fresh session offers push', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  expect(iq).toHaveLength(1)
  expect(iq[0].getChild('enable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
  const first = generation
  operations.length = 0
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(operations).toContain('status'))
  expect(register).toHaveBeenCalledTimes(1)
  pushState('available')
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(first, expect.any(Number)))
  expect(register).toHaveBeenCalledTimes(2)
  expect(generation).not.toBe(first)
  expect(iq).toHaveLength(2)
  expect(iq[1].getChild('enable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
})

it('revokes local ownership on offline logout and refuses an in-flight reply from that account', async () => {
  let finish!: (value: typeof registration) => void
  register.mockReturnValue(new Promise(resolve => { finish = resolve }))
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1))
  connectionStore.getState().setStatus('disconnected')
  await endAndroidPushAccount()
  expect(operations).toContain('revoke')
  await prepareAndroidPushAccount('sam@chat.example.test')
  connectionStore.getState().setJid('sam@chat.example.test/Fluux')
  connectionStore.getState().setStatus('online')
  transition('online')
  finish(registration)
  await Promise.resolve()
  expect(iq).toHaveLength(0)
  expect(operations).not.toContain('activate')
})


it('processes an offline opt-in on SM resume without waiting for a push-status change', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  connectionStore.getState().setStatus('reconnecting')
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('offline'))
  expect(iq).toHaveLength(0)
  connectionStore.getState().setStatus('online')
  transition('resumed')
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  expect(iq[0].getChild('enable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
})

it('keeps the previous generation on a failed rotation and retries the replacement', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  register.mockRejectedValueOnce(new Error('Gateway temporarily unavailable'))
  transition('online')
  pushState('available')
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('failed'))
  expect(generation).toBe(previous)
  expect(revoke).not.toHaveBeenCalled()
  pushState('enabled')
  retryAndroidPush()
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  expect(generation).not.toBe(previous)
  expect(revoke).toHaveBeenCalledWith(previous, expect.any(Number))
})

it('disarms the previous generation when a fresh server rejects XEP-0357 without clearing opt-in', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  transition('online')
  pushState('unsupported')
  await vi.waitFor(() => expect(readAndroidPushStatus()).toMatchObject({ phase: 'unsupported', optedIn: true }))
  expect(operations).toContain('disarm')
  expect(iq.at(-1)?.getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
})

it.each(['opt-out', 'logout'] as const)('confirms native %s before the SDK disable IQ and exact adapter revocation', async action => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  if (action === 'logout') {
    bridgeReject = 'revoke'
    await expect(endAndroidPushAccount()).rejects.toThrow('Could not confirm Android push logout')
    expect(iq).toHaveLength(1)
    expect(revoke).not.toHaveBeenCalled()
    bridgeReject = undefined
    await endAndroidPushAccount()
  } else {
    await setAndroidPushOptIn(false)
  }
  expect(generation).toBeUndefined()
  expect(iq[1].getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
  expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number))
})

it('reuses a native registration on cold SM resume before the SDK has a push status', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  optedIn = true
  generation = 'existing-device-generation'
  pushState('unknown')
  transition('resumed')
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  expect(iq).toHaveLength(0)
  expect(register).not.toHaveBeenCalled()
})

it('does not lose a fresh-session request while the old gateway IQ is waiting', async () => {
  let resolve!: (node: typeof registration) => void
  register.mockReturnValueOnce(new Promise(done => { resolve = done }))
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1))
  transition('online')
  pushState('available')
  resolve({ ...registration, node: 'devices/retired' })
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  expect(register).toHaveBeenCalledTimes(2)
  expect(iq.filter(stanza => stanza.getChild('enable', 'urn:xmpp:push:0')).map(stanza => stanza.children[0]))
    .toMatchObject([{ attrs: registration }])
})
