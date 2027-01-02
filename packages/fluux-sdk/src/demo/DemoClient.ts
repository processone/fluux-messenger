/**
 * Demo XMPP client that populates the UI with realistic fake data.
 *
 * Extends {@link XMPPClient} and seeds Zustand stores via SDK events,
 * without connecting to any XMPP server. Useful for screenshots,
 * screen recordings, and marketing demos.
 *
 * @example
 * ```tsx fragment
 * import { DemoClient, XMPPProvider } from '@fluux/sdk'
 * import { buildDemoData, buildDemoAnimation } from './demoData'
 *
 * const client = new DemoClient()
 * client.populateDemo(buildDemoData())
 * client.startAnimation(buildDemoAnimation())
 *
 * <XMPPProvider client={client}>
 *   <App />
 * </XMPPProvider>
 * ```
 *
 * @packageDocumentation
 * @module Demo
 */

import { xml, type Element, type Client } from '@xmpp/client'
import { XMPPClient } from '../core/XMPPClient'
import type { XMPPClientConfig } from '../core/clientConfig'
import { RoomReadMarkers } from '../core/modules/RoomReadMarkers'
import { createDefaultStoreBindings } from '../core/defaultStoreBindings'
import { createPresenceReader } from '../core/presenceReader'
import { parseMessageContent, parseRetractionSignal } from '../core/modules/messagingUtils'
import { NS_OCCUPANT_ID } from '../core/namespaces'
import { connectionStore } from '../stores/connectionStore'
import { chatStore } from '../stores/chatStore'
import { roomStore } from '../stores/roomStore'
import { rosterStore } from '../stores/rosterStore'
import { eventsStore } from '../stores/eventsStore'
import type { Contact } from '../core/types/roster'
import type { CoverageRecord } from '../core/types/pagination'
import type { Room, RoomMessage, RoomOccupant } from '../core/types/room'
import type { DemoData, DemoAnimationStep } from './types'
import { buildStressEvents, type StressScenario } from './stress'
import { parsePollElement, parsePollClosedElement } from '../core/poll'
import { generateUUID } from '../utils/uuid'
import type { PollData, PollClosedData } from '../core/types/message-base'

type AnimationState = 'idle' | 'playing' | 'paused' | 'stopped'

// XMPP namespace constants used for IQ routing
const NS_DISCO_INFO = 'http://jabber.org/protocol/disco#info'
const NS_DISCO_ITEMS = 'http://jabber.org/protocol/disco#items'
const NS_RSM = 'http://jabber.org/protocol/rsm'
const NS_MUC = 'http://jabber.org/protocol/muc'
const NS_MUC_USER = 'http://jabber.org/protocol/muc#user'
const NS_MUC_OWNER = 'http://jabber.org/protocol/muc#owner'
const NS_MUC_ADMIN = 'http://jabber.org/protocol/muc#admin'
const NS_VCARD_TEMP = 'vcard-temp'
const NS_PUBSUB = 'http://jabber.org/protocol/pubsub'
const NS_BLOCKING = 'urn:xmpp:blocking'
const NS_MAM = 'urn:xmpp:mam:2'
const NS_COMMANDS = 'http://jabber.org/protocol/commands'
const NS_DATA_FORMS = 'jabber:x:data'
const NS_VERSION = 'jabber:iq:version'
const NS_LAST = 'jabber:iq:last'
const NS_MDS = 'urn:xmpp:mds:displayed:0'
const NS_STANZA_ID = 'urn:xmpp:sid:0'

/**
 * Default an XEP-0359 stanza-id onto a seeded demo message. MDS (XEP-0490)
 * marker resolution matches on `stanzaId`, so id-less demo messages could
 * never be referenced by a simulated read position. Deterministic (`sid-<id>`)
 * so demo scripts can point a marker at any seeded message.
 */
function withDefaultStanzaId<T extends { id: string; stanzaId?: string }>(message: T): T {
  return message.stanzaId ? message : { ...message, stanzaId: `sid-${message.id}` }
}

/**
 * Index of the first message a seed leaves unread, so `desiredUnread` INCOMING
 * messages sit after it — `messages.length` when everything is read.
 *
 * Own messages are skipped rather than counted: `Conversation.unreadCount` and
 * `Room.unreadCount` mean incoming messages, and a trailing own message after the
 * boundary costs nothing (it never counts towards a badge).
 *
 * Asking for more unread than the history holds reads nothing: a demo cannot
 * invent an incoming message to sit behind the boundary.
 */
function firstUnreadIndex(messages: readonly { isOutgoing?: boolean }[], desiredUnread: number): number {
  if (desiredUnread <= 0) return messages.length
  let remaining = desiredUnread
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].isOutgoing) continue
    remaining -= 1
    if (remaining === 0) return i
  }
  return 0
}

/**
 * Seed one entity's history and the read position that goes with it, returning
 * the entity's coverage record.
 *
 * A seed replays a whole archive through the ARRIVAL path, and an arrival counts
 * towards the badge — in a 1:1 even when it is delayed, which is how offline
 * delivery is represented (`notificationState.onMessageReceived`). So the read
 * position has to be stated here: emit everything before the unread tail, mark it
 * read, then let the tail arrive. A pointerless entity's later recounts may raise
 * its count but never lower it (`pointerless-defer`), so a count left too high at
 * seed time could never be corrected afterwards.
 *
 * The coverage record is what lets those later recounts run at all — without one
 * they stand down on `coverage-missing` — and the seeded archive is contiguous with
 * the live edge by construction, because the seed IS the whole archive.
 */
function seedHistory<T extends { stanzaId?: string; isOutgoing?: boolean }>(
  messages: readonly T[],
  desiredUnread: number,
  emit: (message: T) => void,
  markReadToNewest: () => void
): CoverageRecord | undefined {
  const firstUnread = firstUnreadIndex(messages, desiredUnread)
  for (const message of messages.slice(0, firstUnread)) emit(message)
  if (firstUnread > 0) markReadToNewest()
  for (const message of messages.slice(firstUnread)) emit(message)

  const bottomId = messages[0]?.stanzaId
  const topId = messages[messages.length - 1]?.stanzaId
  return bottomId ? { bottomId, ...(topId ? { topId } : {}) } : undefined
}

/** Minimal Element-like object returned by mock IQ responses. */
interface MockElement {
  name: string
  attrs: Record<string, string>
  /** Text content as a property (legacy mock shape). */
  _text?: string
  children: MockElement[]
  getChild: (name: string, xmlns?: string) => MockElement | undefined
  getChildren: (name: string) => MockElement[]
  /** Matches ltx/@xmpp Element.is(), used by the module stanza handlers. */
  is: (name: string) => boolean
  getChildText: (name: string) => string | null
  getText: () => string
  /** Text content as a method — matches ltx/@xmpp Element.text() used by parseDataForm/version parsing. */
  text: () => string
  toString: () => string
}

/** Room entry in the internal registry for IQ routing. */
interface KnownRoom {
  name: string
  occupantCount?: number
}

/**
 * A demo XMPPClient that populates stores with app-provided data.
 *
 * Call {@link populateDemo} after construction to seed all stores.
 * Optionally call {@link startAnimation} to schedule live events
 * (typing indicators, incoming messages) on timers.
 *
 * Supports pause/resume for interactive tutorial walkthroughs.
 */
export class DemoClient extends XMPPClient {
  private animationTimers: ReturnType<typeof setTimeout>[] = []
  private allSteps: DemoAnimationStep[] = []
  private firedStepCount = 0
  private animationStartTime = 0
  private elapsedAtPause = 0
  private _animationState: AnimationState = 'idle'

