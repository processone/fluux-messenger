import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { roomStore } from '../stores/roomStore'
import { createMessage, createRoom } from '../stores/roomStore.testHelpers'
import { makeReadPointer } from '../stores/shared/readPointer'
import { startRoomActivationProfile } from './roomActivationProfile'

const jid = 'private@conference.example.com'
const a = { ...createMessage('shared', jid, 'Nick', 'secret'), occupantId: 'one', stanzaId: 'first' }
const b = { ...a, occupantId: 'two', stanzaId: 'second' }
const load = vi.fn(async () => [a, b])
const around = vi.fn(async () => [a, b])
let profile: ReturnType<typeof startRoomActivationProfile>
const open = () => roomStore.getState().activateRoom(jid)

beforeEach(() => {
  vi.useFakeTimers()
  roomStore.setState({
    ...roomStore.getInitialState(), rooms: new Map([[jid, createRoom(jid)]]),
    messages: new Map([[jid, [a, b]]]), loadMessagesFromCache: load, loadMessagesAroundFromCache: around,
  })
  profile = startRoomActivationProfile()
})
afterEach(() => {
  profile.stop()
  roomStore.setState(roomStore.getInitialState())
  vi.clearAllMocks()
  vi.useRealTimers()
})

it('counts fast opens and measures the existing wait without extra reads or row data', async () => {
  load.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(8)
    return [{ ...a, timestamp: new Date(a.timestamp), ids: [a.id] }, b]
  })
  await open()
  expect(load).toHaveBeenCalledTimes(1)
  expect(around).not.toHaveBeenCalled()
  expect(roomStore.getState().activeRoomJid).toBe(jid)
  expect(profile.snapshot()).toMatchObject({
    completed: 1, resident: 1, matching: 1, candidates: 1, candidatePercent: 100,
    potentialMs: { total: 8, perOpen: 8, p50: 8, p95: 8 },
  })
  expect(JSON.stringify(profile.snapshot())).not.toMatch(/secret|private@|Nick|shared|second/)
  profile.reset()
  await open()
  expect(profile.snapshot()).toMatchObject({ completed: 1, candidates: 0, reasons: { alreadyActive: 1 } })
})

it.each([
  ['emptyMemory', [], [a, b]],
  ['emptyCache', [a, b], []],
  ['differentLength', [a], [a, b]],
  ['differentRows', [a, b], [b, a]],
  ['differentRows', [a, b], [a, { ...b, occupantId: 'other' }]],
  ['differentRows', [a, b], [a, { ...b, body: 'edited' }]],
  ['differentRows', [a, b], [a, { ...b, isRetracted: true }]],
] as const)('rejects %s', async (reason, memory, cached) => {
  roomStore.setState({ messages: new Map([[jid, [...memory]]]) })
  load.mockResolvedValueOnce([...cached])
  await open()
  expect(profile.snapshot()).toMatchObject({ completed: 1, candidates: 0, reasons: { [reason]: 1 } })
})

it('counts the pointer read separately even when the tail matches', async () => {
  const pointer = makeReadPointer({ ...a, id: 'outside', stanzaId: 'outside' }, 'room')
  roomStore.setState({ roomMeta: new Map([[jid, { typingUsers: new Set<string>(), unreadCount: 0, mentionsCount: 0, readPointer: pointer }]]) })
  await open()
  expect(around).toHaveBeenCalledTimes(1)
  expect(profile.snapshot()).toMatchObject({ completed: 1, matching: 1, around: 1, candidates: 0 })
})

it('does not count a cancelled read, a reset in flight, or calls after stop', async () => {
  const first = open()
  await roomStore.getState().activateRoom(null)
  await first
  expect(profile.snapshot()).toMatchObject({ completed: 0 })
  const next = open()
  profile.reset()
  await next
  profile.stop()
  await open()
  expect(profile.snapshot()).toMatchObject({ completed: 0 })
})

it.each(['parked', 'gap', 'remoteMarker', 'jump'] as const)('excludes a matching page with %s', async reason => {
  if (reason === 'jump') roomStore.setState({ targetMessageId: 'target' })
  if (reason === 'parked') roomStore.setState({ windowAtLiveEdge: new Map([[jid, false]]) })
  if (reason === 'gap') roomStore.setState({ roomGaps: new Map([[jid, [{ start: 1, end: 2 }]]]) })
  if (reason === 'remoteMarker') roomStore.setState({
    roomMeta: new Map([[jid, {
      typingUsers: new Set<string>(), unreadCount: 0, mentionsCount: 0, pendingRemoteDisplayedStanzaId: 'remote',
    }]]),
  })
  await open()
  expect(profile.snapshot()).toMatchObject({ matching: 1, candidates: 0, reasons: { [reason]: 1 } })
})

it('compares only the latest page and rejects an arrival while the cache is loading', async () => {
  const page = Array.from({ length: 100 }, (_, i) => ({ ...a, id: String(i), stanzaId: String(i) }))
  const rows = [b, ...page]
  roomStore.setState({ messages: new Map([[jid, rows]]) })
  load.mockResolvedValueOnce(page)
  await open()
  expect(profile.snapshot()).toMatchObject({ completed: 1, candidates: 1 })
  await roomStore.getState().activateRoom(null)
  roomStore.setState({ messages: new Map([[jid, rows]]) })
  load.mockResolvedValueOnce(page)
  const pending = open()
  roomStore.setState({ messages: new Map([[jid, [...rows, b]]]) })
  await pending
  expect(profile.snapshot()).toMatchObject({
    completed: 2, matching: 2, candidates: 1, candidatePercent: 50, reasons: { windowChanged: 1 },
  })
})

it('separates the candidate wait distribution from the average over all opens', async () => {
  for (const ms of [4, 12, 100]) {
    roomStore.setState({ messages: new Map([[jid, ms === 100 ? [] : [a, b]]]) })
    load.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(ms)
      return [a, b]
    })
    await open()
    await roomStore.getState().activateRoom(null)
  }
  expect(profile.snapshot()).toMatchObject({
    completed: 3, candidates: 2, resident: 2, latestWaitMs: 116,
    potentialMs: { perOpen: 16 / 3, total: 16, samples: 2, p50: 4, p95: 12 },
  })
})
