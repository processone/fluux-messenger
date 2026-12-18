/* eslint-disable @typescript-eslint/triple-slash-reference -- The protocol harness uses the SDK's ambient XMPP types. */
/// <reference path="../../../../../packages/fluux-sdk/src/xmpp.d.ts" />
/// <reference path="../../../../../packages/fluux-sdk/src/types/ltx.d.ts" />
/* eslint-enable @typescript-eslint/triple-slash-reference */
import { createElement } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { AndroidNotificationsCard } from '@/components/settings-components/AndroidNotificationsCard'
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
const retirement: string[] = []
const revoke = vi.fn(async (_generation: string, _timeoutMs: number) => { retirement.push('adapter revoke') })
const iq: Element[] = []
let disco: (request: Element) => Promise<Element>
let holdEnable: ((request: Element) => Promise<Element>) | undefined
let holdDisable: ((request: Element) => Promise<Element>) | undefined
const noPush = (request: Element) => xml('iq', { type: 'result', id: request.attrs.id },
  xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' }, xml('feature', { var: 'urn:xmpp:mam:2' })))
const xmpp = new Push({
  getCurrentJid: () => connectionStore.getState().jid,
  getXmpp: () => null,
  sendIQ: async (request: Element) => {
    iq.push(request)
    if (request.attrs.type === 'get') return disco(request)
    if (holdEnable && request.getChild('enable', 'urn:xmpp:push:0')) return holdEnable(request)
    if (request.getChild('disable', 'urn:xmpp:push:0')) {
      retirement.push('XMPP disable')
      if (holdDisable) return holdDisable(request)
    }
    return xml('iq', { type: 'result', id: request.attrs.id })
  },
  emitSDK: (event, payload) => {
    if (event === 'connection:push-status' && payload && 'status' in payload) {
      pushState(payload.status as PushStatus, 'confirmedUnsupported' in payload && payload.confirmedUnsupported === true)
    }
  },
} as ModuleDependencies)
let stop: () => void
let optedIn: boolean
let generation: string | undefined
let nativeRegistration: typeof registration
let available: boolean
const operations: string[] = []
let onPhase: ((payload: { kind: 'fresh' | 'resumed' }) => void) | undefined
let onPushState: ((payload: { status: PushStatus; confirmedUnsupported?: true }) => void) | undefined
const subscribe = ((event: string, handler: never) => {
  if (event === 'connection:session') onPhase = handler
  if (event === 'connection:push-status') onPushState = handler
  return () => { onPhase = onPushState = undefined }
}) as XMPPClient['subscribe']
const client = { push: xmpp, subscribe }
const transition = (kind: 'online' | 'resumed') => onPhase?.({ kind: kind === 'online' ? 'fresh' : 'resumed' })
function pushState(status: PushStatus, confirmedUnsupported = false) {
  connectionStore.getState().setPushStatus(status)
  onPushState?.(confirmedUnsupported ? { status, confirmedUnsupported: true } : { status })
}
let bridgeReject: string | undefined
let invalidation: Promise<void> | undefined
let activation: Promise<void> | undefined
let lostInvalidation: string | undefined
let lease: string
let holdStatus: Promise<void> | undefined
let revokeGate: Promise<void> | undefined
let endpointChanged: () => void

beforeAll(() => installAndroidPushProvider({ route, register, revoke, onChange: callback => { endpointChanged = callback } }))
beforeEach(async () => {
  vi.clearAllMocks()
  register.mockReset().mockResolvedValue(registration)
  operations.length = 0
  iq.length = 0
  retirement.length = 0
  disco = async () => { throw new Error('Discovery IQ timed out') }
  invalidation = undefined
  activation = undefined
  lostInvalidation = undefined
  lease = 'native-owner-lease'
  holdStatus = undefined
  revokeGate = undefined
  holdEnable = undefined
  holdDisable = undefined
  optedIn = false
  available = true
  bridgeReject = undefined
  generation = undefined
  nativeRegistration = registration
  vi.mocked(invoke).mockImplementation(async (_command, input) => {
    const args = (input as { args: { operation: string; optedIn?: boolean; generation?: string; registration?: typeof registration; fenceActivation?: string; lease?: string } }).args
    operations.push(args.operation)
    if (bridgeReject === args.operation) throw new Error("Unavailable fixture bridge")
    if (!available) return { available: false }
    if (args.operation === 'status') await holdStatus
    if (args.operation === 'revoke') await revokeGate
    if (args.operation === 'preference') optedIn = args.optedIn === true
    if (args.operation === 'revoke') optedIn = false
    if (args.operation === 'status' && args.fenceActivation === lease) lease = 'fenced-owner-lease'
    if (args.operation === 'activate' && args.lease === lease) {
      generation = args.generation
      nativeRegistration = args.registration ?? registration
      await activation
    }
    const result = {
      available, route, optedIn, permission: true, lease,
      registered: generation !== undefined,
      ...(generation && { generation, registration: nativeRegistration }),
      activated: args.operation === 'activate' && generation === args.generation,
    }
    if (args.operation === 'revoke' || args.operation === 'disarm' || (args.operation === 'preference' && !args.optedIn)) {
      await invalidation
      generation = undefined
      if (lostInvalidation === args.operation) return new Promise(() => {})
      retirement.push('native acknowledgment')
    }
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
  disco = async request => noPush(request)
  expect(await xmpp.checkSupport()).toBe(false)
  await vi.waitFor(() => expect(readAndroidPushStatus()).toMatchObject({ phase: 'unsupported', optedIn: true }))
  expect(operations).toContain('disarm')
  expect(iq.at(-1)?.getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
})

it('retries a disarm rejected before native execution without claiming the route is disarmed', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  bridgeReject = 'disarm'
  disco = async request => noPush(request)
  expect(await xmpp.checkSupport()).toBe(false)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('failed'))
  operations.length = 0
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(operations).toContain('status'))
  expect(readAndroidPushStatus().phase).toBe('failed')
  expect(generation).toBe(previous)
  expect(retirement).toEqual([])
  bridgeReject = undefined
  retryAndroidPush()
  await vi.waitFor(() => expect(readAndroidPushStatus()).toMatchObject({ phase: 'unsupported', optedIn: true }))
  expect(generation).toBeUndefined()
  expect(retirement).toEqual(['native acknowledgment', 'XMPP disable', 'adapter revoke'])
  expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number))
})