  // Registries for simulating IQ responses (populated by populateDemo)
  private conferenceService = ''
  private selfJid = ''
  private knownRooms = new Map<string, KnownRoom>()
  private seededRoomOccupants = new Map<string, RoomOccupant[]>()
  private seededContacts = new Map<string, Contact>()
  private seededRooms = new Map<string, Room>()
  // Rooms the simulated MUC service protects with a password (XEP-0045 §7.2.6).
  private roomPasswords = new Map<string, string>()
  // Simulated XEP-0490 MDS PEP node: conversation bare JID → last-displayed
  // marker. Backs the pubsub publish/items/retract IQs so MDS sync and the
  // fresh-session seed (fetchAllDisplayed) work in demo mode.
  private mdsNodeItems = new Map<string, { stanzaId: string; by: string }>()

  private markerDemoRooms = new Set<string>()

  constructor(config: XMPPClientConfig = {}) {
    super(config)
    // Demo-only transport boundary. The actual marker validator and row-local
    // subscriptions run unchanged, but no XMPP traffic leaves this client.
    const connection = {} as Client
    this.roomReadMarkers.cancelPending()
    this.roomReadMarkers = new RoomReadMarkers({
      stores: createDefaultStoreBindings(), presence: createPresenceReader(),
      getCurrentJid: () => this.currentJid, getXmpp: () => connection,
      sendStanza: async (_stanza, beforeWrite) => { beforeWrite?.() }, emit: () => {}, emitSDK: () => {},
      sendIQ: async request => {
        const roomJid = request.attrs.to
        const room = roomStore.getState().getRoom(roomJid)
        const features = this.markerDemoRooms.has(roomJid)
          ? ['muc_hidden', 'muc_membersonly', 'muc_nonanonymous', 'urn:xmpp:occupant-id:0', NS_STANZA_ID] : []
        return xml('iq', { type: 'result', from: roomJid }, xml('query', { xmlns: NS_DISCO_INFO },
          ...features.map(feature => xml('feature', { var: feature })),
          xml('x', { xmlns: NS_DATA_FORMS, type: 'result' },
            xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, 'http://jabber.org/protocol/muc#roominfo')),
            xml('field', { var: 'muc#roominfo_occupants' }, xml('value', {}, String(room?.occupants.size ?? 0))))))
      },
    })
  }

  /**
   * Demo-only peer-marker input for the render harness. Use a small seeded room
   * whose occupants already have stable IDs (for example the showcase scene).
   * This proves rendering, never a real server's discovery or identity claims.
   */
  async simulateRoomDisplayed(roomJid: string, occupantId: string, stanzaId: string): Promise<void> {
    const room = roomStore.getState().getRoom(roomJid)
    const occupant = [...room?.occupants.values() ?? []].find(person => person.occupantId === occupantId)
    if (!room?.joined || !occupant || ![...room.occupants.values()].every(person => !!person.occupantId)) {
      throw new Error('The marker demo needs a joined room with stable occupant IDs')
    }
    this.markerDemoRooms.add(roomJid)
    const rows = roomStore.getState().messages.get(roomJid) ?? []
    this.roomReadMarkers.recordArchiveOrder(roomJid, rows.flatMap(row => row.stanzaId ? [row.stanzaId] : []))
    await this.roomReadMarkers.receive(roomJid, xml('message', { type: 'groupchat', from: `${roomJid}/${occupant.nick}` },
      xml('displayed', { xmlns: 'urn:xmpp:chat-markers:0', id: stanzaId }),
      xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: occupantId })), rows)
  }

  /** Current animation state. */
  get animationState(): AnimationState {
    return this._animationState
  }

  /**
   * Register additional rooms that appear in Browse Rooms results
   * but are not pre-joined. Call after {@link populateDemo}.
   */
  setDiscoverableRooms(rooms: Array<{ jid: string; name: string; occupantCount?: number }>): void {
    for (const room of rooms) {
      if (!this.knownRooms.has(room.jid)) {
        this.knownRooms.set(room.jid, { name: room.name, occupantCount: room.occupantCount })
      }
    }
  }

  /**
   * DEV/DEMO ONLY. Simulate another of our own devices publishing an MDS
   * (XEP-0490) read position for a conversation or room: upserts the marker
   * on the simulated PEP node (so a later `fetchAllDisplayed` seed sees it)
   * and emits the live `read:displayed-synced` notify, exactly like PubSub
   * does for a real +notify event.
   *
   * With seeded/stress messages carrying `sid-<messageId>` stanza-ids, this
   * reproduces cross-device read-sync flows from the console, e.g.:
   * `__demoClient.simulateRemoteDisplayed(roomJid, 'sid-stress-0-850')`
   */
  simulateRemoteDisplayed(conversationJid: string, stanzaId: string): void {
    // XEP-0359 `by`: the archive that assigned the id — the room for MUC,
    // our own bare JID for 1:1 (mirrors mdsSideEffects.stanzaIdBy).
    const by = this.knownRooms.has(conversationJid) ? conversationJid : this.selfJid
    this.mdsNodeItems.set(conversationJid, { stanzaId, by })
    this.emitSDK('read:displayed-synced', { conversationId: conversationJid, stanzaId })
  }

  /**
   * DEV/DEMO ONLY. Replays a synthetic load (e.g. joining many large rooms) by
   * scheduling SDK events over timers, to reproduce render-performance issues
   * deterministically.
   *
   * Returns a handle whose stop() cancels pending events, and whose `done`
   * promise resolves once the last scheduled event has been emitted. Callers
   * that need to act on a fully seeded store — notably the e2e harnesses —
   * should await `done` rather than guess a settle delay: the scenario's
   * duration is driven by msgStepMs/roomStepMs and is not a constant.
   *
   * stop() settles `done` too, so a cancelled scenario never leaves a waiter
   * pending.
   */
  runStressScenario(scenario: StressScenario): { stop: () => void; done: Promise<void> } {
    const selfNick = this.selfJid.split('@')[0] || 'you'
    const events = buildStressEvents(scenario, {
      selfJid: this.selfJid,
      selfNick,
      conferenceService: this.conferenceService,
    })
    // Equal-delay events form one delivery task so an instant backlog does not render per message.
    const batches = new Map<number, typeof events>()
    for (const event of events) {
      const batch = batches.get(event.delayMs)
      if (batch) batch.push(event)
      else batches.set(event.delayMs, [event])
    }
    let stopped = false
    let timers: ReturnType<typeof setTimeout>[] = [
      ...Array.from(batches, ([delayMs, batch]) =>
        setTimeout(() => {
          for (const ev of batch) {
            if (stopped) break
            // Same cast style as dispatchStep(): payloads are generated to match the event.
            this.emitSDK(ev.type as Parameters<typeof this.emitSDK>[0], ev.payload as never)
          }
        }, delayMs),
      ),
    ]

    // Registered after every batch timer, so at the same delay it fires last —
    // which is what makes this a completion signal rather than a race.
    const lastDelayMs = events.reduce((max, ev) => Math.max(max, ev.delayMs), 0)
    let settle!: () => void
    const done = new Promise<void>(resolve => {
      settle = resolve
    })
    timers.push(setTimeout(() => settle(), lastDelayMs))

    return {
      stop: () => {
        stopped = true
        for (const t of timers) clearTimeout(t)
        timers = []
        settle()
      },
      done,
    }
  }

  // -------------------------------------------------------------------------
  // Stanza/IQ overrides — simulate XMPP server responses in demo mode
  // -------------------------------------------------------------------------

  // Modules call the shared send boundary via the deps closure, which delegates
  // transport behavior to these hooks. This allows chat.sendMessage() etc. to work:
  // stanzas stay local while the SDK events still fire.
  //
  // For groupchat messages we simulate the server echo: a real MUC server
  // reflects the message back to the sender, which is what triggers the
  // store update. Without this echo the sent message would vanish.
  //
  // For MUC join presence we simulate the server's self-presence response
  // so that joinRoom() completes successfully.
  protected override async beginStanzaSend(stanza: any): Promise<void> {
    await Promise.resolve()
    const voiceForm = stanza?.getChild?.('x', NS_DATA_FORMS)
    if (stanza?.name === 'message' && voiceForm?.attrs.type === 'submit') {
      const fields = new Map<string, string>(voiceForm.getChildren('field').map((field: Element) => [field.attrs.var, field.getChildText('value') ?? '']))
      if (fields.get('FORM_TYPE') === 'http://jabber.org/protocol/muc#request') {
        const roomJid = stanza.attrs.to as string
        const room = roomStore.getState().getRoom(roomJid)
        const occupant = room?.occupants.get(fields.get('muc#roomnick') ?? '')
        if (room && occupant && fields.get('muc#request_allow') === 'true') {
          const voiced: RoomOccupant = { ...occupant, role: 'participant' }
          this.emitSDK('room:occupant-joined', { roomJid, occupant: voiced })
          if (occupant.nick === room.nickname) this.emitSDK('room:self-occupant', { roomJid, occupant: voiced })
        }
        return
      }
    }
    // Groupchat message echo
    if (stanza?.name === 'message' && stanza?.attrs?.type === 'groupchat') {
      this.handleGroupchatEcho(stanza)
      return
    }

    // MUC join presence: <presence to="room/nick"><x xmlns="...muc"/></presence>
    if (stanza?.name === 'presence' && !stanza?.attrs?.type) {
      const hasMucChild = stanza.children?.some?.(
        (c: any) => c.name === 'x' && c.attrs?.xmlns === NS_MUC
      )
      if (hasMucChild) {
        this.handleDemoJoinPresence(stanza)
        return
      }
    }

    // All other stanzas silently dropped (leave presence, etc.)
  }

  protected override async beginIQSend(stanza: any): Promise<any> {
    await Promise.resolve()
    const to = stanza?.attrs?.to as string | undefined

    // Inspect children to route IQ responses by namespace
    const queryChild = stanza?.children?.find?.(
      (c: any) => c.name === 'query'
    )
    const xmlns = queryChild?.attrs?.xmlns as string | undefined

    // --- Service Discovery ---

    // disco#info to a known room → return room features for queryRoomFeatures()
    if (xmlns === NS_DISCO_INFO && to && this.knownRooms.has(to)) {
      return this.buildDiscoInfoResponse(to)
    }

    // disco#info to our own bare JID → account entity capabilities.
    // The demo simulates a full-featured server, so advertise PEP
    // (XEP-0163) — the encryption settings probe (checkPepSupport)
    // targets this JID and would otherwise warn about a missing PEP.
    if (xmlns === NS_DISCO_INFO && to && to === this.selfJid) {
      return this.buildAccountDiscoInfoResponse()
    }

    // disco#items to the conference service → return room list for fetchRoomList()
    if (xmlns === NS_DISCO_ITEMS && to === this.conferenceService) {
      return this.buildDiscoItemsResponse()
    }

    // --- Server version (XEP-0092) ---
    // fetchServerVersion() queries jabber:iq:version on the domain.
    if (xmlns === NS_VERSION) {
      return this.buildVersionResponse()
    }

    // --- Last activity (XEP-0012) ---
    // The admin user list lazily queries jabber:iq:last per offline row.
    if (xmlns === NS_LAST) {
      return this.buildLastActivityResponse(to)
    }

    // --- vCard-temp (XEP-0054) ---

    const vcardChild = stanza?.children?.find?.(
      (c: any) => c.name === 'vCard' && c.attrs?.xmlns === NS_VCARD_TEMP
    )
    if (vcardChild) {
      return this.buildVCardResponse(to)
    }

    // --- PubSub items (avatars, nicknames) ---

    const pubsubChild = stanza?.children?.find?.(
      (c: any) => c.name === 'pubsub' && c.attrs?.xmlns === NS_PUBSUB
    )
    if (pubsubChild) {
      // XEP-0490 MDS node traffic is served from the in-memory node registry;
      // other pubsub requests (avatars, nicknames) fall through to the
      // generic empty-items response.
      const mdsResponse = this.handleMdsPubSubIQ(pubsubChild)
      if (mdsResponse) return mdsResponse
      return this.buildPubSubResponse(pubsubChild)
    }

    // --- Blocklist (XEP-0191) ---

    const blocklistChild = stanza?.children?.find?.(
      (c: any) => c.name === 'blocklist' && c.attrs?.xmlns === NS_BLOCKING
    )
    if (blocklistChild) {
      return this.buildBlocklistResponse()
    }

    // --- MAM queries (XEP-0313) ---

    const mamChild = stanza?.children?.find?.(
      (c: any) => c.name === 'query' && c.attrs?.xmlns === NS_MAM
    )
    if (mamChild) {
      return this.buildMAMResponse()
    }

    // --- MUC owner: room config (XEP-0045) ---

    if (xmlns === NS_MUC_OWNER) {
      return this.buildRoomConfigResponse(to)
    }

    // --- MUC admin: affiliation lists (XEP-0045) ---

    if (xmlns === NS_MUC_ADMIN) {
      return this.buildRoomAffiliationResponse(to, queryChild)
    }

    // --- Ad-hoc commands (XEP-0050) ---

    const commandChild = stanza?.children?.find?.(
      (c: any) => c.name === 'command' && c.attrs?.xmlns === NS_COMMANDS
    )
    if (commandChild) {
      return this.buildAdminCommandResponse(commandChild)
    }

    // Fallback: return empty stub so callers using .getChild() etc.
    // get null/empty results instead of crashing on null.
    return this.buildEmptyStub()
  }

  protected override observeTransportIQReply(request: Element, response: Element): void {
    if (!response.attrs.id) response.attrs.id = request.attrs.id
    this.emitTransportStanza(this.mockElementToElement(response as unknown as MockElement))
  }

  override handleKeepaliveTick(_displayActive?: boolean, _sleptMs?: number): void {
    // The demo seeds the store without opening an XMPP connection. The real
    // keepalive would let the idle connection actor replace that online state.
  }

  /**
   * Synchronously populate all stores with demo data.
   *
   * Must be called after construction and before React renders
   * so the UI sees the populated state on first paint.
   *
   * @param data - All demo content (contacts, messages, rooms, etc.)
   */
  populateDemo(data: DemoData): void {
    // Set the current JID so modules (e.g., chat.sendMessage) can read it
    this.currentJid = data.self.jid
    this.selfJid = data.self.jid
    rosterStore.getState().switchAccount(data.self.jid.split('/')[0])

    // Derive conference service from domain
    this.conferenceService = `conference.${data.self.domain}`

    // Connection store is updated directly (not via SDK events)
    // because Connection.ts handles these outside of store bindings.
    connectionStore.getState().setStatus('online')
    connectionStore.getState().setJid(data.self.jid)
    // Fixture metadata for session details; demo mode opens no network connection.
    connectionStore.getState().setConnectionMethod('websocket')
    connectionStore.getState().setAuthMechanism('SCRAM-SHA-256')
    if (data.self.avatar) {
      connectionStore.getState().setOwnAvatar(data.self.avatar)
    }

    // Own resources (other connected devices)
    if (data.ownResources) {
      for (const res of data.ownResources) {
        connectionStore.getState().updateOwnResource(
          res.resource, res.show, res.priority, res.status, new Date(), res.client,
        )
      }
    }

    // Store contacts for IQ response generation (vCard, PubSub)
    for (const contact of data.contacts) {
      this.seededContacts.set(contact.jid, contact)
    }

    // Roster: load contacts then set presence per-resource
    this.emitSDK('contacts:loaded', { contacts: data.contacts })
    for (const presence of data.presences) {
      this.emitSDK('contacts:presence', presence)
    }

    // Conversations: create each, then add messages
    for (const conversation of data.conversations) {
      this.emitSDK('chat:conversation', { conversation })
    }

    const seededUnread = new Map(data.conversations.map((conv) => [conv.id, conv.unreadCount ?? 0]))
    const chatCoverage = new Map<string, CoverageRecord>()
    for (const [conversationId, messages] of data.messages) {
      const coverage = seedHistory(
        messages.map(withDefaultStanzaId),
        seededUnread.get(conversationId) ?? 0,
        (message) => this.emitSDK('chat:message', { message, isLiveArrival: true }),
        () => chatStore.getState().markReadToNewest(conversationId)
      )
      if (coverage) chatCoverage.set(conversationId, coverage)
    }
    if (chatCoverage.size > 0) {
      chatStore.setState((state) => ({
        conversationCoverage: new Map([...state.conversationCoverage, ...chatCoverage]),
      }))
    }

    // Rooms: add, mark joined, populate occupants and messages
    const roomCoverage = new Map<string, CoverageRecord>()
    for (const { room, occupants, messages, requiredPassword } of data.rooms) {
      this.emitSDK('room:added', { room })
      // `joined: false` seeds a bookmarked room the user still has to enter
      // (its cached history shows, its occupant list does not) - the state a
      // password-protected room is in right after a restart.
      const startsJoined = room.joined !== false
      if (requiredPassword) this.roomPasswords.set(room.jid, requiredPassword)

      if (startsJoined) {
        this.emitSDK('room:joined', { roomJid: room.jid, joined: true })

        const selfOccupant = occupants.find(o => o.jid === data.self.jid)
        if (selfOccupant) {
          this.emitSDK('room:self-occupant', { roomJid: room.jid, occupant: selfOccupant })
        }
        this.emitSDK('room:occupants-batch', { roomJid: room.jid, occupants })
      }

      const coverage = seedHistory(
        messages.map(withDefaultStanzaId),
        room.unreadCount ?? 0,
        (message) => this.emitSDK('room:message', { roomJid: room.jid, message, isLiveArrival: true }),
        () => roomStore.getState().markReadToNewest(room.jid)
      )
      if (coverage) roomCoverage.set(room.jid, coverage)

      // Register seeded rooms in the internal registry
      this.knownRooms.set(room.jid, { name: room.name, occupantCount: occupants.length })
      this.seededRoomOccupants.set(room.jid, occupants)
      this.seededRooms.set(room.jid, room)
    }
    if (roomCoverage.size > 0) {
      roomStore.setState((state) => ({
        roomCoverage: new Map([...state.roomCoverage, ...roomCoverage]),
      }))
    }
    // The seeded rooms are all the demo account has.
    roomStore.getState().markBookmarksLoaded()

    // Set MUC service JID so BrowseRoomsModal can discover it
    this.emitSDK('admin:room-service', { mucServiceJid: this.conferenceService })

    // Mark all history as complete so the "load earlier messages" spinner
    // never appears — there is no MAM server to query in demo mode.
    const completedState = {
      isLoading: false,
      error: null,
      hasQueried: true,
      isHistoryComplete: true,
      isCaughtUpToLive: true,
    }
    const chatMAM = new Map<string, typeof completedState>()
    for (const conv of data.conversations) {
      chatMAM.set(conv.id, completedState)
    }
    chatStore.setState({ mamQueryStates: chatMAM })

    const roomMAM = new Map<string, typeof completedState>()
    for (const { room } of data.rooms) {
      roomMAM.set(room.jid, completedState)
    }
    roomStore.setState({ mamQueryStates: roomMAM })

    // Events store: seed pending subscription (add-contact) requests so the Contacts
    // destination shows them (badge + Requests section). Direct store access, same as
    // the activity-log seed above.
    for (const from of data.subscriptionRequests ?? []) {
      eventsStore.getState().addSubscriptionRequest(from)
    }

    // Seed room invitations so the Rooms "Invitations" banner is visible in demo.
    for (const inv of data.mucInvitations ?? []) {
      eventsStore.getState().addMucInvitation(inv.roomJid, inv.from, inv.reason)
      if (inv.requiredPassword) this.roomPasswords.set(inv.roomJid, inv.requiredPassword)
    }

    // Seed stranger messages so the Messages "Message requests" banner is visible in demo.
    for (const sm of data.strangerMessages ?? []) {
      eventsStore.getState().addStrangerMessage(sm.from, sm.body)
    }
  }

  /**
   * Start animated demo sequence — scheduled events that make the
   * UI feel alive. Call after {@link populateDemo}.
   *
   * @param steps - Timed animation events to schedule.
   * @returns A cleanup function that cancels all pending timers.
   */
  startAnimation(steps: DemoAnimationStep[]): () => void {
    this.allSteps = steps
    this.firedStepCount = 0
    this.elapsedAtPause = 0
    this._animationState = 'playing'
    this.animationStartTime = Date.now()
    this.scheduleSteps(steps, 0)
    return () => this.stopAnimation()
  }

  /**
   * Pause the animation timeline. Pending steps are cancelled and
   * can be resumed later with {@link resumeAnimation}.
   */
  pauseAnimation(): void {
    if (this._animationState !== 'playing') return
    this.elapsedAtPause += Date.now() - this.animationStartTime
    this.clearTimers()
    this._animationState = 'paused'
  }

  /**
   * Resume a paused animation. Remaining steps are rescheduled
   * with adjusted delays.
   */
  resumeAnimation(): void {
    if (this._animationState !== 'paused') return
    this._animationState = 'playing'
    this.animationStartTime = Date.now()
    const remaining = this.allSteps.slice(this.firedStepCount)
    this.scheduleSteps(remaining, this.elapsedAtPause)
  }

  /** Cancel all pending animation timers and mark as stopped. */
  stopAnimation(): void {
    this.clearTimers()
    this._animationState = 'stopped'
  }

  override destroy(): void {
    this.stopAnimation()
    super.destroy()
  }

  // -------------------------------------------------------------------------
  // Private helpers — animation
  // -------------------------------------------------------------------------

  private clearTimers(): void {
    for (const timer of this.animationTimers) {
      clearTimeout(timer)
    }
    this.animationTimers = []
  }

  /**
   * Schedule a list of steps, subtracting `elapsedOffset` from each delay
   * so that pause/resume preserves the timeline's relative timing.
   */
  private scheduleSteps(steps: DemoAnimationStep[], elapsedOffset: number): void {
    for (const step of steps) {
      const adjustedDelay = Math.max(0, step.delayMs - elapsedOffset)
      const timer = setTimeout(() => {
        this.firedStepCount++
        this.dispatchStep(step)
      }, adjustedDelay)
      this.animationTimers.push(timer)
    }
  }

  /** Dispatch a single animation step by emitting the appropriate SDK event. */
  private dispatchStep(step: DemoAnimationStep): void {
    switch (step.action) {
      case 'typing':
      case 'stop-typing':
        this.emitSDK('chat:typing', step.data as Parameters<typeof this.emitSDK<'chat:typing'>>[1])
        break
      case 'message':
        this.emitSDK('chat:message', {
          ...(step.data as Omit<Parameters<typeof this.emitSDK<'chat:message'>>[1], 'isLiveArrival'>),
          isLiveArrival: true,
        })
        break
      case 'room-message':
        this.emitSDK('room:message', {
          ...(step.data as Omit<Parameters<typeof this.emitSDK<'room:message'>>[1], 'isLiveArrival'>),
          isLiveArrival: true,
        })
        break
      case 'reaction':
      case 'room-reaction':
        this.emitSDK('room:reactions', step.data as Parameters<typeof this.emitSDK<'room:reactions'>>[1])
        break
      case 'chat-reaction':
        this.emitSDK('chat:reactions', step.data as Parameters<typeof this.emitSDK<'chat:reactions'>>[1])
        break
      case 'presence':
        this.emitSDK('contacts:presence', step.data as Parameters<typeof this.emitSDK<'contacts:presence'>>[1])
        break
      case 'room-typing':
        this.emitSDK('room:typing', step.data as Parameters<typeof this.emitSDK<'room:typing'>>[1])
        break
      case 'message-updated':
        this.emitSDK('chat:message-updated', step.data as Parameters<typeof this.emitSDK<'chat:message-updated'>>[1])
        break
      case 'room-message-updated':
        this.emitSDK('room:message-updated', step.data as Parameters<typeof this.emitSDK<'room:message-updated'>>[1])
        break
      case 'custom':
        this.emitSDK('demo:custom', step.data as Parameters<typeof this.emitSDK<'demo:custom'>>[1])
        break
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers — groupchat echo
  // -------------------------------------------------------------------------

  private handleGroupchatEcho(stanza: any): void {
    const roomJid = stanza.attrs.to as string
    const room = roomStore.getState().getRoom(roomJid)
    if (!room) return

    const nick = room.nickname
    const retraction = parseRetractionSignal(stanza)
    if (retraction) {
      const occupantId = room.selfOccupant?.occupantId
      this.messages.handle(xml('message', { from: `${roomJid}/${nick}`, type: 'groupchat' },
        xml('retract', retraction.el.attrs),
        ...(occupantId ? [xml('occupant-id', { xmlns: NS_OCCUPANT_ID, id: occupantId })] : []),
      ))
      return
    }

    // Reaction stanzas (votes, emoji reactions): Chat.sendReaction() already
    // emits room:reactions directly after sendStanza(), so no echo needed.
    // Returning early prevents a spurious empty message in the room.
    if (stanza.getChild('reactions')) return
    if (!stanza.getChild('body')) return

    const body = stanza.getChildText('body') ?? ''
    // A stanza without an id attribute must not echo an id-less message —
    // `RoomMessage.id` is a string invariant the UI relies on (row keys, dedup).
    const id = (stanza.attrs.id as string | undefined) || generateUUID()

    // The real receive parser, so reply and OOB fallback removal, attachments and
    // reference offsets are transformed together exactly as for a reflected message.
    const { processedBody, replyTo, attachment, references } = parseMessageContent({
      messageEl: stanza, body, messageContext: 'room', preserveFullReplyToJid: true,
    })

    // Parse poll elements so creating/closing polls works in demo
    const pollEl = stanza.getChild('poll')
    const poll: PollData | null = pollEl ? parsePollElement(pollEl) : null

    const pollClosedEl = stanza.getChild('poll-closed')
    const pollClosed: PollClosedData | null = pollClosedEl ? parsePollClosedElement(pollClosedEl) : null

    const message: RoomMessage = {
      type: 'groupchat',
      id,
      // Public retractions must name the archive ID assigned by the room.
      stanzaId: generateUUID(),
      originId: id,
      roomJid,
      from: `${roomJid}/${nick}`,
      nick,
      occupantId: undefined,
      body: processedBody,
      timestamp: new Date(),
      receivedAt: new Date(),
      isOutgoing: true,
      ...(replyTo && { replyTo }),
      ...(references && { references }),
      ...(attachment && { attachment }),
      ...(poll && { poll }),
      ...(pollClosed && { pollClosed }),
    }

    this.emitSDK('room:message', { roomJid, message, isLiveArrival: true, incrementUnread: false })
  }

  // -------------------------------------------------------------------------
  // Private helpers — MUC join simulation
  // -------------------------------------------------------------------------

  /** Simulate a MUC server's self-presence response after receiving join presence. */
  private handleDemoJoinPresence(stanza: any): void {
    const to = stanza.attrs.to as string
    const slashIdx = to.indexOf('/')
    if (slashIdx === -1) return

    const roomJid = to.slice(0, slashIdx)
    const nick = to.slice(slashIdx + 1)

    // XEP-0045 §7.2.6: a password-protected room refuses a join that carries no
    // <password/>, or the wrong one. Answer exactly as a real service does so the
    // client runs its own failure path (issue #1126).
    const required = this.roomPasswords.get(roomJid)
    if (required !== undefined) {
      const supplied = stanza.getChild?.('x', NS_MUC)?.getChildText?.('password')
      if (supplied !== required) {
        // A task, not a microtask: joinRoom() only registers the pending join
        // AFTER its `await sendStanza(...)` resumes, and MUC ignores an error
        // presence for a room with no join in flight. Microtasks would run
        // first and the refusal would be dropped (leaving "Joining…" forever).
        setTimeout(() => this.refuseJoin(roomJid, nick), 0)
        return
      }
    }

    // Emit join events asynchronously so MUC.startJoinTimeout() runs first,
    // then our events clear the pending join (same timing as a real server).
    queueMicrotask(() => {
      // Build self occupant
      const selfOccupant: RoomOccupant = {
        nick,
        jid: this.selfJid,
        affiliation: 'member',
        role: 'participant',
      }

      // If this is a seeded room being re-joined, check if we had a specific
      // self occupant (e.g. owner/admin)
      const seededOccupants = this.seededRoomOccupants.get(roomJid)
      if (seededOccupants) {
        const originalSelf = seededOccupants.find(o => o.jid === this.selfJid)
        if (originalSelf) {
          selfOccupant.affiliation = originalSelf.affiliation
          selfOccupant.role = originalSelf.role
        }
      }

      // Emit SDK events in the same order as the real MUC.handlePresence
      this.emitSDK('room:joined', { roomJid, joined: true })
      this.emitSDK('room:self-occupant', { roomJid, occupant: selfOccupant })

      // Settle the joinResult() deferred created by the real MUC.joinRoom():
      // we emit join events directly rather than routing a status-110
      // self-presence through muc.handle(), so the success path that normally
      // settles it never runs. Without this, awaiting joinResult() (e.g. in
      // JoinRoomModal) would hang forever in demo mode.
      this.rooms.confirmSimulatedJoin(roomJid)

      // For a password-protected room, also run the REAL post-join bookkeeping by
      // routing a status-110 self-presence: that is what records the password
      // that worked, so a later rejoin in this session needs no prompt
      // (issue #1126). Scoped to these rooms so the plain demo join keeps its
      // long-standing lightweight path. Deferred to a task for the same reason
      // refuseJoin is: the pending join only exists once joinRoom() resumes.
      if (this.roomPasswords.has(roomJid)) {
        setTimeout(() => {
          this.rooms.handle(this.selfPresence(roomJid, selfOccupant) as unknown as Parameters<typeof this.rooms.handle>[0])
        }, 0)
      }

      // Populate occupants: restore seeded occupants or create minimal list
      const occupants = seededOccupants ?? [selfOccupant]
      this.emitSDK('room:occupants-batch', { roomJid, occupants })

      // Mark MAM as complete for this room
      const mamStates = new Map(roomStore.getState().mamQueryStates)
      mamStates.set(roomJid, {
        isLoading: false,
        error: null,
        hasQueried: true,
        isHistoryComplete: true,
        isCaughtUpToLive: true,
      })
      roomStore.setState({ mamQueryStates: mamStates })
    })
  }

  /** Build the status-110 self-presence a MUC service sends on a successful join. */
  private selfPresence(roomJid: string, occupant: RoomOccupant): MockElement {
    return this.mockElement('presence', { from: `${roomJid}/${occupant.nick}`, to: this.selfJid }, [
      this.mockElement('x', { xmlns: NS_MUC_USER }, [
        this.mockElement('item', {
          affiliation: occupant.affiliation,
          role: occupant.role,
          ...(occupant.jid ? { jid: occupant.jid } : {}),
        }),
        this.mockElement('status', { code: '110' }),
      ]),
    ])
  }

  /**
   * Refuse a join the way a password-protected room does: a 401 error presence
   * routed through the real MUC handler, so the SDK clears `isJoining`, rejects
   * joinResult() with `not-authorized`, and logs the console event — the client
   * behaves exactly as it does against a real server.
   */
  private refuseJoin(roomJid: string, nick: string): void {
    const error = this.mockElement('error', { type: 'auth', code: '401' }, [
      this.mockElement('not-authorized', { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' }),
    ])
    // Real services echo the request's <x muc/>, NOT muc#user.
    const presence = this.mockElement(
      'presence',
      { from: `${roomJid}/${nick}`, to: this.selfJid, type: 'error' },
      [this.mockElement('x', { xmlns: NS_MUC }), error]
    )
    this.rooms.handle(presence as unknown as Parameters<typeof this.rooms.handle>[0])
  }

  // -------------------------------------------------------------------------
  // Private helpers — mock IQ responses
  // -------------------------------------------------------------------------

  /** Build a mock Element-like object for IQ response routing. */
  private mockElement(
    name: string,
    attrs: Record<string, string>,
    children: MockElement[] = [],
    text?: string
  ): MockElement {
    return {
      name,
      attrs,
      _text: text,
      children,
      getChild: (childName: string, xmlns?: string) =>
        children.find(c => c.name === childName && (!xmlns || c.attrs.xmlns === xmlns)),
      getChildren: (childName: string) =>
        children.filter(c => c.name === childName),
      is: (elName: string) => name === elName,
      getChildText: (childName: string) => {
        const child = children.find(c => c.name === childName)
        return child?._text ?? null
      },
      getText: () => text ?? '',
      // ltx/@xmpp Element exposes text() as a method; parseDataForm and the
      // XEP-0092 version parser both call .text(), so mirror that shape.
      text: () => text ?? '',
      toString: () => `<${name}/>`,
    }
  }

  private mockElementToElement(element: MockElement): Element {
    const children: Array<Element | string> = element.children.map((child) =>
      this.mockElementToElement(child)
    )
    if (element._text !== undefined) children.push(element._text)
    return xml(element.name, element.attrs, ...children) as Element
  }

  /** Return an empty stub IQ result (existing fallback behavior). */
  private buildEmptyStub(): MockElement {
    return this.mockElement('iq', { type: 'result' })
  }

  /**
   * Build a disco#info response for a known room.
   * Used by MUC.queryRoomFeatures() during joinRoom().
   */
  private buildDiscoInfoResponse(roomJid: string): MockElement {
    const known = this.knownRooms.get(roomJid)
    const roomName = known?.name ?? roomJid.split('@')[0]

    const queryChildren: MockElement[] = [
      // Identity
      this.mockElement('identity', { category: 'conference', type: 'text', name: roomName }),
      // Features — MAM, stable occupant ID (needed for reactions), MUC
      this.mockElement('feature', { var: 'urn:xmpp:mam:2' }),
      this.mockElement('feature', { var: 'http://jabber.org/protocol/muc#stable_id' }),
      this.mockElement('feature', { var: 'urn:xmpp:occupant-id:0' }),
      this.mockElement('feature', { var: NS_MUC }),
    ]

    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('query', { xmlns: NS_DISCO_INFO }, queryChildren),
    ])
  }

  /**
   * Build a disco#info response for the demo account bare JID.
   * Advertises PEP (XEP-0163) so account-capability probes — notably
   * the encryption settings' `checkPepSupport` — see the same answer a
   * full-featured server (ejabberd, Prosody) would give.
   */
  private buildAccountDiscoInfoResponse(): MockElement {
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('query', { xmlns: NS_DISCO_INFO }, [
        this.mockElement('identity', { category: 'account', type: 'registered' }),
        this.mockElement('identity', { category: 'pubsub', type: 'pep' }),
        this.mockElement('feature', { var: NS_PUBSUB }),
        this.mockElement('feature', { var: `${NS_PUBSUB}#publish-options` }),
      ]),
    ])
  }

  /**
   * Build a disco#items response listing all known rooms.
   * Used by Admin.fetchRoomList() during browsePublicRooms().
   */
  private buildDiscoItemsResponse(): MockElement {
    const items: MockElement[] = []
    for (const [jid, room] of this.knownRooms) {
      items.push(this.mockElement('item', { jid, name: room.name }))
    }

    const count = items.length.toString()
    const firstJid = items.length > 0 ? items[0].attrs.jid : ''
    const lastJid = items.length > 0 ? items[items.length - 1].attrs.jid : ''

    // RSM pagination response
    const rsmChildren: MockElement[] = [
      this.mockElement('count', {}, [], count),
      this.mockElement('first', { index: '0' }, [], firstJid),
      this.mockElement('last', {}, [], lastJid),
    ]
    const rsmSet = this.mockElement('set', { xmlns: NS_RSM }, rsmChildren)

    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('query', { xmlns: NS_DISCO_ITEMS }, [...items, rsmSet]),
    ])
  }

  /**
   * Build a vCard-temp response from seeded contact data.
   * Returns the contact's display name; for room occupant JIDs (with /)
   * derives the name from the nick portion.
   */
  private buildVCardResponse(to: string | undefined): MockElement {
    let displayName: string | undefined

    if (to) {
      // Room occupant JID: room@conf/nick → use nick as display name
      const slashIdx = to.indexOf('/')
      if (slashIdx !== -1) {
        displayName = to.slice(slashIdx + 1)
      } else {
        // Look up contact by bare JID
        const contact = this.seededContacts.get(to)
        displayName = contact?.name
      }
    }

    const vcardChildren: MockElement[] = []
    if (displayName) {
      vcardChildren.push(this.mockElement('FN', {}, [], displayName))
    }

    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('vCard', { xmlns: NS_VCARD_TEMP }, vcardChildren),
    ])
  }

  /**
   * Serve XEP-0490 MDS node requests from the in-memory node registry:
   * publish upserts an item (current-value semantics, one item per JID),
   * retract deletes it, items returns the full node contents in the shape
   * `parseMdsItems` expects. Returns undefined for non-MDS pubsub traffic.
   *
   * Works on both real ltx Elements (publish/retract are built with xml()
   * by the Mds module) and mock elements, by navigating `children` directly.
   */
  private handleMdsPubSubIQ(pubsubChild: any): MockElement | undefined {
    const childNamed = (parent: any, name: string) =>
      parent?.children?.find?.((c: any) => c?.name === name)

    const publish = childNamed(pubsubChild, 'publish')
    if (publish?.attrs?.node === NS_MDS) {
      const item = childNamed(publish, 'item')
      const stanzaIdEl = childNamed(childNamed(item, 'displayed'), 'stanza-id')
      const conversationJid = item?.attrs?.id
      const stanzaId = stanzaIdEl?.attrs?.id
      if (conversationJid && stanzaId) {
        this.mdsNodeItems.set(conversationJid, { stanzaId, by: stanzaIdEl?.attrs?.by ?? '' })
      }
      return this.buildEmptyStub()
    }

    const retract = childNamed(pubsubChild, 'retract')
    if (retract?.attrs?.node === NS_MDS) {
      const itemId = childNamed(retract, 'item')?.attrs?.id
      if (itemId) this.mdsNodeItems.delete(itemId)
      return this.buildEmptyStub()
    }

    const items = childNamed(pubsubChild, 'items')
    if (items?.attrs?.node === NS_MDS) {
      const itemEls = [...this.mdsNodeItems].map(([jid, { stanzaId, by }]) =>
        this.mockElement('item', { id: jid }, [
          this.mockElement('displayed', { xmlns: NS_MDS }, [
            this.mockElement('stanza-id', { xmlns: NS_STANZA_ID, id: stanzaId, ...(by ? { by } : {}) }),
          ]),
        ])
      )
      return this.mockElement('iq', { type: 'result' }, [
        this.mockElement('pubsub', { xmlns: NS_PUBSUB }, [
          this.mockElement('items', { node: NS_MDS }, itemEls),
        ]),
      ])
    }

    return undefined
  }

  /**
   * Build a PubSub items response. Returns an empty items node so callers
   * (avatar fetch, nickname fetch) gracefully fall back without errors.
   */
  private buildPubSubResponse(pubsubChild: any): MockElement {
    // Extract the requested node from the items child
    const itemsChild = pubsubChild?.children?.find?.(
      (c: any) => c.name === 'items'
    )
    const node = itemsChild?.attrs?.node as string | undefined

    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('pubsub', { xmlns: NS_PUBSUB }, [
        this.mockElement('items', { ...(node ? { node } : {}) }),
      ]),
    ])
  }

  /** Build an empty blocklist response (XEP-0191). */
  private buildBlocklistResponse(): MockElement {
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('blocklist', { xmlns: NS_BLOCKING }),
    ])
  }

  /**
   * Build a MAM response signaling an empty, complete archive.
   * Callers like catchUpAllConversations() will see "no more history".
   */
  private buildMAMResponse(): MockElement {
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('fin', { xmlns: NS_MAM, complete: 'true' }, [
        this.mockElement('set', { xmlns: NS_RSM }, [
          this.mockElement('count', {}, [], '0'),
        ]),
      ]),
    ])
  }

  /**
   * Build a MUC owner room config form response from seeded room data.
   * Mirrors the form ejabberd's mod_muc_room sends (vars, types, labels and
   * options), so the demo shows the room settings as a real server fills them.
   */
  private buildRoomConfigResponse(roomJid: string | undefined): MockElement {
    const room = roomJid ? this.seededRooms.get(roomJid) : undefined
    const roomName = room?.name ?? roomJid?.split('@')[0] ?? ''

    type Spec = [varName: string, type: string, value: string | string[], label?: string, options?: Array<[string, string]>]
    const roles: Array<[string, string]> = [['moderator', 'Moderator'], ['participant', 'Participant'], ['visitor', 'Visitor']]
    const maxUsers = ['5', '10', '20', '30', '50', '100', '200', '500', '1000'].map((v): [string, string] => [v, v])
    const spec: Spec[] = [
      ['FORM_TYPE', 'hidden', 'http://jabber.org/protocol/muc#roomconfig'],
      ['muc#roomconfig_roomname', 'text-single', roomName, 'Room title'],
      ['muc#roomconfig_roomdesc', 'text-single', room?.subject ?? '', 'Room description'],
      ['muc#roomconfig_lang', 'text-single', 'en', 'Natural Language for Room Discussions'],
      ['muc#roomconfig_persistentroom', 'boolean', '1', 'Make room persistent'],
      ['muc#roomconfig_publicroom', 'boolean', '1', 'Make room public searchable'],
      ['public_list', 'boolean', '1', 'Make participants list public'],
      ['muc#roomconfig_passwordprotectedroom', 'boolean', '0', 'Make room password protected'],
      ['muc#roomconfig_roomsecret', 'text-private', '', 'Password'],
      ['muc#roomconfig_maxusers', 'list-single', '200', 'Maximum Number of Occupants', [...maxUsers, ['none', 'No limit']]],
      ['muc#roomconfig_whois', 'list-single', 'moderators', 'Present real Jabber IDs to', [['moderators', 'moderators only'], ['anyone', 'anyone']]],
      ['muc#roomconfig_presencebroadcast', 'list-multi', ['moderator', 'participant', 'visitor'], 'Roles for which Presence is Broadcasted', roles],
      ['muc#roomconfig_membersonly', 'boolean', '0', 'Make room members-only'],
      ['muc#roomconfig_moderatedroom', 'boolean', '1', 'Make room moderated'],
      ['members_by_default', 'boolean', '1', 'Default users as participants'],
      ['muc#roomconfig_changesubject', 'boolean', '1', 'Allow users to change the subject'],
      ['muc#roomconfig_allowpm', 'list-single', 'anyone', 'Allow users to send private messages', [['anyone', 'Anyone'], ['participants', 'Anyone with Voice'], ['moderators', 'Moderators Only'], ['none', 'Nobody']]],
      ['allow_private_messages_from_visitors', 'list-single', 'anyone', 'Allow visitors to send private messages to', [['nobody', 'nobody'], ['moderators', 'moderators only'], ['anyone', 'anyone']]],
      ['allow_query_users', 'boolean', '1', 'Allow users to query other users'],
      ['muc#roomconfig_allowinvites', 'boolean', '0', 'Allow users to send invites'],
      ['muc#roomconfig_allowvisitorstatus', 'boolean', '1', 'Allow visitors to send status text in presence updates'],
      ['muc#roomconfig_allowvisitornickchange', 'boolean', '1', 'Allow visitors to change nickname'],
      ['muc#roomconfig_allowvoicerequests', 'boolean', '1', 'Allow visitors to send voice requests'],
      ['muc#roomconfig_voicerequestmininterval', 'text-single', '1800', 'Minimum interval between voice requests (in seconds)'],
      ['allow_subscription', 'boolean', '0', 'Allow subscription'],
      ['muc#roomconfig_getmemberlist', 'list-multi', ['moderator', 'participant', 'visitor'], 'Roles and Affiliations that May Retrieve Member List', roles],
      ['enable_hats', 'boolean', '0', 'Enable hats'],
      ['captcha_protected', 'boolean', '0', 'Make room CAPTCHA protected'],
      ['muc#roomconfig_captcha_whitelist', 'jid-multi', [], 'Exclude Jabber IDs from CAPTCHA challenge'],
      ['muc#roomconfig_pubsub', 'text-single', '', 'XMPP URI of Associated Publish-Subscribe Node'],
      ['mam', 'boolean', '1', 'Enable message archiving'],
    ]
    const fields = spec.map(([varName, type, value, label, options = []]) => this.mockElement(
      'field',
      label ? { var: varName, type, label } : { var: varName, type },
      [
        ...(Array.isArray(value) ? value : [value]).map(v => this.mockElement('value', {}, [], v)),
        ...options.map(([v, optionLabel]) => this.mockElement('option', { label: optionLabel }, [this.mockElement('value', {}, [], v)])),
      ],
    ))

    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('query', { xmlns: NS_MUC_OWNER }, [
        this.mockElement('x', { xmlns: NS_DATA_FORMS, type: 'form' }, fields),
      ]),
    ])
  }

  /** Build a data form field element for room config responses. */
  private buildFormField(varName: string, value: string, type?: string): MockElement {
    const attrs: Record<string, string> = { var: varName }
    if (type) attrs.type = type
    return this.mockElement('field', attrs, [
      this.mockElement('value', {}, [], value),
    ])
  }

  /**
   * Build a MUC admin affiliation list response from seeded occupant data.
   * Filters occupants by the requested affiliation.
   */
  private buildRoomAffiliationResponse(
    roomJid: string | undefined,
    queryChild: any
  ): MockElement {
    const items: MockElement[] = []

    if (roomJid) {
      // Extract requested affiliation from the query's <item affiliation="...">
      const requestedAffiliation = queryChild?.children?.find?.(
        (c: any) => c.name === 'item'
      )?.attrs?.affiliation as string | undefined

      const occupants = this.seededRoomOccupants.get(roomJid) ?? []
      for (const occupant of occupants) {
        if (requestedAffiliation && occupant.affiliation !== requestedAffiliation) continue
        if (!occupant.jid) continue
        items.push(this.mockElement('item', {
          jid: occupant.jid,
          affiliation: occupant.affiliation,
          ...(occupant.nick ? { nick: occupant.nick } : {}),
        }))
      }
    }

    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('query', { xmlns: NS_MUC_ADMIN }, items),
    ])
  }

  /** Build a generic ad-hoc command completed response (XEP-0050) fallback. */
  private buildCommandResponse(): MockElement {
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('command', {
        xmlns: NS_COMMANDS,
        status: 'completed',
      }, [
        this.mockElement('note', { type: 'info' }, [], 'Demo mode — command simulated'),
      ]),
    ])
  }

  // -------------------------------------------------------------------------
  // Private helpers — admin / server-overview seed data (dev-only)
  // -------------------------------------------------------------------------

  /** Build a XEP-0092 (jabber:iq:version) response for the demo server. */
  private buildVersionResponse(): MockElement {
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('query', { xmlns: NS_VERSION }, [
        this.mockElement('name', {}, [], 'ejabberd'),
        this.mockElement('version', {}, [], '26.01 (demo)'),
        this.mockElement('os', {}, [], 'Demo OS'),
      ]),
    ])
  }

  /**
   * Deterministic ~30-user directory for the friendly admin user list.
   * Includes the demo personas plus filler accounts, with a stable
   * online/offline split so the list, presence dots, and last-login column
   * all show a realistic spread without a server.
   */
  private demoAdminUsers(): { jid: string; online: boolean }[] {
    const domain = this.selfJid.split('@')[1] || 'fluux.chat'
    const names = [
      'you', 'emma', 'james', 'sophia', 'olivia', 'mia', 'liam', 'ava', 'alex',
      'noah', 'isabella', 'ethan', 'charlotte', 'lucas', 'amelia', 'mason', 'harper',
      'logan', 'evelyn', 'jackson', 'abigail', 'aiden', 'emily', 'elijah', 'elizabeth',
      'grayson', 'sofia', 'carter', 'avery', 'jack',
    ]
    // Stable split: roughly two thirds online (offline every third index).
    return names.map((n, i) => ({ jid: `${n}@${domain}`, online: i % 3 !== 0 }))
  }

  /**
   * Deterministic seconds-since-last-logout for a JID, spread across buckets
   * from minutes to ~1.4 years so the last-login column shows variety.
   */
  private demoLastActivitySeconds(jid: string): number {
    let hash = 0
    for (let i = 0; i < jid.length; i++) {
      hash = (hash * 31 + jid.charCodeAt(i)) >>> 0
    }
    const buckets = [90, 1800, 7200, 86400 * 2, 86400 * 9, 86400 * 40, 86400 * 200, 86400 * 500]
    return buckets[hash % buckets.length]
  }

  /**
   * Build a completed XEP-0133 command response whose result form carries a
   * single multi-value JID field (e.g. registereduserjids / onlineuserjids).
   * No RSM `<set>` is included, so the full-fetch loop terminates after one page.
   */
  private buildUserListResponse(jids: string[], fieldVar: string): MockElement {
    const valueChildren = jids.map((j) => this.mockElement('value', {}, [], j))
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('command', { xmlns: NS_COMMANDS, status: 'completed' }, [
        this.mockElement('x', { xmlns: NS_DATA_FORMS, type: 'result' }, [
          this.mockElement('field', { var: fieldVar }, valueChildren),
        ]),
      ]),
    ])
  }

  /** Build a XEP-0012 (jabber:iq:last) response with a deterministic interval. */
  private buildLastActivityResponse(jid?: string): MockElement {
    const seconds = jid ? this.demoLastActivitySeconds(jid) : 0
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('query', { xmlns: NS_LAST, seconds: String(seconds) }),
    ])
  }

  /**
   * Dispatch an ad-hoc / api command IQ to a seeded response so
   * fetchServerStats() can populate all six overview cards.
   *
   * Handles the two-step api-commands (stats, muc_online_rooms_count): the
   * first `execute` returns status="executing" with a form; the follow-up
   * `complete` returns the result form.
   */
  private buildAdminCommandResponse(commandChild: any): MockElement {
    const node = (commandChild?.attrs?.node as string | undefined) ?? ''
    const action = (commandChild?.attrs?.action as string | undefined) ?? 'execute'

    // --- XEP-0133 single-step stat commands ---
    if (node.endsWith('#get-registered-users-num')) {
      return this.buildStatFormResponse('registeredusersnum', String(this.demoAdminUsers().length))
    }
    if (node.endsWith('#get-online-users-num')) {
      const onlineCount = this.demoAdminUsers().filter((u) => u.online).length
      return this.buildStatFormResponse('onlineusersnum', String(onlineCount))
    }

    // --- XEP-0133 user-directory commands (drive the friendly user list) ---
    if (node.endsWith('#get-registered-users-list')) {
      return this.buildUserListResponse(
        this.demoAdminUsers().map((u) => u.jid),
        'registereduserjids'
      )
    }
    if (node.endsWith('#get-online-users-list')) {
      return this.buildUserListResponse(
        this.demoAdminUsers().filter((u) => u.online).map((u) => u.jid),
        'onlineuserjids'
      )
    }

    // get-user-lastlogin: execute → form requiring accountjid; complete →
    // a raw, server-formatted string (mirrors real ejabberd traffic: "Online"
    // for an online user, a "YYYY-MM-DD HH:MM:SS" timestamp otherwise).
    if (node.endsWith('#get-user-lastlogin')) {
      if (action === 'execute') {
        return this.buildExecutingFormResponse(node, 'lastlogin-sess', 'accountjid')
      }
      const accountjid = this.extractSubmittedFieldValue(commandChild, 'accountjid')
      const user = accountjid ? this.demoAdminUsers().find((u) => u.jid === accountjid) : undefined
      if (user?.online) {
        return this.buildStatFormResponse('lastlogin', 'Online')
      }
      const seconds = accountjid ? this.demoLastActivitySeconds(accountjid) : 86400
      return this.buildStatFormResponse('lastlogin', this.formatDemoTimestamp(Date.now() - seconds * 1000))
    }

    // --- ejabberd two-step api-commands ---
    // muc_online_rooms_count: execute → form requiring `service`; complete → count.
    if (node === 'api-commands/muc_online_rooms_count') {
      if (action === 'execute') {
        return this.buildExecutingFormResponse(node, 'muc-rooms-sess', 'service')
      }
      return this.buildStatFormResponse('count', '5')
    }
    // stats: execute → form requiring `name`; complete → numeric stat value.
    if (node === 'api-commands/stats') {
      if (action === 'execute') {
        return this.buildExecutingFormResponse(node, 'stats-sess', 'name')
      }
      // 259200 seconds = 3 days uptime
      return this.buildStatFormResponse('stat', '259200')
    }

    // Anything else: generic "command simulated" completed note.
    return this.buildCommandResponse()
  }

  /**
   * Build a completed command response carrying a single result field
   * (`<field var=...><value>...</value></field>`) inside a result form.
   */
  private buildStatFormResponse(fieldVar: string, value: string): MockElement {
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('command', { xmlns: NS_COMMANDS, status: 'completed' }, [
        this.mockElement('x', { xmlns: NS_DATA_FORMS, type: 'result' }, [
          this.buildFormField(fieldVar, value),
        ]),
      ]),
    ])
  }

  /**
   * Build an executing (multi-step) command response with a form that
   * requires a single field, so executeApiCommand() submits the override
   * value and then issues the `complete` step.
   */
  /** Read a submitted field's value from a two-step command's `complete` request. */
  private extractSubmittedFieldValue(commandChild: any, fieldVar: string): string | undefined {
    const submittedForm = commandChild?.getChild?.('x', NS_DATA_FORMS)
    const field = submittedForm
      ?.getChildren?.('field')
      ?.find((f: any) => f?.attrs?.var === fieldVar)
    return field?.getChild?.('value')?.text?.()
  }

  /** Format an epoch ms as `YYYY-MM-DD HH:MM:SS` (the raw shape ejabberd's get-user-lastlogin returns). */
  private formatDemoTimestamp(epochMs: number): string {
    const d = new Date(epochMs)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  private buildExecutingFormResponse(
    node: string,
    sessionId: string,
    fieldVar: string
  ): MockElement {
    return this.mockElement('iq', { type: 'result' }, [
      this.mockElement('command', {
        xmlns: NS_COMMANDS,
        node,
        status: 'executing',
        sessionid: sessionId,
      }, [
        this.mockElement('actions', { execute: 'complete' }, [
          this.mockElement('complete', {}),
        ]),
        this.mockElement('x', { xmlns: NS_DATA_FORMS, type: 'form' }, [
          this.buildFormField(fieldVar, ''),
        ]),
      ]),
    ])
  }
}
