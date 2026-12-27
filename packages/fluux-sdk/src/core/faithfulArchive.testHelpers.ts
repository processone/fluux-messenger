/**
 * An RSM-faithful MAM archive for catch-up integration tests. It honours `after`, `before`,
 * `max`, `first`, `last` and `complete` the way a server pages an archive, unlike a responder that
 * ignores `max` or answers a newest-page request with the oldest rows. Real stores, real
 * IndexedDB (fake-indexeddb) and the real MAM module sit behind it; only the transport is simulated.
 */
import { xml, type Client, type Element } from '@xmpp/client'
import { vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { MAM } from './modules/MAM'
import type { ModuleDependencies } from './modules/BaseModule'
import { createPresenceReader } from './presenceReader'
import { createDefaultStoreBindings } from './defaultStoreBindings'
import { createStoreBindings } from '../bindings/storeBindings'
import { createMockClient } from './sideEffects.testHelpers'
import { roomStore, _resetRoomReadStateForTesting } from '../stores/roomStore'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { rosterStore } from '../stores/rosterStore'
import { consoleStore } from '../stores/consoleStore'
import { eventsStore } from '../stores/eventsStore'
import { adminStore } from '../stores/adminStore'
import { blockingStore } from '../stores/blockingStore'
import { ignoreStore } from '../stores/ignoreStore'
import * as cache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import type { Message, RoomMessage } from './types'
import type { GapInterval } from '../stores/shared/mamGap'

export type ArchiveKind = 'room' | 'chat'
/** `corrects` makes an entry an edit (XEP-0308) of that message id, carrying its own body. `retracts` turns an entry into a retraction of that message id (XEP-0424), with no body of its own. */
export type ArchiveRow = (RoomMessage | Message) & { stanzaId: string; retracts?: string; corrects?: string }

export const ROOM_JID = 'lab@conference.example.test'
export const CHAT_JID = 'alice@example.test'
export const OWN_JID = 'me@example.test'
const NS_MAM = 'urn:xmpp:mam:2'
const NS_RSM = 'http://jabber.org/protocol/rsm'
const BASE = new Date('2026-12-20T08:00:00Z').getTime()

/** One request as the archive saw it, with what it answered. */
export interface ArchiveRequest {
  mode: 'after' | 'before' | 'newest' | 'first'
  cursor?: string
  max: number
  first?: string
  last?: string
  rows: number
  complete: boolean
}

export function archiveRow(kind: ArchiveKind, i: number): ArchiveRow {
  const common = { id: `m${i}`, stanzaId: `s-${i}`, originId: undefined, timestamp: new Date(BASE + i * 60_000), body: `message ${i}`, isOutgoing: false }
  return kind === 'room'
    ? { ...common, type: 'groupchat', occupantId: undefined, from: `${ROOM_JID}/alice`, roomJid: ROOM_JID, nick: 'alice' } as ArchiveRow
    : { ...common, type: 'chat', from: CHAT_JID, conversationId: CHAT_JID } as ArchiveRow
}

/** Fake timers advance in steps while fake-indexeddb needs real task turns. */
export async function settle(ms = 1000): Promise<void> {
  for (let i = 0; i < Math.ceil(ms / 100); i++) {
    await vi.advanceTimersByTimeAsync(100)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

/** Index of an archive id (`s-<n>`), or Infinity for an open edge. */
export const archiveIndex = (id: string | undefined): number => id === undefined ? Infinity : Number(id.slice(2))

export interface ArchiveHarness {
  kind: ArchiveKind
  jid: string
  mam: MAM
  archive: ArchiveRow[]
  requests: ArchiveRequest[]
  /** Called inside each request before the archive answers, so state reflects every earlier merge. */
  /** Called for every SDK event, after the stores have seen it. */
  onEmit?: (event: string, payload: unknown) => void
  onRequest?: (request: Omit<ArchiveRequest, 'rows' | 'complete' | 'first' | 'last'>, index: number) => Promise<void> | void
  /** Seed `held` cached rows (s-0..s-held-1) with a coverage record, then add `missed` archive rows. */
  seed(held: number, missed: number, options?: { gaps?: GapInterval[]; skipHeldIds?: number[]; noCoverage?: boolean; retractions?: Record<number, string>; corrections?: Record<number, { of: string; body: string; timestampOf: number }> }): Promise<void>
  /** Run catch-up for the entity, open (resident and active) or background. */
  catchUp(open: boolean): Promise<void>
  gaps(): readonly GapInterval[]
  coverage(): unknown
  caughtUp(): boolean
  resident(): Array<{ id: string; stanzaId?: string }>
  cachedStanzaIds(): Promise<Set<string>>
  /**
   * Stretches of archive ids absent from the durable cache with a cached row above them: the
   * holes a reader would scroll across. Rows above the newest cached row are not a hole, only
   * a cache that is not caught up yet.
   */
  missingStretches(): Promise<Array<[number, number]>>
  dispose(): Promise<void>
}

/** A missing stretch is marked when a recorded gap spans it, or an open gap sits below it. */
export function stretchIsMarked(stretch: [number, number], gaps: readonly GapInterval[]): boolean {
  return gaps.some(g => archiveIndex(g.startId) < stretch[0] && archiveIndex(g.endId) > stretch[1])
}

export async function createArchiveHarness(kind: ArchiveKind): Promise<ArchiveHarness> {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-12-27T08:00:00Z'))
  globalThis.indexedDB = new IDBFactory()
  cache._resetDBForTesting()
  _resetStorageScopeForTesting()
  connectionStore.getState().reset()
  chatStore.getState().reset()
  roomStore.getState().reset()
  _resetRoomReadStateForTesting()
  rosterStore.getState().reset()
  setStorageScopeJid(OWN_JID)
  connectionStore.setState({ jid: `${OWN_JID}/lab`, status: 'online' })
  const jid = kind === 'room' ? ROOM_JID : CHAT_JID
  const host = createMockClient()
  const unbind = createStoreBindings(host, () => ({
    connection: connectionStore.getState(), chat: chatStore.getState(), room: roomStore.getState(),
    roster: rosterStore.getState(), console: consoleStore.getState(), events: eventsStore.getState(),
    admin: adminStore.getState(), blocking: blockingStore.getState(), ignore: ignoreStore.getState(),
  }))
  if (kind === 'room') {
    roomStore.getState().addRoom({
      jid, name: 'lab', nickname: 'me', joined: true, isBookmarked: true,
      supportsMAM: true, unreadCount: 0, mentionsCount: 0, occupants: new Map(), typingUsers: new Set(),
    })
  } else {
    chatStore.getState().addConversation({ id: jid, type: 'chat', name: 'alice', unreadCount: 0 })
  }

  const collectors = new Map<string, (stanza: Element) => void>()
  const harness = { archive: [] as ArchiveRow[], requests: [] as ArchiveRequest[] } as ArchiveHarness
  const sendIQ: ModuleDependencies['sendIQ'] = async (iq) => {
    const query = iq.getChild('query', NS_MAM)!
    const set = query.getChild('set', NS_RSM)!
    const max = Number(set.getChildText('max') ?? '50')
    const after = set.getChildText('after') || undefined
    const hasBefore = !!set.getChild('before')
    const before = hasBefore ? (set.getChildText('before') ?? '') : undefined
    const archive = harness.archive
    const mode = after !== undefined ? 'after' : before === '' ? 'newest' : before !== undefined ? 'before' : 'first'
    const cursor = after ?? (before || undefined)
    await harness.onRequest?.({ mode, cursor, max }, harness.requests.length)
    let page: ArchiveRow[]
    let complete: boolean
    if (after !== undefined) {
      const from = archive.findIndex(r => r.stanzaId === after) + 1
      page = archive.slice(from, from + max)
      complete = from + max >= archive.length
    } else if (before !== undefined) {
      const end = before === '' ? archive.length : archive.findIndex(r => r.stanzaId === before)
      const startIdx = Math.max(0, end - max)
      page = archive.slice(startIdx, end)
      complete = startIdx === 0
    } else {
      page = archive.slice(0, max)
      complete = max >= archive.length
    }
    harness.requests.push({ mode, cursor, max, rows: page.length, complete, first: page[0]?.stanzaId, last: page.at(-1)?.stanzaId })
    for (const row of page) {
      collectors.get(query.attrs.queryid)?.(xml('message', { from: kind === 'room' ? jid : OWN_JID },
        xml('result', { xmlns: NS_MAM, queryid: query.attrs.queryid, id: row.stanzaId },
          xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
            xml('delay', { xmlns: 'urn:xmpp:delay', stamp: row.timestamp.toISOString() }),
            xml('message', { from: row.from, to: OWN_JID, type: row.type, id: row.id },
              ...(row.retracts ? [xml('retract', { xmlns: 'urn:xmpp:message-retract:1', id: row.retracts })]
                : [xml('body', {}, row.body), ...(row.corrects ? [xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: row.corrects })] : [])]))))))
    }
    return xml('iq', { type: 'result' }, xml('fin', { xmlns: NS_MAM, complete: String(complete) },
      xml('set', { xmlns: NS_RSM },
        ...(page.length ? [xml('first', {}, page[0].stanzaId), xml('last', {}, page.at(-1)!.stanzaId)] : []),
        xml('count', {}, String(archive.length)))))
  }
  const transport = {} as Client
  const deps: ModuleDependencies = {
    stores: createDefaultStoreBindings(), presence: createPresenceReader(),
    getXmpp: () => transport, getCurrentJid: () => connectionStore.getState().jid,
    emit: host._emit,
    emitSDK: ((event: string, payload: unknown) => { (host._emitSDK as (e: string, p: unknown) => void)(event, payload); harness.onEmit?.(event, payload) }) as ModuleDependencies['emitSDK'], sendStanza: vi.fn().mockResolvedValue(undefined),
    registerMAMCollector: (id, handler) => { collectors.set(id, handler); return () => { collectors.delete(id) } },
    sendIQ,
  }
  const mam = new MAM(deps)

  const gapsOf = () => (kind === 'room' ? roomStore.getState().roomGaps.get(jid) : chatStore.getState().conversationGaps.get(jid)) ?? []
  const cachedStanzaIds = async () => new Set((await cache.getMessages(kind, jid)).map(m => m.stanzaId).filter((id): id is string => !!id))
  Object.assign(harness, {
    kind, jid, mam,
    async seed(held: number, missed: number, options: { gaps?: GapInterval[]; skipHeldIds?: number[]; noCoverage?: boolean; retractions?: Record<number, string>; corrections?: Record<number, { of: string; body: string; timestampOf: number }> } = {}) {
      harness.archive = Array.from({ length: held + missed }, (_, i) => ({ ...archiveRow(kind, i), ...(options.retractions?.[i] ? { retracts: options.retractions[i] } : {}),
        ...(options.corrections?.[i] ? { corrects: options.corrections[i].of, body: options.corrections[i].body, timestamp: new Date(BASE + options.corrections[i].timestampOf * 60_000) } : {}) }))
      const skip = new Set(options.skipHeldIds ?? [])
      const heldRows = harness.archive.slice(0, held).filter((_, i) => !skip.has(i))
      if (kind === 'room') await cache.saveMessages('room', heldRows as RoomMessage[])
      else await cache.saveMessages('chat', heldRows as Message[])
      const record = options.noCoverage ? undefined : { bottomId: 's-0', countBottomId: 's-0' }
      if (kind === 'room') {
        roomStore.setState(state => ({
          roomCoverage: new Map(record ? [[jid, record]] : []),
          roomGaps: options.gaps ? new Map([[jid, options.gaps]]) : state.roomGaps,
        }))
      } else {
        chatStore.setState(state => ({
          conversationCoverage: new Map(record ? [[jid, record]] : []),
          conversationGaps: options.gaps ? new Map([[jid, options.gaps]]) : state.conversationGaps,
        }))
      }
    },
    async catchUp(open: boolean) {
      let seed: Array<{ timestamp?: Date; stanzaId?: string }>
      if (kind === 'room') {
        seed = await roomStore.getState().loadMessagesFromCache(jid, { limit: 100, peek: !open })
        if (open) {
          roomStore.getState().setActiveRoom(jid)
          await settle(200)
          seed = roomStore.getState().messages.get(jid) ?? seed
        }
      } else {
        seed = await chatStore.getState().loadMessagesFromCache(jid, { limit: 100, peek: !open }) as typeof seed
        if (open) {
          chatStore.getState().setActiveConversation(jid)
          await settle(200)
          seed = chatStore.getState().messages.get(jid) ?? seed
        }
      }
      const run = kind === 'room'
        ? mam.catchUpRoomHistory(jid, seed, { sessionStartTime: Date.now() })
        : mam.catchUpConversationHistory(jid, seed, { sessionStartTime: Date.now() })
      const done = run.then(() => true, (error: unknown) => { throw error })
      let finished = false
      void done.then(() => { finished = true }, () => { finished = true })
      for (let i = 0; i < 2000 && !finished; i++) await settle(100)
      await done
      // A page's rows take many IndexedDB ticks to store, and its gap and coverage changes apply only
      // once they are stored: read the end state after the last write is acknowledged.
      const pending = () => kind === 'room' ? roomStore.getState().pendingArchiveWrite?.(jid) : chatStore.getState().pendingArchiveWrite?.(jid)
      for (let i = 0; i < 1000 && pending(); i++) {
        await vi.advanceTimersByTimeAsync(100)
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      await settle(1000)
    },
    gaps: gapsOf,
    coverage: () => kind === 'room' ? roomStore.getState().getRoomCoverage(jid) : chatStore.getState().getConversationCoverage(jid),
    caughtUp: () => (kind === 'room' ? roomStore.getState().getRoomMAMQueryState(jid) : chatStore.getState().getMAMQueryState(jid)).isCaughtUpToLive,
    resident: () => (kind === 'room' ? roomStore.getState().messages.get(jid) : chatStore.getState().messages.get(jid)) ?? [],
    cachedStanzaIds,
    async missingStretches() {
      const held = await cachedStanzaIds()
      const stretches: Array<[number, number]> = []
      const newestHeld = Math.max(-1, ...[...held].map(archiveIndex))
      for (const row of harness.archive) {
        if (held.has(row.stanzaId) || archiveIndex(row.stanzaId) > newestHeld) continue
        const n = archiveIndex(row.stanzaId)
        const last = stretches.at(-1)
        if (last && last[1] === n - 1) last[1] = n
        else stretches.push([n, n])
      }
      return stretches
    },
    async dispose() {
      unbind()
      roomStore.getState().reset()
      chatStore.getState().reset()
      await settle(200)
      cache._resetDBForTesting()
      vi.restoreAllMocks()
      vi.useRealTimers()
    },
  })
  return harness
}