it('keeps the working generation when fresh discovery supersedes a failed disarm', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  bridgeReject = 'disarm'
  disco = async request => noPush(request)
  expect(await xmpp.checkSupport()).toBe(false)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('failed'))
  bridgeReject = undefined
  operations.length = 0
  let finish!: (node: typeof registration) => void
  register.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  transition('online')
  pushState('available')
  try {
    await retryAndroidPush()
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2))
    expect(generation).toBe(previous)
    expect(operations).not.toContain('disarm')
    expect(retirement).toEqual([])
  } finally { finish?.(registration) }
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number)))
})

it('repeats a failed explicit opt-out when Retry is pressed', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  bridgeReject = 'preference'
  await expect(setAndroidPushOptIn(false)).rejects.toThrow('Unavailable fixture bridge')
  expect(generation).toBe(previous)
  expect(retirement).toEqual([])
  bridgeReject = undefined
  await retryAndroidPush()
  await vi.waitFor(() => expect(readAndroidPushStatus()).toMatchObject({ phase: 'off', optedIn: false }))
  expect(generation).toBeUndefined()
  expect(retirement).toEqual(['native acknowledgment', 'XMPP disable', 'adapter revoke'])
  expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number))
})

it('retains the armed generation after inconclusive or superseded discovery', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  operations.length = 0
  transition('online')
  expect(await xmpp.checkSupport()).toBe(false)
  await vi.waitFor(() => expect(operations).toContain('status'))
  expect(readAndroidPushStatus().phase).toBe('active')
  let finish!: () => void
  disco = request => new Promise(resolve => { finish = () => resolve(noPush(request)) })
  let currentSession = true
  const pending = xmpp.checkSupport(() => currentSession)
  currentSession = false
  transition('online')
  pushState('enabled')
  finish()
  await pending
  expect(connectionStore.getState().pushStatus).toBe('enabled')
  expect(operations).not.toContain('disarm')
  expect(generation).toBe(previous)
  expect(revoke).not.toHaveBeenCalled()
})

it.each(['opt-out', 'logout'] as const)('confirms native %s before the SDK disable IQ and exact adapter revocation', async action => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  let acknowledge!: () => void
  invalidation = new Promise(resolve => { acknowledge = resolve })
  operations.length = 0
  const ending = action === 'logout' ? endAndroidPushAccount() : setAndroidPushOptIn(false)
  try {
    await vi.waitFor(() => expect(operations).toContain(action === 'logout' ? 'revoke' : 'preference'))
    expect(retirement).toEqual([])
  } finally {
    acknowledge()
    await ending
  }
  expect(retirement).toEqual(['native acknowledgment', 'XMPP disable', 'adapter revoke'])
  expect(generation).toBeUndefined()
  expect(iq[1].getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
  expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number))
})

it('refuses logout without touching the server if native revocation is unconfirmed', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  bridgeReject = 'revoke'
  try {
    await expect(endAndroidPushAccount()).rejects.toThrow('Could not confirm Android push logout')
    expect(retirement).toEqual([])
  } finally { bridgeReject = undefined }
})

