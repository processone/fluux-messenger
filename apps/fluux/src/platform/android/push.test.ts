/* eslint-disable @typescript-eslint/triple-slash-reference -- The protocol harness uses the SDK's ambient XMPP types. */
/// <reference path="../../../../../packages/fluux-sdk/src/xmpp.d.ts" />
/// <reference path="../../../../../packages/fluux-sdk/src/types/ltx.d.ts" />
/* eslint-enable @typescript-eslint/triple-slash-reference */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { connectionStore } from '@fluux/sdk'
import { xml, type Element } from '@xmpp/client'
import { Push } from '../../../../../packages/fluux-sdk/src/core/modules/Push'
import type { ModuleDependencies } from '../../../../../packages/fluux-sdk/src/core/modules/BaseModule'
import { invoke } from '@tauri-apps/api/core'
import { connectAndroidPush, endAndroidPushAccount, installAndroidPushProvider, prepareAndroidPushAccount, readAndroidPushStatus, setAndroidPushOptIn } from './push'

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
      connectionStore.getState().setPushStatus(payload.status as 'available' | 'enabled' | 'failed')
    }
  },
} as ModuleDependencies)
let stop: () => void
let optedIn: boolean
let generation: string | undefined
let available: boolean
const operations: string[] = []

beforeAll(() => installAndroidPushProvider({ route, register, revoke }))
beforeEach(async () => {
  vi.clearAllMocks()
  register.mockReset().mockResolvedValue(registration)
  operations.length = 0
  iq.length = 0
  optedIn = false
  available = true
  generation = undefined
  vi.mocked(invoke).mockImplementation(async (_command, input) => {
    const args = (input as { args: { operation: string; optedIn?: boolean; generation?: string } }).args
    operations.push(args.operation)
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
    if (args.operation === 'revoke' || (args.operation === 'preference' && !args.optedIn)) generation = undefined
    return result
  })
  connectionStore.getState().setJid(`${account}/Fluux`)
  connectionStore.getState().setStatus('online')
  connectionStore.getState().setPushStatus('available')
  stop = connectAndroidPush(xmpp)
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
  connectionStore.getState().setPushStatus('available')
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
  finish(registration)
  await prepareAndroidPushAccount('sam@chat.example.test')
  expect(iq).toHaveLength(0)
  expect(operations).not.toContain('activate')
})