it.each(['acknowledged', 'rejected'] as const)('shares a held native logout result when %s', async outcome => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  let read!: () => void
  let settle!: () => void
  holdStatus = new Promise(resolve => { read = resolve })
  revokeGate = new Promise((resolve, reject) => {
    settle = outcome === 'acknowledged' ? resolve : () => reject(new Error('Native revoke not executed'))
  })
  operations.length = 0
  let completed = 0
  const first = endAndroidPushAccount().then(() => { completed++ })
  const second = endAndroidPushAccount().then(() => { completed++ })
  const results = Promise.allSettled([first, second])
  try {
    await vi.waitFor(() => expect(operations).toContain('status'))
    expect(completed).toBe(0)
    read()
    await vi.waitFor(() => expect(operations).toContain('revoke'))
    expect(completed).toBe(0)
    expect(retirement).toEqual([])
  } finally {
    read()
    settle()
    await results
    revokeGate = undefined
  }
  expect(operations.filter(operation => operation === 'revoke')).toHaveLength(1)
  if (outcome === 'acknowledged') {
    expect(await results).toEqual([{ status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }])
    expect(retirement).toEqual(['native acknowledgment', 'XMPP disable', 'adapter revoke'])
    expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number))
  } else {
    expect(await results).toEqual(Array.from({ length: 2 }, () => ({ status: 'rejected', reason: expect.objectContaining({ message: 'Could not confirm Android push logout' }) })))
    expect(generation).toBe(previous)
    expect(retirement).toEqual([])
  }
})

it('retires the armed generation without waiting for a replacement endpoint', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  let finish!: (node: typeof registration) => void
  register.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  transition('online')
  pushState('available')
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2))
  try {
    await endAndroidPushAccount()
    expect(iq[1]?.getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
    expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number))
  } finally {
    connectionStore.getState().setStatus('disconnected')
    finish({ ...registration, node: 'devices/replacement' })
    await Promise.resolve()
  }
  expect(iq).toHaveLength(2)
})

it.each(['replacement', 'handset'] as const)('retires the held enable for %s on logout without waiting for its reply', async suffix => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  const next = { ...registration, node: `devices/${suffix}` }
  let release!: () => void
  holdEnable = request => new Promise(resolve => {
    release = () => resolve(xml('iq', { type: 'result', id: request.attrs.id }))
  })
  register.mockResolvedValueOnce(next)
  transition('online')
  pushState('available')
  await vi.waitFor(() => {
    expect(iq).toHaveLength(2)
    expect(iq[1].getChild('enable', 'urn:xmpp:push:0')?.attrs).toMatchObject(next)
  })
  const replacement = register.mock.calls[1][0]
  let acknowledge!: () => void
  invalidation = new Promise(resolve => { acknowledge = resolve })
  operations.length = 0
  const ending = endAndroidPushAccount()
  try {
    await vi.waitFor(() => expect(operations).toContain('revoke'))
    expect(retirement).toEqual([])
    acknowledge()
    await ending
    expect(retirement[0]).toBe('native acknowledgment')
    const nodes = iq.slice(2).map(stanza => stanza.getChild('disable', 'urn:xmpp:push:0')?.attrs.node)
    expect(nodes).toEqual(suffix === 'handset' ? [registration.node] : [registration.node, next.node])
    expect(revoke.mock.calls.map(([id]) => id).sort()).toEqual([previous, replacement].sort())
  } finally {
    acknowledge()
    await ending
    release()
  }
  await vi.waitFor(() => expect(connectionStore.getState().pushStatus).toBe('enabled'))
  expect(operations).not.toContain('activate')
  expect(revoke).toHaveBeenCalledTimes(2)
})

it.each(['fresh session', 'transport loss'] as const)('retires the displaced generation when %s supersedes a held activation acknowledgment', async interruption => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  const next = { ...registration, node: 'devices/replacement' }
  let acknowledge!: () => void
  activation = new Promise(resolve => { acknowledge = resolve })
  register.mockResolvedValueOnce(next)
  transition('online')
  pushState('available')
  try {
    await vi.waitFor(() => expect(generation).toBe(register.mock.calls[1]?.[0]))
    expect(revoke).not.toHaveBeenCalled()
    if (interruption === 'transport loss') {
      connectionStore.getState().setStatus('reconnecting')
      acknowledge()
      window.dispatchEvent(new Event('focus'))
      await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('offline'))
      connectionStore.getState().setStatus('online')
    }
    register.mockRejectedValue(new Error('Replacement endpoint temporarily unavailable'))
    transition('online')
    pushState('available')
    acknowledge()
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number)))
    expect(iq[2]?.getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
    expect(generation).toBe(register.mock.calls[1][0])
  } finally { acknowledge() }
})

it('includes an outstanding old-node retirement in online logout', async () => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  const next = { ...registration, node: 'devices/replacement' }
  let release!: () => void
  holdDisable = request => {
    const result = xml('iq', { type: 'result', id: request.attrs.id })
    if (request.getChild('disable', 'urn:xmpp:push:0')?.attrs.node !== registration.node) return Promise.resolve(result)
    return new Promise(resolve => { release = () => resolve(result) })
  }
  register.mockResolvedValueOnce(next)
  transition('online')
  pushState('available')
  await vi.waitFor(() => expect(iq[2]?.getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration))
  const replacement = generation
  let ended = false
  const ending = endAndroidPushAccount().then(() => { ended = true })
  try {
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(replacement, expect.any(Number)))
    expect(ended).toBe(false)
    expect(revoke).toHaveBeenCalledWith(previous, expect.any(Number))
    expect(iq[3]?.getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(next)
  } finally {
    release()
    await ending
  }
  expect(revoke).toHaveBeenCalledTimes(2)
})

it.each(['no newer request', 'endpoint changed'] as const)('recovers the lost activation reply with %s', async pending => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  const next = { ...registration, node: 'devices/replacement' }
  let acknowledge!: () => void
  activation = new Promise(resolve => { acknowledge = resolve })
  let finish!: (node: typeof registration) => void
  register.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const latest = { ...registration, node: 'devices/latest' }
  vi.useFakeTimers()
  try {
    transition('online')
    pushState('available')
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2))
    if (pending === 'endpoint changed') {
      register.mockResolvedValueOnce(latest)
      endpointChanged()
    }
    finish(next)
    await vi.waitFor(() => expect(generation).toBe(register.mock.calls[1][0]))
    expect(retirement).toEqual([])
    activation = undefined
    await vi.advanceTimersByTimeAsync(1500)
    expect(lease).toBe('fenced-owner-lease')
    expect(iq[2]?.getChild('disable', 'urn:xmpp:push:0')?.attrs).toMatchObject(registration)
    expect(revoke.mock.calls[0]?.[0]).toBe(previous)
    await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
    if (pending === 'endpoint changed') {
      expect(register).toHaveBeenCalledTimes(3)
      expect(iq[3]?.getChild('enable', 'urn:xmpp:push:0')?.attrs).toMatchObject(latest)
      expect(generation).toBe(register.mock.calls[2][0])
      expect(revoke.mock.calls.map(([id]) => id)).toEqual([previous, register.mock.calls[1][0]])
    } else {
      expect(register).toHaveBeenCalledTimes(2)
      expect(generation).toBe(register.mock.calls[1][0])
      expect(revoke).toHaveBeenCalledExactlyOnceWith(previous, expect.any(Number))
    }
  } finally {
    acknowledge()
    vi.useRealTimers()
  }
})

it.each(['preference', 'disarm', 'revoke'] as const)('recovers the exact retired registration after a lost %s reply', async operation => {
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('off'))
  await setAndroidPushOptIn(true)
  await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('active'))
  const previous = generation
  lostInvalidation = operation
  disco = async request => noPush(request)
  vi.useFakeTimers()
  try {
    const pending = operation === 'preference' ? setAndroidPushOptIn(false).catch(() => {}) :
      operation === 'revoke' ? endAndroidPushAccount().catch(() => {}) : xmpp.checkSupport()
    await vi.waitFor(() => expect(generation).toBeUndefined())
    await vi.advanceTimersByTimeAsync(1500)
    await pending
    expect(retirement).toEqual([])
    expect(revoke).not.toHaveBeenCalled()
  } finally {
    lostInvalidation = undefined
    vi.useRealTimers()
  }
  if (operation === 'preference') {
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(readAndroidPushStatus()).toMatchObject({ phase: 'failed', optedIn: false }))
    const card = render(createElement(AndroidNotificationsCard))
    try {
      expect(screen.getByRole('switch')).toBeDisabled()
      fireEvent.click(screen.getByRole('button'))
      await vi.waitFor(() => expect(readAndroidPushStatus()).toMatchObject({ phase: 'off', optedIn: false }))
    } finally { card.unmount() }
  } else if (operation === 'disarm') {
    await vi.waitFor(() => expect(readAndroidPushStatus().phase).toBe('failed'))
    await retryAndroidPush()
    await vi.waitFor(() => expect(readAndroidPushStatus()).toMatchObject({ phase: 'unsupported', optedIn: true }))
  } else {
    await endAndroidPushAccount()
  }
  expect(iq.filter(stanza => stanza.getChild('disable', 'urn:xmpp:push:0')).map(stanza => stanza.children[0]))
    .toMatchObject([{ attrs: registration }])
  expect(retirement).toEqual(['native acknowledgment', 'XMPP disable', 'adapter revoke'])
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
