import { isRoomOmemo, rememberQueuedRoomText, rememberRoomSend, roomOutgoing } from '../e2ee/roomOmemo'
import { saveOutboxBytes } from './pendingTexts'
import { withBurstClaim } from './burstRecovery'
import { badgeMessageKey } from '../../diagnostics/badgeIdentity'
import { attachmentElements } from './attachmentElements'
import { isOwnRoomMessage, roomSelf } from '../../utils/roomSelf'
import { parseModerationSignal } from '../moderation'
import { xml } from '@xmpp/client'
import type { Element } from '@xmpp/client'
import { BaseModule, type ModuleDependencies } from './BaseModule'
import { captureStorageScope } from '../../utils/storageScope'
import { getBareJid, getLocalPart, getResource, isQuickChatJid } from '../jid'
import { generateUUID, generateStableMessageId } from '../../utils/uuid'
import { toCodePointOffset } from '../../utils/xep0426'
import { roomMessageLinkReferences } from '../../utils/roomMessageLink'
import { forwardedCopyQuoteRange } from '../../utils/forwardedCopyQuote'
import { composeForward, composeForwardWithCopy, forwardQuote, forwardRequiresEncryption, isReadableSource } from '../../utils/forwardMessage'
import { quoteAuthor } from '../../utils/quoteAuthor'
import { isEncryptedSource } from '../../utils/encryptedSource'
import {
  NS_CHATSTATES,
  NS_RECEIPTS,
  NS_CARBONS,
  NS_FORWARD,
  NS_FORWARD_QUOTE,
  NS_REACTIONS,
  NS_CORRECTION,
  NS_RETRACT,
  NS_MAM,
  NS_OOB,
  NS_THUMBS,
  NS_FILE_METADATA,
  NS_FASTEN,
  NS_MUC_USER,
  NS_CONFERENCE,
  NS_EASTER_EGG,
  NS_REPLY,
  NS_FALLBACK,
  NS_REFERENCE,
  NS_MENTION_ALL,
  NS_HINTS,
  NS_EME,
  NS_FLUUX,
  NS_OCCUPANT_ID,
  NS_POLL,
  NS_DELAY,
} from '../namespaces'
import { dataToElement } from '../e2ee/stanzaAdapter'
import type { E2EEManager, EncryptedPayload } from '../e2ee'
import { E2EEEncryptionRequiredError } from '../e2ee'
import { AmbiguousMessageTargetError, WhisperCounterpartGoneError } from '../errors'
import {
  decryptStanzaInPlace, deferRoomOmemo,
  dropUnauthenticatedLegacyExtensions,
  deriveConversationContext,
  isPresenceHiddenFrom,
  readStashedAuthoredAt,
  readStashedEncryptedPayload,
  readStashedContentAvailability,
  readStashedSecurityContext,
  readStashedUnsupportedEncryption,
  recordUnclaimedEME,
  stanzaHasE2EEClaim,
  stanzaHasEMEHint,
} from '../e2ee/stanzaDecrypt'
import { serialize as serializePayloadEnvelope } from '../e2ee/payloadEnvelope'
import { build as buildAesgcmUri } from './AesgcmUri'
import type {
  Message,
  ChatMessageTarget,
  MentionReference,
  MessageReference,
  ForwardedCopy,
  FileAttachment,
  SendMessageOptions,
  ForwardMessageOptions,
  QuotedMessage,
  ChatStateNotification,
  HistoryQueryOptions,
  HistoryResult,
  MessageSecurityContext,
  RoomMessage,
  RoomMessageTarget,
  RoomOccupant,
  RoomHistoryQueryOptions,
  RoomHistoryResult,
  HistorySearchOptions,
  RoomHistorySearchOptions,
  HistoryPagingSearchOptions,
  PollClosedData,
} from '../types'
import type { JoinHistoryOrder } from '../types/roomHistoryOrder'
import { getCorrectionStanzaIds, refusesCleartextEdit, withCorrectionStanzaId, type StoredMessage, type StoredRoomMessage } from '../types/message-internal'
import { isDelayStampedByOwnServer, parseMessageContent, parseForwardedCopy, forwardedCopyElement, parseMessageReferences, parseOgpFastening, applyRetraction, applyCorrection, createOriginIdElement, parseArchiveStanzaId, parseStanzaId, hasRenderableContent, parseReactionsSignal, parseRetractionSignal, parseCorrectionSignal, correctionMarks, readMessageSecurityContext } from './messagingUtils'
import { checkForMention, mentionsAll } from '../mentionDetection'
import { parsePollElement, parsePollClosedElement } from '../poll'
import { logWarn } from '../logger'
import { parseXMPPError, formatXMPPError, UNCONFIRMED_DELIVERY_ERROR } from '../../utils/xmppError'
import { archiveIdentityConflict, archiveReference, chatMessageAuthor, isRoomArchiveRung, messageReferences, resolveMessageReference, resolveRoomReference, roomCopiesOfOneMessage, roomMessageAuthor, roomReferenceCandidates, roomScope, sameLogicalMessage, sameRoomAudience, selectedRoomRows, selectRoomReference, senderReference, type RoomReferenceCandidate } from '../../utils/messageIdentity'
import { signalAuthentication } from '../../utils/signalAuthentication'
import type { MAM } from './MAM'
import type { CorrectionReceipts } from './CorrectionReceipts'
import { holdInboundRecovery, shareInboundRecovery } from './inboundRecovery'
import type { StanzaClaim } from '../stanzaRouting'

/**
 * Chat module for 1:1 and group messaging.
 *
 * Handles sending and receiving messages, reactions, corrections, retractions,
 * chat states (typing indicators), and Message Archive Management (MAM).
 *
 * @remarks
 * This module is accessed via `client.messages` on the XMPPClient instance.
 * Most methods support both 1:1 chat and groupchat (MUC) message types.
 *
 * @example Sending a message
 * ```typescript
 * // Send a 1:1 message
 * await client.messages.sendMessage('user@example.com', 'Hello!')
 *
 * // Send a group chat message
 * await client.messages.sendMessage('room@conference.example.com', 'Hello room!')
 * ```
 *
 * @example Replying to a direct message
 * ```typescript
 * async function replyToMessage(original: Message) {
 *   await client.messages.sendMessage(original.conversationId, 'I agree!', {
 *     replyTo: { message: original }
 *   })
 * }
 * ```
 *
 * @example Typing indicators
 * ```typescript
 * // User is typing
 * await client.messages.sendChatState('user@example.com', 'composing')
 *
 * // User stopped typing
 * await client.messages.sendChatState('user@example.com', 'paused')
 * ```
 *
 * @example Reactions (XEP-0444)
 * ```typescript
 * await client.messages.sendReaction('user@example.com', 'message-id', ['👍', '❤️'])
 * ```
 *
 * @example Message correction (XEP-0308)
 * ```typescript
 * await client.messages.sendCorrection('user@example.com', 'original-id', 'Fixed typo')
 * ```
 *
 * @example Message retraction (XEP-0424)
 * ```typescript
 * await client.messages.sendRetraction('user@example.com', 'message-id')
 * ```
 *
 * @example Fetching message history (XEP-0313 MAM)
 * ```typescript
 * const result = await client.messages.queryMAM({
 *   with: 'user@example.com',
 *   max: 50
 * })
 * console.log(`Fetched ${result.messages.length} messages`)
 * ```
 *
 * @category Core
 */
/**
 * Per-call tuning for {@link Chat.applyE2EEToOutboundChat}. Defaults preserve
 * the message-body behaviour; body-less signal stanzas (reactions, retract,
 * link previews, easter eggs) override them.
 */
interface E2EEOutboundOptions {
  caption?: { text: string; followup?: Element[] }
  /** Carry a `<body>` (the plaintextBody arg) inside the encrypted envelope. Default true. */
  encryptBody?: boolean
  /**
   * What to do with the OUTER stanza `<body>` after a successful encrypt:
   *  - 'fallback' (default): replace/insert the plugin's encrypted-fallback string
   *  - 'remove': strip any outer body (pure-signal stanzas)
   */
  outerBody?: 'fallback' | 'remove'
  /** Hint appended after the encrypted element on success. Default 'store'; 'none' appends nothing. */
  storeHint?: 'store' | 'no-store' | 'none'
}

interface PreparedChat {
  securityContext: MessageSecurityContext
  assertCurrent: () => void
}

function appendEncryptedPayload(children: Element[], payload: EncryptedPayload, options?: E2EEOutboundOptions): void {
  const bodyIdx = children.findIndex(child => child.name === 'body')
  if ((options?.outerBody ?? 'fallback') === 'remove') {
    if (bodyIdx >= 0) children.splice(bodyIdx, 1)
  } else {
    const fallbackBody = payload.fallbackBody ?? '[encrypted message]'
    if (bodyIdx >= 0) {
      children[bodyIdx] = xml('body', {}, fallbackBody)
    } else {
      children.unshift(xml('body', {}, fallbackBody))
    }
  }
  children.push(dataToElement(payload.stanzaElement),
    ...(payload.additionalStanzaElements ?? []).map(dataToElement))
  children.push(
    xml('encryption', {
      xmlns: NS_EME,
      namespace: payload.stanzaElement.attrs.xmlns ?? payload.protocolId,
    }),
  )
  const storeHint = options?.storeHint ?? 'store'
  if (storeHint !== 'none') {
    children.push(xml(storeHint, { xmlns: NS_HINTS }))
  }
}

/** Stanza shapes this module may handle. Exported so the routing test
 * checks the real claims rather than a copy of them. */
export const CHAT_CLAIMS: readonly StanzaClaim[] = [{ kind: 'message' }]

interface MessageEnvelopeContext {
  isCarbonCopy?: boolean
  isSentCarbon?: boolean
  delayEl?: Element
}

/**
 * XEP-0428: mark a forward's generated quote and link (offsets are UTF-16 in the sent text).
 * With a structured copy the target is the copy's own namespace, so any client that reads the
 * copy knows what the marked text stands for; without one it is Fluux's private quote marker.
 */
function forwardFallbackElement(fullBody: string, shift: number, range: { begin: number; end: number }, target: string = NS_FORWARD_QUOTE): Element {
  return xml('fallback', { xmlns: NS_FALLBACK, for: target },
    xml('body', {
      start: String(toCodePointOffset(fullBody, shift + range.begin)),
      end: String(toCodePointOffset(fullBody, shift + range.end)),
    }))
}

/** Error conditions a reader device answers when it does not accept a forwarded copy. */
const FORWARD_REFUSALS = new Set(['not-allowed', 'feature-not-implemented', 'bad-request'])

/** The original's ids, kept on a forwarded copy so a reader can find the original again; never routed. */
type ForwardedCopyIds = { id?: string; stanzaId?: string; stanzaIdBy?: string }

/** The stored form of a copy: the author is a room nickname or a bare address, never a routing address. */
function forwardedCopyFor(copy: { from: string; text: string; timestamp?: number; fromEncrypted?: boolean; type?: 'chat' | 'groupchat' } & ForwardedCopyIds): ForwardedCopy | undefined {
  const parsed = parseForwardedCopy(xml('message', {}, forwardedCopyElement(copy, { id: copy.id, stanzaId: copy.stanzaId, stanzaIdBy: copy.stanzaIdBy })))
  // The requirement is kept on the stored copy so a retry or an edit enforces it too.
  return parsed && copy.fromEncrypted ? { ...parsed, fromEncrypted: true } : parsed
}

function hasPostPayload(stanza: Element, body: string | null): boolean {
  return !!(body || stanza.getChild('x', NS_OOB) || stanza.getChild('poll', NS_POLL) || stanza.getChild('poll-closed', NS_POLL))
}

type ReplayPeer = { roomStanzaId?: string; senderKey: string }

type WhisperRoute = { recipient: string; referenceId: string; nick: string; counterpart: RoomOccupant }

/** The room row a reaction or retraction acts on, the reference it sends and its private recipient. */
type RoomActionTarget = {
  resident?: RoomMessage
  row?: Exclude<RoomMessageTarget, string>
  referenceId: string
  whisper: WhisperRoute | null
}

/**
 * Whether two routes reach the same whisper counterpart. An occupant object is replaced on every
 * presence, so a replacement counts only when its occupant ID or real JID shows it is the same person.
 */
function sameWhisperRoute(a: WhisperRoute | null, b: WhisperRoute | null): boolean {
  if (!a || !b) return a === b
  if (a.counterpart === b.counterpart) return a.recipient === b.recipient
  const { occupantId, jid } = a.counterpart
  return !!(occupantId || jid) && occupantId === b.counterpart.occupantId && jid === b.counterpart.jid
}

export class Chat extends BaseModule {
  private mamModule: MAM
  private correctionReceipts: CorrectionReceipts
  // Live encrypted messages still being decrypted: they reach the store only
  // when their decrypt ends.
  private liveDecrypts = new Set<Promise<void>>()
  // Stanzas that arrived while a resumed stream replayed its queue. Read at
  // receipt, since a decrypt can end after the replay window closes; a decrypt
  // re-enters with the same stanza object.
  private replayedStanzas = new WeakSet<Element>()
  private joinHistoryOrders = new WeakMap<Element, { delayTime: number; order: JoinHistoryOrder }>()
  private roomReplayPeers = new Map<string, Map<string, ReplayPeer[]>>()
  private lastHistoryReceipt = 0

  constructor(deps: ModuleDependencies, mamModule: MAM) {
    super(deps)
    this.mamModule = mamModule
    this.correctionReceipts = mamModule.correctionReceipts
  }

  /**
   * Every message. Narrower message claims (PubSub's event payloads) are
   * offered the stanza first, so this is the fallthrough rather than a race.
   */
  readonly claims = CHAT_CLAIMS

  handle(stanza: Element): boolean | void {
    if (stanza.is('message')) {
      return this.handleMessage(stanza)
    }
    return false
  }

  private handleMessage(stanza: Element): boolean {
    if (this.deps.stores?.connection?.isReceivingReplay?.()) this.replayedStanzas.add(stanza)
    this.noteJoinHistoryOrder(stanza)
    const { handled } = this.handleMessageInternal(stanza)
    return handled
  }

  /** @internal Only a confirmed join can start a new source of relative wire order. */
  setJoinHistoryReplay(roomJid: string, joiningReplay: boolean): void {
    if (joiningReplay) this.roomReplayPeers.set(roomJid, new Map())
    else this.roomReplayPeers.delete(roomJid)
  }

  private noteJoinHistoryOrder(stanza: Element): void {
    if (stanza.attrs.type !== 'groupchat' || !stanza.attrs.from || this.joinHistoryOrders.has(stanza)) return
    const roomJid = getBareJid(stanza.attrs.from)
    const isPost = hasPostPayload(stanza, stanza.getChildText('body')) || stanzaHasEMEHint(stanza)
    const delay = stanza.getChild('delay', NS_DELAY)
    // Discussion history ends at the subject, which may have its own old delay stamp.
    if ((!isPost && stanza.getChild('subject')) || (isPost && !delay?.attrs.stamp)) {
      this.setJoinHistoryReplay(roomJid, false)
    }
    if (!delay?.attrs.stamp) return
    const stamp = delay.attrs.stamp
    if (delay.attrs.from !== roomJid || this.deps.stores?.room.getRoom(roomJid)?.supportsMAM !== false) return
    const delayTime = Date.parse(stamp)
    if (!Number.isFinite(delayTime)) return

    // Date truncates the delay stamp; when the full stamps tie, fall back to wire
    // order, captured before decryption can complete out of order.
    const fraction = stamp.match(/\.\d{3}(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1].replace(/0+$/, '') ?? ''
    // Use the wall clock to separate sessions, and a monotonic step when reads tie.
    this.lastHistoryReceipt = Math.max(Date.now() * 1000, this.lastHistoryReceipt + 1)
    let order: JoinHistoryOrder = [fraction, this.lastHistoryReceipt]
    const peers = this.roomReplayPeers.get(roomJid)
    if (peers && isPost && stanza.attrs.from !== roomJid && !this.replayedStanzas.has(stanza)
      && !stanza.getChild('replace', NS_CORRECTION)) {
      const instant = `${delayTime}:${fraction}`
      const roomStanzaId = parseArchiveStanzaId(stanza, roomJid)
      const senderKey = JSON.stringify([stanza.attrs.from, stanza.attrs.id ?? this.lastHistoryReceipt,
        stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id])
      let peersAtStamp = peers.get(instant)
      if (!peersAtStamp) peers.set(instant, peersAtStamp = [])
      // A copy without a room stamp cannot prove it is different from the same sender row.
      const seen = peersAtStamp.find(peer => roomStanzaId && peer.roomStanzaId
        ? roomStanzaId === peer.roomStanzaId : senderKey === peer.senderKey)
      if (seen) seen.roomStanzaId ??= roomStanzaId
      else {
        if (peersAtStamp.length) order = [fraction, this.lastHistoryReceipt, true]
        peersAtStamp.push({ roomStanzaId, senderKey })
      }
    }
    this.joinHistoryOrders.set(stanza, { delayTime, order })
  }

  /**
   * Internal message handler that supports recursion for carbon copies.
   */
  private handleMessageInternal(
    stanza: Element,
    context: MessageEnvelopeContext = {},
  ): { handled: boolean; message?: Message | RoomMessage | null } {
    const { isCarbonCopy = false, isSentCarbon = false, delayEl } = context
    // XEP-0280 §7/§11: a carbon is trusted only when its wrapper comes from the
    // user's own bare address (or has no sender, as a server may omit it), and a
    // carbon is never unwrapped from inside another carbon. Anything else would
    // let any account forge, retract or edit messages by wrapping them.
    const carbonSent = isCarbonCopy ? undefined : stanza.getChild('sent', NS_CARBONS)
    const carbonReceived = isCarbonCopy ? undefined : stanza.getChild('received', NS_CARBONS)

    if (carbonSent || carbonReceived) {
      const outerFrom = stanza.attrs.from as string | undefined
      const ownBare = getBareJid(this.deps.getCurrentJid() ?? '').toLowerCase()
      if (outerFrom && outerFrom.toLowerCase() !== ownBare) {
        return { handled: true }
      }
      const forwarded = (carbonSent || carbonReceived)!.getChild('forwarded', NS_FORWARD)
      const forwardedMessage = forwarded?.getChild('message')
      if (forwardedMessage) {
        // A forwarding service places its delay beside the forwarded message,
        // while a server replaying an unacknowledged carbon can place it on the
        // outer stanza. Both describe when the nested message entered storage.
        const forwardedDelay = forwarded?.getChild('delay', NS_DELAY)
          ?? stanza.getChild('delay', NS_DELAY)
          ?? delayEl
        if (this.replayedStanzas.has(stanza)) this.replayedStanzas.add(forwardedMessage)
        shareInboundRecovery(stanza, forwardedMessage)
        return this.handleMessageInternal(forwardedMessage, {
          isCarbonCopy: true,
          isSentCarbon: !!carbonSent,
          ...(forwardedDelay && { delayEl: forwardedDelay }),
        })
      }
      return { handled: true }
    }

    if (!delayEl && !this.replayedStanzas.has(stanza) &&
        (stanza.getChild('received', NS_RECEIPTS) || (isSentCarbon && stanza.getChild('request', NS_RECEIPTS)))) {
      this.burstReceipts.observe(stanza, getBareJid(this.deps.getCurrentJid() ?? ''), isSentCarbon)
    }
    dropUnauthenticatedLegacyExtensions(stanza)
    this.correctionReceipts.observe(stanza)

    // E2EE decrypt hook: if a registered plugin claims one of the stanza's
    // children, decrypt asynchronously, then re-enter this method with the
    // plaintext body in place of the encrypted element. Returning
    // `{ handled: true }` here prevents other modules from also processing
    // the encrypted stanza.
    if (this.tryHandleEncrypted(stanza, context)) {
      return { handled: true }
    }

    // tryHandleEncrypted returned false: no plugin claimed the stanza (or there
    // is no manager). recordUnclaimedEME tags it — a protocol no registered or
    // declared plugin handles (e.g. OMEMO) is unsupported, so the fallback
    // <body> is shown with an "unsupported method" hint; otherwise the payload
    // is stashed for retryPendingDecrypts() once its plugin comes online.
    // The two `!readStashed…` guards make this idempotent across re-entry
    // (carbon copies / second passes through handleMessageInternal).
    const manager = this.deps.getE2EEManager?.()
    if (
      !readStashedEncryptedPayload(stanza) &&
      !readStashedUnsupportedEncryption(stanza) &&
      stanzaHasEMEHint(stanza)
    ) {
      const { peer } = deriveConversationContext(stanza, getBareJid(this.deps.getCurrentJid() ?? ''))
      recordUnclaimedEME(stanza, manager ?? false, { peer, source: 'live',
        entityKind: this.badgeEntityKind(stanza) })
    }

    const from = stanza.attrs.from
    const to = stanza.attrs.to
    let type = stanza.attrs.type || 'chat'
    const hasMucUserElement = !!stanza.getChild('x', NS_MUC_USER)

    if (type === 'error') {
      this.handleErrorMessage(stanza, from)
      return { handled: true }
    }

    // XEP-0280: Ignore messages with <private/> element
    if (stanza.getChild('private', NS_CARBONS)) {
      return { handled: true }
    }

    // XEP-0045 §7.5: a type='chat' message whose `from` is an occupant of a
    // joined room (room@service/nick) is a private message ("whisper"), not a
    // public room message. Detect it BEFORE the muc#user→groupchat
    // reclassification below, which would otherwise surface it publicly.
    const isWhisper = this.isRoomWhisper(stanza)

    if (type === 'chat' && hasMucUserElement && !isWhisper) {
      type = 'groupchat'
    }

    const body = stanza.getChildText('body')
    const bareFrom = from ? getBareJid(from) : undefined
    const bareTo = to ? getBareJid(to) : undefined

    if (!bareFrom) {
      return { handled: false }
    }

    // Whisper sub-features (XEP-0045 §7.5). A whisper carrying <reactions>/<retract>/
    // <replace> is an operation on the EXISTING whisper thread, not a new whisper.
    // A whisper's bareFrom/bareTo is the room JID, so the room-scoped handlers
    // resolve the right conversation when type is forced to 'groupchat' (the wire
    // type is 'chat' only per the private-message convention). Order matters:
    // check operations before the new-body fall-through.
    if (isWhisper) {
      const whisperReactions = parseReactionsSignal(stanza)
      if (whisperReactions) {
        this.handleIncomingReaction(stanza, whisperReactions.el, from!, bareFrom, bareTo, 'groupchat', isSentCarbon, true)
        return { handled: true }
      }

      const whisperRetraction = parseRetractionSignal(stanza)
      if (whisperRetraction?.targetId) {
        // Consume even if it matches no stored message — the body is just the
        // XEP-0428 fallback notice, never shown as a new whisper.
        this.handleIncomingRetraction(
          stanza, whisperRetraction.targetId, from!, bareFrom, bareTo, 'groupchat', isSentCarbon,
          stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id, true,
        )
        return { handled: true }
      }

      const receiveWhisper = (whisper: RoomMessage | null) => {
        if (!whisper) return null
        shareInboundRecovery(stanza, whisper)
        this.deps.emitSDK('room:whisper', {
          roomJid: whisper.roomJid,
          message: whisper,
          incrementUnread: !whisper.isOutgoing,
          incrementMentions: !whisper.isOutgoing,
        })
        this.trackRoomRetrievalIntegration(whisper)
        if (!isSentCarbon) this.deps.emit('message', whisper as unknown as Message)
        return whisper
      }
      const whisperCorrection = parseCorrectionSignal(stanza)
      if (whisperCorrection?.targetId && body) {
        const correctWhisper = () => this.handleIncomingCorrection(
          stanza, whisperCorrection.targetId!, from!, bareFrom, bareTo, body, 'groupchat', isSentCarbon, delayEl,
        )
        const recover = holdInboundRecovery(stanza)
        const pending = this.deps.stores?.room.waitForMessageArrivals?.(bareFrom, recover)
        if (pending) {
          const fallback = this.parseRoomWhisper(stanza, from!, bareFrom, body, isSentCarbon)
          const scope = captureStorageScope()
          const jid = this.deps.getCurrentJid()
          const manager = this.deps.getE2EEManager?.()
          void pending.then(current => {
            if (!current || !scope.isCurrent() || jid !== this.deps.getCurrentJid() || manager !== this.deps.getE2EEManager?.()) return
            if (!correctWhisper()) receiveWhisper(fallback)
            recover?.()
          })
          return { handled: true }
        }
        const handled = correctWhisper()
        recover?.()
        if (handled) return { handled: true }
      }

      // Genuine new whisper (body or media), or a correction that matched no stored
      // message (e.g. evicted) — show the (corrected) text as a whisper.
      if (body || stanza.getChild('x', NS_OOB)) {
        return { handled: true, message: receiveWhisper(this.parseRoomWhisper(stanza, from!, bareFrom, body || '', isSentCarbon)) }
      }
      // Bodyless whisper (e.g. a stray chat-state): claim and drop.
      return { handled: true }
    }

    // Note: PubSub events are now handled by the PubSub module

    // MUC Invitations
    if (this.handleMucInvitation(stanza, bareFrom)) {
      return { handled: true }
    }

    // Chat States
    if (!isCarbonCopy) {
      this.handleChatState(stanza, from, bareFrom, bareTo, type)
    }

    // Reactions
    const reactions = parseReactionsSignal(stanza)
    if (reactions) {
      this.handleIncomingReaction(stanza, reactions.el, from, bareFrom, bareTo, type, isSentCarbon)
      // Always treat reaction stanzas as handled — any body is fallback for legacy clients
      // (some clients may not include <fallback for="urn:xmpp:reactions:0"> indication)
      return { handled: true }
    }

    const moderation = parseModerationSignal(stanza)
    if (moderation) {
      if (type === 'groupchat' && !getResource(from)) {
        const updates = { isRetracted: true, retractedAt: new Date(), ...moderation.moderation }
        shareInboundRecovery(stanza, updates)
        this.deps.emitSDK('room:message-updated', { roomJid: from, messageId: moderation.targetId, updates })
      }
      return { handled: true }
    }

    const applyToEl = stanza.getChild('apply-to', NS_FASTEN)
    if (applyToEl) {
      this.handleFastening(stanza, applyToEl, bareFrom, bareTo, type, isSentCarbon)
      return { handled: true }
    }

    // Corrections
    const correction = parseCorrectionSignal(stanza)
    if (correction?.targetId && body) {
      const handled = this.handleIncomingCorrection(
        stanza,
        correction.targetId,
        from,
        bareFrom,
        bareTo,
        body,
        type,
        isSentCarbon,
        delayEl,
        () => {
          const message = type === 'groupchat'
            ? this.processRoomMessage(stanza, from, bareFrom, body, isCarbonCopy, isSentCarbon)
            : this.processChatMessage(stanza, from, bareFrom, bareTo, body, isCarbonCopy, isSentCarbon, delayEl)
          if (message && !isSentCarbon) this.deps.emit('message', message as Message)
        },
      )
      if (handled) return { handled: true }
    }

    const retraction = parseRetractionSignal(stanza)
    if (retraction?.targetId) {
      this.handleIncomingRetraction(
        stanza,
        retraction.targetId,
        from,
        bareFrom,
        bareTo,
        type,
        isSentCarbon,
        stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id
      )
      // Claimed either way: the body is only the XEP-0428 fallback notice for
      // clients without XEP-0424 support, never a message. An unresolved target
      // is deferred inside handleIncomingRetraction, not dropped.
      return { handled: true }
    }

    // Easter eggs
    const easterEggEl = stanza.getChild('easter-egg', NS_EASTER_EGG)
    if (easterEggEl) {
      const animation = easterEggEl.attrs.animation
      if (animation) {
        // SDK event only - binding calls store.triggerAnimation
        if (type === 'groupchat') {
          this.deps.emitSDK('room:animation', { roomJid: bareFrom, animation, senderNick: getResource(from ?? '') ?? '' })
        } else {
          this.deps.emitSDK('chat:animation', { conversationId: bareFrom, animation, senderJid: bareFrom })
        }
      }
      return { handled: true }
    }

    // MUC Subject changes
    const subjectEl = stanza.getChild('subject')
    if (type === 'groupchat' && subjectEl) {
      const subject = subjectEl.getText() || ''
      // SDK event only - binding calls store.updateRoom
      this.deps.emitSDK('room:subject', { roomJid: bareFrom, subject })
      if (!body) return { handled: true }
    }

    // A poll's fallback or a forwarded copy can leave no outer body.
    if (hasPostPayload(stanza, body) || (type !== 'groupchat' && parseForwardedCopy(stanza))) {
      let message: Message | RoomMessage | null
      if (type === 'groupchat') {
        message = this.processRoomMessage(stanza, from, bareFrom, body || '', isCarbonCopy, isSentCarbon)
      } else {
        message = this.processChatMessage(stanza, from, bareFrom, bareTo, body || '', isCarbonCopy, isSentCarbon, delayEl)
      }

      if (message) {
        if (!isSentCarbon) {
          this.deps.emit('message', message as Message)
        }
        return { handled: true, message }
      }
    }

    return { handled: false }
  }

  private isRoomWhisper(stanza: Element): boolean {
    const from = stanza.attrs.from
    return (stanza.attrs.type || 'chat') === 'chat' && !!from && !!getResource(from)
      && this.deps.stores?.room?.getRoom(getBareJid(from))?.joined === true
  }

  private badgeEntityKind(stanza: Element): 'chat' | 'room' {
    const type = stanza.attrs.type || 'chat'
    return type === 'groupchat' || (type === 'chat' &&
      (this.isRoomWhisper(stanza) || !!stanza.getChild('x', NS_MUC_USER))) ? 'room' : 'chat'
  }

  /**
   * Look for an E2EE-plugin-claimed element in this stanza. If found, kick
   * off the async decrypt-and-reprocess flow and return true. Returns false
   * if no manager is available, no plugin claims a child, or the stanza
   * has already been decrypted in a previous pass (guarded by a marker).
   *
   * The actual decrypt step lives in {@link decryptStanzaInPlace} and is
   * shared with the MAM module so archived encrypted messages go through
   * the exact same pipeline.
   */
  private tryHandleEncrypted(
    stanza: Element,
    context: MessageEnvelopeContext,
  ): boolean {
    const manager = this.deps.getE2EEManager?.()
    if (!manager || !stanzaHasE2EEClaim(stanza, manager)) {
      if (isRoomOmemo(stanza) && this.deps.requiresRoomOmemo) {
        const room = getBareJid(stanza.attrs.from ?? '')
        this.deps.flushRoomOccupants?.(room)
        deferRoomOmemo(stanza, room, 'live', { roomStore: this.deps.stores?.room, historicalDelivery: !!context.delayEl }, manager)
      }
      return false
    }
    const pending = this.decryptAndReprocess(manager, stanza, context)
    this.liveDecrypts.add(pending)
    const settle = () => { this.liveDecrypts.delete(pending) }
    pending.then(settle, settle)
    return true
  }

  /**
   * Resolves once every live decrypt started before this call, and any
   * started while waiting, has ended (successfully or not).
   *
   * @internal
   */
  async whenLiveDecryptsSettled(): Promise<void> {
    while (this.liveDecrypts.size > 0) {
      await Promise.allSettled([...this.liveDecrypts])
    }
  }

  private async decryptAndReprocess(
    manager: E2EEManager,
    stanza: Element,
    context: MessageEnvelopeContext,
  ): Promise<void> {
    // Single helper covers every live shape (regular received, received
    // carbon, sent carbon): if `from` is our bare JID, the peer is the
    // recipient (`to`) and the plugin is told this is one of our own
    // outgoing messages being delivered back to us. Same rule MAM
    // applies on its archive entries — keeping the two paths aligned
    // through one function is what guards against the original bug.
    const scope = captureStorageScope()
    const jid = this.deps.getCurrentJid()
    const ownBareJid = getBareJid(jid ?? '')
    const { peer, isSelfOutgoing } = deriveConversationContext(stanza, ownBareJid)
    // Delayed replay has a known target now. Ordinary live traffic never starts
    // a retrieval indicator, and the global ping/decrypt deadline cannot end it.
    const delayed = context.delayEl || stanza.getChild('delay', NS_DELAY)
      || this.replayedStanzas.has(stanza) || this.deps.stores?.connection?.isReceivingReplay?.()
    const room = stanza.attrs.type === 'groupchat' || !!this.deps.stores?.room?.getRoom(peer)
    const endUpdate = delayed && peer
      ? this.deps.stores?.connection?.beginUpdate?.(room ? [`room:${peer}`, 'rooms'] : [`chat:${peer}`, 'messages'])
      : undefined
    const presenceHidden = isPresenceHiddenFrom({ peer, isSelfOutgoing }, ownBareJid, this.deps.stores?.roster)
    const finish = this.correctionReceipts.begin(stanza)
    const recover = holdInboundRecovery(stanza)
    try {
      const current = () => scope.isCurrent() && jid === this.deps.getCurrentJid() && manager === this.deps.getE2EEManager?.()
      const nick = getResource(stanza.attrs.from ?? '')
      if (isRoomOmemo(stanza) && manager.roomOmemo) this.deps.flushRoomOccupants?.(peer)
      await decryptStanzaInPlace(stanza, manager, peer, 'live', {
        roomStore: this.deps.stores?.room,
        isSelfOutgoing, historicalDelivery: !!delayed, presenceHidden, entityKind: this.badgeEntityKind(stanza),
        canRepairDirectSession: () => current() &&
          !isPresenceHiddenFrom({ peer, isSelfOutgoing }, ownBareJid, this.deps.stores?.roster),
        canRepairRoomSession: author => {
          const joined = this.deps.stores?.room.getRoom(peer)
          return current() && !!joined?.joined && !!nick && getBareJid(joined.occupants.get(nick)?.jid ?? '') === author &&
            !isPresenceHiddenFrom({ peer: author, isSelfOutgoing: false }, ownBareJid, this.deps.stores?.roster)
        },
      })
      if (!current()) return
      this.handleMessageInternal(stanza, context)
      if (room && delayed) await this.deps.stores?.room.waitForMessageArrivals?.(peer)
      recover?.()
    } finally {
      endUpdate?.()
      finish()
    }
  }

  /**
   * Wrap an outbound 1:1 chat stanza with E2EE if a plugin can encrypt to
   * `recipient`. Mutates `children` in place: the existing `<body>` (if any)
   * is replaced with the plugin-supplied fallback string, and the encrypted
   * element + EME (XEP-0380) + MAM `<store>` hint (XEP-0334) are appended.
   *
   * Keep the transient authorization check separate from the security context
   * that is persisted with the local echo. Plaintext has neither.
   *
   * Strict-mode contract: when a manager exists but no plugin can reach the
   * peer, throws {@link E2EEEncryptionRequiredError} instead of silently
   * letting the caller send plaintext. The UI is the only layer that can
   * legitimately decide to retry or to send unencrypted as a one-off, so
   * the error has to surface there. Other failures (probe errors, plugin
   * exceptions) are logged and treated as permissive — the caller's stanza
   * goes out as built.
   *
   * Centralizing this here is a security-critical invariant: every chat-like
   * outbound path (send, resend, correction, reaction reply-fallback) must
   * route through one helper, otherwise a code path can build cleartext
   * children and reach the wire without the E2EE rewrite. Adding a new
   * outgoing chat-like primitive? Call this helper before `sendStanza`.
   */
  /**
   * Wire-format URL for an encrypted file attachment: `aesgcm://…#IV+Key`.
   * Returns the attachment's plain HTTPS URL when `encryption` is absent.
   * Used for both the main OOB `<url/>` and the thumbnail `uri` attribute —
   * both live inside `<payload/>` when E2EE is active, so the key stays
   * protected end-to-end.
   */
  private attachmentWireUrl(
    httpsUrl: string,
    encryption: FileAttachment['encryption'] | undefined,
  ): string {
    if (!encryption) return httpsUrl
    return buildAesgcmUri({ httpsUrl, key: encryption.key, iv: encryption.iv })
  }

  private async applyE2EEToOutboundChat(
    recipient: string,
    plaintextBody: string,
    children: Element[],
    protectedChildKeys?: ReadonlySet<string>,
    options?: E2EEOutboundOptions,
  ): Promise<PreparedChat | undefined> {
    const manager = this.deps.getE2EEManager?.()
    if (!manager) {
      this.deps.assertPlaintextWithoutE2EE?.(recipient)
      return undefined
    }

    try {
      // Build the payload envelope: a `<payload xmlns='jabber:client'>`
      // carrying `<body/>` plus any stanza extensions the caller opted into
      // (via `protectedChildKeys`, each key formatted as "name|xmlns"). The
      // serialized form is the plaintext the plugin encrypts — wire format
      // is a minimal XEP-0373 payload subset per the XEP-0420 §9-aligned
      // policy (see docs/ENCRYPTION.md).
      //
      // Elements that MUST stay at stanza root (XEP-0334 hints, XEP-0359
      // stanza ids, routing) are NOT in `protectedChildKeys`: only keys in
      // that set move into the envelope. Unknown/new elements stay outside
      // by default — fail-safe for server-processed extensions.
      //
      // We compute which children would move but DON'T splice yet: if
      // encryption ends up not happening (no manager match, plugin error,
      // permissive policy) we want the outgoing stanza to look exactly
      // like the plaintext path would have built. Only commit the splice
      // after a successful encrypt.
      const encryptBody = options?.encryptBody ?? true
      const protectedChildren: Element[] = encryptBody ? [xml('body', {}, plaintextBody)] : []
      const protectedIndices: number[] = []
      if (protectedChildKeys && protectedChildKeys.size > 0) {
        for (let i = 0; i < children.length; i++) {
          const c = children[i]
          if (typeof c === 'string') continue
          const el = c as Element
          const key = `${el.name}|${el.attrs?.xmlns ?? ''}`
          const keyForFallback = el.name === 'fallback' ? `${key}|${el.attrs?.for ?? ''}` : key
          if (protectedChildKeys.has(key) || protectedChildKeys.has(keyForFallback)) {
            protectedChildren.push(el)
            protectedIndices.push(i)
          }
        }
      }
      // Body-less callers must contribute at least one protected child; an
      // empty envelope would encrypt nothing. Treat as "no encryption" so the
      // caller's plaintext stanza is sent untouched.
      if (protectedChildren.length === 0) {
        await manager.assertPlaintextPermitted({ kind: 'direct', peer: recipient })
        return undefined
      }
      const plaintext = serializePayloadEnvelope(protectedChildren)

      const session = this.captureQuery()
      const result = await manager.encryptOutbound(
        { kind: 'direct', peer: recipient },
        new TextEncoder().encode(plaintext),
        options?.caption ? { attachmentCaption: options.caption.text } : undefined,
      )
      if (result) {
        // Commit: remove the now-encrypted children from the stanza root,
        // walking in reverse so earlier indices stay valid.
        for (let i = protectedIndices.length - 1; i >= 0; i--) {
          children.splice(protectedIndices[i], 1)
        }
        // Remove <fallback for="NS_OOB"> (and any other fallback whose feature
        // just moved into the encrypted payload). Leaving them would let the
        // XMPP server infer that an attachment was sent — the `for` attribute
        // names the feature namespace, which is now confidential.
        if (protectedIndices.length > 0 && protectedChildKeys) {
          const protectedNamespaces = new Set(
            [...protectedChildKeys].filter(key => key.split('|').length === 2)
              .map(key => key.split('|')[1]).filter(ns => ns.length > 0),
          )
          for (let i = children.length - 1; i >= 0; i--) {
            const c = children[i]
            if (typeof c === 'string') continue
            const el = c as Element
            if (
              el.name === 'fallback' &&
              el.attrs?.xmlns === NS_FALLBACK &&
              protectedNamespaces.has(el.attrs?.for)
            ) {
              children.splice(i, 1)
            }
          }
        }
        if (result.payload.separateCaption) {
          if (!options?.caption || result.payload.separateCaption.protocolId !== result.payload.protocolId) {
            throw new E2EEEncryptionRequiredError({ kind: 'direct', peer: recipient })
          }
          options.caption.followup = []
          appendEncryptedPayload(options.caption.followup, result.payload.separateCaption)
        }
        const correction = protectedChildren.find(child => child.is('replace', NS_CORRECTION))
        if (correction && result.payload.needsOuterCorrection) children.push(correction)
        appendEncryptedPayload(children, result.payload, options)
        return {
          assertCurrent: () => {
            if (!session.isCurrent()) throw new DOMException('Encrypted send cancelled', 'AbortError')
            result.assertCurrent()
          },
          securityContext: {
            protocolId: result.plugin.descriptor.id,
            trust: 'verified',
            ...(result.payload.cleartextSignalsFrom && { cleartextSignalsFrom: result.payload.cleartextSignalsFrom }),
          },
        }
      }
      // No plugin matched — delegate the policy decision to the manager so
      // all rules (strict mode, verified-peer, forced-plaintext override)
      // live in one place.
      await manager.assertPlaintextPermitted({ kind: 'direct', peer: recipient })
    } catch (err) {
      if (err instanceof E2EEEncryptionRequiredError) throw err
      // A plugin was selected (selectStrategy returned non-null) and a
      // mid-flight failure occurred (openConversation, encrypt, or similar
      // — all run inside encryptOutbound and surface here). This is
      // NOT a policy question: encryption was expected for this peer, so we
      // must never silently downgrade to plaintext — a contact's keys waiting
      // for a decision or all refused, key-locked and own-key-conflict all
      // surface here, and leaking the body at the
      // exact moment tampering is suspected is the worst outcome. Re-throw so
      // the UI can prompt to unlock / verify / resolve. A forced-plaintext
      // conversation selects no plugin and never reaches this catch.
      logWarn(
        `E2EE encrypt failed for ${recipient}, blocking plaintext send: ${err instanceof Error ? err.message : String(err)}`,
      )
      throw err
    }
    return undefined
  }

  /** Recheck after transport preflight, before any receipt or write side effect. */
  private sendPreparedChat(stanza: Element, prepared?: PreparedChat, beforeWrite?: () => void): Promise<void> {
    if (!prepared) return beforeWrite ? this.deps.sendStanza(stanza, beforeWrite) : this.deps.sendStanza(stanza)
    prepared.assertCurrent()
    return this.deps.sendStanza(stanza, () => {
      prepared.assertCurrent()
      beforeWrite?.()
    })
  }

  /**
   * Privacy guard (E2EE): a XEP-0461 reply quote is built from the *displayed*
   * body of the message being replied to. If that source message arrived
   * encrypted, its body is decrypted plaintext, and the outgoing `<body/>`
   * now carries that plaintext as a `> … wrote:` quote.
   *
   * On the ENCRYPTED send path the quote rode safely inside the `<payload/>`
   * (the outer body was replaced with a generic fallback by
   * {@link applyE2EEToOutboundChat}). On the CLEARTEXT path it would leak the
   * original message on the wire, in server MAM, and via carbons. This strips
   * the quote block out of the outer body and removes the reply fallback
   * marker, while keeping the `<reply/>` reference so threading still works.
   *
   * `fallbackEnd` is the length of the leading quote block in `fullBody`
   * (`[0, fallbackEnd)`). OOB fallback offsets, if present, shift left by the
   * same amount so a supporting client still hides the correct URL region.
   */
  private stripEncryptedReplyQuoteFromCleartext(
    children: Element[],
    ctx: {
      fullBody: string
      fallbackEnd: number
      hasAttachment: boolean
      oobFallbackStart: number
      oobFallbackEnd: number
    },
  ): void {
    const { fullBody, fallbackEnd, hasAttachment, oobFallbackStart, oobFallbackEnd } = ctx
    if (fallbackEnd <= 0) return

    const strippedBody = fullBody.slice(fallbackEnd)
    const bodyIdx = children.findIndex(
      (c): c is Element => typeof c !== 'string' && (c as Element).name === 'body',
    )
    if (bodyIdx >= 0) children[bodyIdx] = xml('body', {}, strippedBody)
    const removedCodePoints = toCodePointOffset(fullBody, fallbackEnd)
    for (const child of children) {
      if (child.name !== 'reference' || child.attrs.xmlns !== NS_REFERENCE) continue
      for (const attribute of ['begin', 'end']) {
        if (child.attrs[attribute] !== undefined) child.attrs[attribute] = String(Number(child.attrs[attribute]) - removedCodePoints)
      }
    }
    // The forward marker is in the same frame as the references: move it with them.
    for (const child of children) {
      if (child.name !== 'fallback' || (child.attrs.for !== NS_FORWARD_QUOTE && child.attrs.for !== NS_FORWARD)) continue
      const range = child.getChild('body', NS_FALLBACK)
      if (!range) continue
      for (const attribute of ['start', 'end']) {
        if (range.attrs[attribute] !== undefined) range.attrs[attribute] = String(Number(range.attrs[attribute]) - removedCodePoints)
      }
    }

    const replyFallbackIdx = children.findIndex(
      (c) =>
        typeof c !== 'string' &&
        (c as Element).name === 'fallback' &&
        (c as Element).attrs?.for === NS_REPLY,
    )
    if (replyFallbackIdx >= 0) children.splice(replyFallbackIdx, 1)

    if (hasAttachment) {
      const oobFallbackIdx = children.findIndex(
        (c) =>
          typeof c !== 'string' &&
          (c as Element).name === 'fallback' &&
          (c as Element).attrs?.for === NS_OOB,
      )
      if (oobFallbackIdx >= 0) {
        children[oobFallbackIdx] = xml(
          'fallback',
          { xmlns: NS_FALLBACK, for: NS_OOB },
          xml('body', {
            start: String(toCodePointOffset(strippedBody, oobFallbackStart - fallbackEnd)),
            end: String(toCodePointOffset(strippedBody, oobFallbackEnd - fallbackEnd)),
          }),
        )
      }
    }
  }

  /**
   * Keys of stanza extension children that should ride inside the OpenPGP
   * `<payload/>` when E2EE is on, per the XEP-0420 §9-aligned policy
   * documented in docs/ENCRYPTION.md. Each key is `"<name>|<xmlns>"` so
   * element names ambiguous across namespaces (like `<x/>`) resolve
   * precisely. Kept as a tight allowlist so new extensions default to
   * "outside the envelope" until explicitly added — fail-safe for
   * server-processed elements (XEP-0334 hints, XEP-0359 stanza ids).
   *
   * Current scope: XEP-0066 OOB + XEP-0446 file-metadata — both of which
   * carry file URL / filename / size / mimetype that would otherwise leak
   * to the XMPP server. This set is only for extensions that ride alongside
   * a message body. Standalone signal stanzas are encrypted by their own
   * send methods via their own key sets (E2EE_REACTION_KEYS,
   * E2EE_RETRACT_KEYS, E2EE_FASTEN_KEYS, E2EE_EASTER_EGG_KEYS). Chat states (XEP-0085) remain
   * plaintext by explicit product decision (see docs/ENCRYPTION.md).
   */
  private static readonly E2EE_PROTECTED_CHILD_KEYS: ReadonlySet<string> =
    new Set([
      `x|${NS_OOB}`, `file|${NS_FILE_METADATA}`, `reference|${NS_REFERENCE}`,
      // A forward's quote and link ride in the payload, so the marker that tells a
      // reader to hide them must travel with them. Keyed by `for` so reply and OOB
      // fallbacks keep their current handling.
      `fallback|${NS_FALLBACK}|${NS_FORWARD_QUOTE}`,
      // The same for the marker of a structured copy: it names the text the copy replaces.
      `fallback|${NS_FALLBACK}|${NS_FORWARD}`,
      // A standalone forwarded copy holds the forwarded text, so it rides in the payload too.
      `forwarded|${NS_FORWARD}`,
    ])

  /** An edit carries what a message does, plus the XEP-0308 marker naming the message it replaces. */
  private static readonly E2EE_CORRECTION_KEYS: ReadonlySet<string> = new Set([
    ...Chat.E2EE_PROTECTED_CHILD_KEYS,
    `replace|${NS_CORRECTION}`,
  ])

  /** XEP-0444 reactions ride inside the envelope; the reacted-to id rides with them. */
  private static readonly E2EE_REACTION_KEYS: ReadonlySet<string> = new Set([
    `reactions|${NS_REACTIONS}`,
  ])

  /** XEP-0424 retract element rides inside the envelope; the retracted id rides with it. */
  private static readonly E2EE_RETRACT_KEYS: ReadonlySet<string> = new Set([
    `retract|${NS_RETRACT}`,
  ])

  /** XEP-0422 OGP fastening rides inside the envelope (hides url/title/description/image). */
  private static readonly E2EE_FASTEN_KEYS: ReadonlySet<string> = new Set([
    `apply-to|${NS_FASTEN}`,
  ])

  /** Fluux easter-egg animation rides inside the envelope. */
  private static readonly E2EE_EASTER_EGG_KEYS: ReadonlySet<string> = new Set([
    `easter-egg|${NS_EASTER_EGG}`,
  ])

  // --- Chat Methods (Outgoing) ---

  private readonly desktopSends = new Map<string, Promise<void>>()

  /**
   * Send a message to a user or room.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param body - Message text content
   * @param options - Reply, mentions and attachment. See {@link SendMessageOptions}.
   * @returns The message ID
   * @throws When the replied-to room message is a whisper, which only the private room route may
   * answer, or does not say whether it is one
   *
   * @example Simple message
   * ```typescript
   * const msgId = await client.messages.sendMessage('user@example.com', 'Hello!')
   * ```
   *
   * @example Message with attachment
   * ```typescript
   * const msgId = await client.messages.sendMessage('user@example.com', 'Check this out', {
   *   attachment: {
   *     url: 'https://example.com/file.pdf',
   *     name: 'document.pdf',
   *     size: 12345,
   *     mediaType: 'application/pdf'
   *   }
   * })
   * ```
   */
  async sendMessage(to: string, body: string, options?: SendMessageOptions): Promise<string> {
    if (options?.requireOmemoRoom || this.isOmemoRoom(to)) {
      if (options?.attachment || options?.replyTo || options?.forwarded || options?.references?.length) {
        throw new E2EEEncryptionRequiredError(this.roomTarget(to))
      }
      return this.sendRoomText(to, body, generateUUID(), options?.onSent)
    }
    if (options?.attachment || options?.replyTo || options?.forwarded || options?.references?.length) {
      return this.sendChatMessage(to, body, options)
    }
    return this.queueDesktopText(to, check => this.sendChatMessage(to, body, options, undefined, check))
  }

  private notifySent(onSent: SendMessageOptions['onSent'], encrypted: boolean): void {
    // The stanza has left: a failing observer must not make the send look retryable. A void
    // callback may still be async, and the log sink may throw, so neither is awaited or trusted.
    const reportObserverFailure = (err: unknown) => {
      try {
        logWarn(`onSent observer failed after the message was written: ${err instanceof Error ? err.message : String(err)}`)
      } catch { /* diagnostics must not reject a written send */ }
    }
    try {
      const pending: unknown = onSent?.({ encrypted })
      Promise.resolve(pending).catch(reportObserverFailure)
    } catch (err) {
      reportObserverFailure(err)
    }
  }

  private readonly roomWrites = new Map<string, Promise<string>>()

  private roomTarget(to: string) {
    return { kind: 'muc' as const, room: getBareJid(to), participants: [] }
  }

  /**
   * The one outgoing room row a correction names. It is looked up by the strongest identity the
   * selected row carries, since rows can share a client id, and a client id is qualified by the
   * sender the row was sent under (the selected row's, else our current nickname). The row must be
   * ours, carry that archive or origin id itself, and agree with every other identity the selected
   * row carries. Only such a row on screen is taken without a cache read; a bare client id, or a
   * row that left the window, is resolved against the saved rows too. Undefined when no single row
   * qualifies, or when the id other clients find it by also names another row of ours.
   */
  private async roomCorrectionOriginal(to: string, reference: string, selected?: Partial<RoomMessage>): Promise<RoomMessage | undefined> {
    const room = getBareJid(to)
    const nickname = this.deps.stores?.room.getRoom(room)?.nickname
    const from = selected?.from ?? (nickname ? `${room}/${nickname}` : '')
    if (!from) return undefined
    const strongest = (row: Partial<RoomMessage> & { id: string }) => messageReferences(row, 'archive-first')[0]
    const resident = this.deps.stores?.room.getAllRoomMessages?.()?.find(entry => entry.jid === room)?.messages ?? []
    const onScreen = (ref: string, sender: string) => selectRoomReference(resolveMessageReference(resident, ref, 'archive-first'), sender, true)
    const lookUp = this.deps.stores?.room.getMessageByReference
    const saved = async (ref: string, sender: string) => await lookUp?.(room, ref, [], sender) ?? undefined
    const key = strongest({ ...selected, id: reference })
    // A lookup falls back to weaker tiers, so a selected archive id can match another row's client id.
    const tier = selected?.stanzaId ? 'stanzaId' as const : selected?.originId ? 'originId' as const : undefined
    const shown = tier ? onScreen(key, from) : undefined
    const row = tier && shown?.[tier] === key ? shown : await saved(key, from)
    const agrees = (field: 'occupantId' | 'originId' | 'stanzaId') => !selected?.[field] || !row?.[field] || selected[field] === row[field]
    if (!row?.isOutgoing || tier && row[tier] !== key || !agrees('occupantId') || !agrees('originId') || !agrees('stanzaId')) return undefined
    // Other clients find the original by the id its sender gave it (XEP-0308), some by its client id
    // and some by its archive id first, so the wire id must resolve to this row at its strongest tier
    // and no other row of ours may carry it as an origin or client id. Every row of ours counts,
    // whoever it went to: a whisper's member also reads the room.
    const wire = senderReference(row)
    const actor = { actorJid: row.from, actorOccupantId: row.occupantId }
    const copyOfRow = (other: RoomMessage) => !archiveIdentityConflict(row, other) && sameLogicalMessage(roomScope(room), row, other)
    const othersOf = (rows: readonly RoomMessage[]) => rows.some(other => roomMessageAuthor(other, actor) && !copyOfRow(other))
    if (othersOf(resident.filter(other => other.originId === wire || other.id === wire))) return undefined
    // A lookup stops at the first tier it matches, so the saved rows holding the wire id as an origin
    // or client id are read on their own too.
    const bySenderId = this.deps.stores?.room.getMessagesBySenderId
    const [resolved, sameSenderId] = lookUp && bySenderId
      ? await Promise.all([saved(wire, row.from), bySenderId(room, wire)]).catch(() => [undefined, null] as const)
      : [undefined, null]
    if (sameSenderId === null) {
      // A row on screen is edited without a readable cache; the window is then all that is known.
      const inWindow = row === shown ? onScreen(wire, row.from) : undefined
      return inWindow && copyOfRow(inWindow) ? row : undefined
    }
    return resolved && copyOfRow(resolved) && !othersOf(sameSenderId) ? row : undefined
  }

  private isOmemoRoom(to: string): boolean {
    return this.deps.getE2EEManager?.()?.getPinnedStrategy?.(this.roomTarget(to)) === 'omemo:2' ||
      (this.conversationKind(to) === 'groupchat' && !!this.deps.requiresRoomOmemo?.(getBareJid(to)))
  }

  private async sendRoomText(to: string, body: string, id: string, onSent?: SendMessageOptions['onSent'],
    beforeWrite?: () => void): Promise<string> {
    const target = this.roomTarget(to)
    const blocked = () => new E2EEEncryptionRequiredError(target)
    const manager = this.deps.getE2EEManager?.()
    const plugin = manager?.getPlugin('omemo:2')
    const resolve = this.deps.resolveOmemoRecipients
    if (!body || !id || to !== target.room || !manager?.roomOmemo || !plugin?.prepareOmemoRoomText || !resolve ||
        !this.isOmemoRoom(to) || manager.isForcedPlaintext(target)) throw blocked()
    const session = this.captureQuery()
    const current = () => session.isCurrent() && manager.getPlugin('omemo:2') === plugin &&
      this.isOmemoRoom(to) && !manager.isForcedPlaintext(target)
    const write = async (refresh: boolean): Promise<string> => {
      if (!current()) throw blocked()
      const members = await resolve(to)
      if (!current()) throw blocked()
      if (members.status === 'blocked') {
        if (refresh && members.reason === 'stale') return write(false)
        throw blocked()
      }
      if (members.roomJid !== to || members.account !== manager.getAccountJid()) throw blocked()
      let prepared
      try {
        prepared = await plugin.prepareOmemoRoomText!(members, body)
      } catch (error) {
        const code = (error as { code?: string } | null)?.code
        if (refresh && (!members.isCurrent() || code === 'omemo-room-stale' ||
            code === 'omemo-device-list-changed')) return write(false)
        throw error
      }
      if (!members.isCurrent() || !prepared.isCurrent()) {
        if (refresh) return write(false)
        throw blocked()
      }
      // Never restart a write once it has been handed to the transport.
      const children = [createOriginIdElement(id)]
      appendEncryptedPayload(children, prepared.payload)
      const message = xml('message', { to, type: 'groupchat', id }, ...children)
      let cancelEcho: (() => void) | undefined
      try {
        await this.deps.sendStanza(message, () => {
          beforeWrite?.()
          if (!current() || !members.isCurrent() || !prepared.isCurrent()) throw blocked()
          cancelEcho = rememberRoomSend(manager, message, body, prepared.localDevice)
          rememberQueuedRoomText(message, body)
        })
      } catch (error) {
        cancelEcho?.()
        throw error
      }
      this.notifySent(prepared.onWritten, true)
      this.notifySent(onSent, true)
      return id
    }
    // Reserve the turn before discovery. Each attempt obtains a fresh membership snapshot.
    const start = () => write(true)
    const pending = (this.roomWrites.get(to) ?? Promise.resolve()).then(start, start)
    this.roomWrites.set(to, pending)
    try { return await pending } finally {
      if (this.roomWrites.get(to) === pending) this.roomWrites.delete(to)
    }
  }

  private async queueDesktopText<T>(to: string, write: (check?: () => void) => Promise<T>): Promise<T> {
    const storage = this.deps.getOmemoOutboxStorage?.()
    if (!storage || this.conversationKind(to) !== 'chat') return write()
    const manager = this.deps.getE2EEManager?.()
    const plugin = manager?.getPlugin('omemo:2')
    const peer = getBareJid(to)
    const target = { kind: 'direct', peer } as const
    if (!manager || !plugin || manager.isForcedPlaintext(target)) return write()
    const pin = manager.getPinnedStrategy(target)
    if (pin && pin !== 'omemo:2') return write()

    // Reserve the turn synchronously, before any async discovery or storage
    // work. A later text must not pass one waiting for the keychain.
    const session = this.captureOutboxSession()
    const check = () => {
      session.assertCurrent()
      if (manager.getPlugin('omemo:2') !== plugin || manager.isForcedPlaintext(target) ||
          manager.getPinnedStrategy(target) !== pin) throw new DOMException('Encryption changed', 'AbortError')
    }
    const send = async () => {
      await this.mamModule.pendingTexts.waitForAccess(storage, check)
      return write(check)
    }
    const previous = this.desktopSends.get(peer)
    const result = previous ? previous.then(send) : send()
    const tail = result.then(() => {}, () => {})
    this.desktopSends.set(peer, tail)
    try { return await result } finally {
      if (this.desktopSends.get(peer) === tail) this.desktopSends.delete(peer)
    }
  }

  private async sendChatMessage(
    to: string, body: string, options?: SendMessageOptions, burst?: { id: string; assertCurrent: () => void; previous: Promise<string> },
    desktopCheck?: () => void,
  ): Promise<string> {
    const { replyTo, attachment } = options ?? {}
    const quoted = replyTo?.message
    if (quoted?.type === 'groupchat' && quoted.isPrivate !== false) {
      // A public quote and reply reference would show the room what was said to one occupant, so
      // a room row that does not say it is public is not taken for one.
      throw new Error('Only a room message marked as public can be quoted in a public message')
    }
    const reply = replyTo?.message ? { id: replyTo.message.id, to: replyTo.message.from, stanzaId: replyTo.message.stanzaId } : replyTo
    const references = [...(options?.references ?? [])]
    if (options?.forwarded && this.conversationKind(to) !== 'chat') {
      // A room's support says nothing about every present and future reader: rooms get the quoted copy.
      throw new Error('A forwarded copy can only be sent to a one-to-one chat')
    }
    const forwarded = options?.forwarded ? forwardedCopyFor(options.forwarded) : undefined
    // The marked quote must lie inside the body the caller passed; otherwise nothing is marked.
    const copyFallback = options?.forwarded?.fallback
    const validCopyFallback = copyFallback && copyFallback.begin >= 0 && copyFallback.begin < copyFallback.end && copyFallback.end <= body.length
      ? copyFallback : undefined
    if (forwarded && validCopyFallback) forwarded.fallback = { ...validCopyFallback, text: body.slice(validCopyFallback.begin, validCopyFallback.end) }
    for (const ref of roomMessageLinkReferences(body)) {
      if (!references.some(existing => existing.type === 'data' && existing.uri === ref.uri)) references.push(ref)
    }
    const type = this.conversationKind(to)
    const recipient = type === 'chat' ? getBareJid(to) : to

    let fullBody = body
    let fallbackEnd = 0
    if (quoted) {
      const quotedLines = quoted.body.split('\n').map(line => `> ${line}`).join('\n')
      const fallbackText = `> ${quoteAuthor(quoted, this.deps.stores?.connection.getOwnNickname())} wrote:\n${quotedLines}\n`
      fallbackEnd = fallbackText.length
      fullBody = fallbackText + body
    }

    // XEP-0066/XEP-0428: When sending an attachment, include the URL in the body
    // as fallback for non-supporting clients. Only the URL portion is marked as
    // fallback, so user text is preserved when received.
    let oobFallbackStart = 0
    let oobFallbackEnd = 0
    if (attachment) {
      if (fullBody.length === 0 || fullBody === attachment.url) {
        // No user text, or user explicitly typed the URL - use URL as body
        fullBody = attachment.url
        oobFallbackStart = 0
      } else {
        // User has text - append URL after a newline
        oobFallbackStart = fullBody.length + 1 // +1 for newline
        fullBody = fullBody + '\n' + attachment.url
      }
      oobFallbackEnd = fullBody.length
    }

    const children = [
      xml('body', {}, fullBody),
      xml('active', { xmlns: NS_CHATSTATES })
    ]

    if (reply) {
      // For MUC, prefer stanzaId (server-assigned, stable) for the reply reference
      const replyReferenceId = type === 'groupchat' && reply.stanzaId
        ? reply.stanzaId : this.getMessageReferenceId(to, reply.id, type)
      const replyAttrs: Record<string, string> = { xmlns: NS_REPLY, id: replyReferenceId }
      if (reply.to) replyAttrs.to = reply.to
      children.push(xml('reply', replyAttrs))

      if (quoted) {
        children.push(
          xml('fallback', { xmlns: NS_FALLBACK, for: NS_REPLY },
            xml('body', { start: '0', end: String(toCodePointOffset(fullBody, fallbackEnd)) })
          )
        )
      }
    }

    if (references && references.length > 0) {
      let hasMentionAll = false
      for (const ref of references) {
        // Callers detect mentions in the text the user typed, but a reply
        // prepends a quote block, so the wire body is `fallbackText + body`.
        // Shift into that frame before converting to code points.
        children.push(xml('reference', {
          xmlns: NS_REFERENCE,
          ...(ref.begin !== undefined && ref.end !== undefined ? {
            begin: String(toCodePointOffset(fullBody, fallbackEnd + ref.begin)),
            end: String(toCodePointOffset(fullBody, fallbackEnd + ref.end)),
          } : {}),
          type: ref.type,
          uri: ref.uri,
        }))
        if (ref.type === 'mention' && !ref.uri.includes('/')) hasMentionAll = true
        if (ref.type === 'data' && ref.forwardFallback) children.push(forwardFallbackElement(fullBody, fallbackEnd, ref.forwardFallback))
      }
      if (hasMentionAll) children.push(xml('mention-all', { xmlns: NS_MENTION_ALL }))
    }

    if (attachment) {
      children.push(...attachmentElements(attachment, fullBody, oobFallbackStart, oobFallbackEnd,
        (url, encryption) => this.attachmentWireUrl(url, encryption)))
    }

    if (forwarded && options?.forwarded) {
      children.push(forwardedCopyElement(options.forwarded, { id: options.forwarded.id, stanzaId: options.forwarded.stanzaId, stanzaIdBy: options.forwarded.stanzaIdBy }))
      if (validCopyFallback) children.push(forwardFallbackElement(fullBody, fallbackEnd, validCopyFallback, NS_FORWARD))
    }

    // E2EE hook: for 1:1 recipients, attempt to encrypt and rewrite the
    // outgoing children. Pinned rooms use sendRoomText above. Pass the
    // allowlist so XEP-0066 OOB + XEP-0446 file-metadata move inside the
    // encrypted `<payload/>` when E2EE is active (XEP-0420 §9-aligned
    // policy).
    const caption: E2EEOutboundOptions['caption'] = type === 'chat' && attachment?.encryption &&
      body && body !== attachment.url && !forwarded && !references.length
      ? { text: fullBody.slice(0, oobFallbackStart - 1) } : undefined
    const session = caption && this.captureQuery()
    const outbox = !burst && type === 'chat' && !attachment && !reply && !forwarded && !references.length
      ? this.captureOutboxSession() : undefined
    const prepared =
      type === 'chat'
        ? await this.applyE2EEToOutboundChat(
            recipient,
            fullBody,
            children,
            Chat.E2EE_PROTECTED_CHILD_KEYS,
            { caption },
          )
        : undefined

    const outgoingSecurityContext = prepared?.securityContext

    // Never let a quote decrypted from an encrypted message ride in a
    // cleartext body, whether it goes to a chat or a room. The source's own
    // protection decides, not its kind: a room row can be encrypted too.
    if (!outgoingSecurityContext && quoted && isEncryptedSource(quoted)) {
      this.stripEncryptedReplyQuoteFromCleartext(children, {
        fullBody,
        fallbackEnd,
        hasAttachment: !!attachment,
        oobFallbackStart,
        oobFallbackEnd,
      })
    }

    // Guard: a forward whose source arrived encrypted carries that plaintext in its
    // body and copy; it never leaves unencrypted, whatever made the encryption step skip.
    if (options?.forwarded?.fromEncrypted && !outgoingSecurityContext) {
      throw new E2EEEncryptionRequiredError({ kind: 'direct', peer: recipient })
    }

    // Guard: an encrypted attachment's aesgcm:// OOB URL carries the AES
    // key. If stanza-level E2EE didn't move that element into the payload,
    // the key reaches the server in cleartext — abort rather than leak.
    if (attachment?.encryption && !outgoingSecurityContext) {
      throw new E2EEEncryptionRequiredError({ kind: 'direct', peer: recipient })
    }

    if (burst && !outgoingSecurityContext) {
      throw new E2EEEncryptionRequiredError({ kind: 'direct', peer: recipient })
    }
    const followup = caption?.followup
    // A receiver or sent carbon can timestamp both stanzas in the same millisecond.
    // Direct-chat timelines break that tie by ID, including on cache reload.
    const [id, captionId] = followup ? [generateUUID(), generateUUID()].sort() : [burst?.id ?? generateUUID()]
    children.push(createOriginIdElement(id))
    if (followup && !session?.isCurrent()) throw new DOMException('Attachment send cancelled', 'AbortError')
    const message = xml('message', { to: recipient, type, id }, ...children)
    // Only plain OMEMO text can be restored without losing structured content.
    let stagedAt: Date | undefined
    const guard = outgoingSecurityContext?.protocolId === 'omemo:2' ? desktopCheck ?? outbox?.assertCurrent : undefined
    guard?.()
    if (guard && outbox?.storage && outgoingSecurityContext) {
      stagedAt = await this.mamModule.pendingTexts.stage(recipient, id, body, outgoingSecurityContext, guard)
      guard()
    }
    if (burst) {
      await burst.previous
      burst.assertCurrent()
    }
    await this.sendPreparedChat(message, prepared, burst?.assertCurrent ?? guard)
    this.notifySent(options?.onSent, !!outgoingSecurityContext)
    if (followup && !session?.isAccountCurrent()) return id

    if (type === 'chat') {
      // SDK events only - bindings call store methods
      this.deps.emitSDK('chat:typing', { conversationId: to, jid: to, isTyping: false })
      const message: Message = {
        type: 'chat',
        id,
        stanzaId: undefined,
        originId: id,
        conversationId: to,
        from: this.deps.getCurrentJid()!,
        // Store user's original text (empty if they only sent a file with no caption)
        // The URL in fullBody is fallback for non-OOB clients, not the user's message
        body: followup || body === attachment?.url ? '' : body,
        timestamp: stagedAt ?? new Date(),
        isOutgoing: true,
        ...(references.length && { references }),
        ...(forwarded && { forwarded }),
        ...(reply && { replyTo: { id: reply.id, to: reply.to } }),
        ...(attachment && { attachment }),
        ...(outgoingSecurityContext && { securityContext: outgoingSecurityContext }),
      }
      this.deps.emitSDK('chat:message', { message, isLiveArrival: true })
      if (followup && session?.isAccountCurrent()) {
        const captionMessage: Message = {
          type: 'chat', id: captionId, originId: captionId, stanzaId: undefined, conversationId: to, from: message.from,
          body, isOutgoing: true, securityContext: outgoingSecurityContext,
          // Equal timestamps let the random message IDs decide display order.
          timestamp: new Date(Math.max(Date.now(), message.timestamp.getTime() + 1)),
        }
        try {
          if (!session.isCurrent()) throw new DOMException('Caption send cancelled', 'AbortError')
          await this.sendPreparedChat(xml('message', { to: recipient, type, id: captionId }, createOriginIdElement(captionId), ...followup), prepared)
        } catch {
          // The file already left. Retrying the whole draft would send the file twice.
          captionMessage.deliveryError = UNCONFIRMED_DELIVERY_ERROR
        }
        if (session.isAccountCurrent()) this.deps.emitSDK('chat:message', { message: captionMessage, isLiveArrival: true })
      }
    }

    return id
  }


  /**
   * Forward a message to a one-to-one chat or a room.
   *
   * The sent body is the comment, a quote of the source under the name its author published, and
   * the room link when given; the quote and link are marked as XEP-0428 fallback. A one-to-one
   * chat also gets a structured copy (XEP-0297) the quote stands in for; a room gets the quote
   * alone. A source that cannot be read, or has nothing to quote, goes out as the link only, and
   * an unreadable source's file is not sent.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param source - The message being forwarded
   * @param options - Comment, room link and file. See {@link ForwardMessageOptions}.
   * @returns The message ID
   * @throws For a whisper, a room message that does not say it is public or a failed message, when there is neither a quote nor a link, and when
   * the quote or file of content that arrived encrypted would go to a room or leave unencrypted
   *
   * @example Forwarding a direct message
   * ```typescript
   * async function forwardToContact(original: Message, recipient: string) {
   *   await client.messages.forwardMessage(recipient, original, { comment: 'See this' })
   * }
   * ```
   */
  async forwardMessage(to: string, source: QuotedMessage, { comment = '', link, attachment }: ForwardMessageOptions = {}): Promise<string> {
    if (source.deliveryError || (source.type === 'groupchat' && source.isPrivate !== false)) {
      throw new Error('A whisper, a room message not marked as public or a failed message cannot be forwarded')
    }
    const file = isReadableSource(source) ? attachment : undefined
    const quote = forwardQuote(source, file, this.deps.stores?.connection.getOwnNickname())
    if (!quote && !link) throw new Error('There is nothing to forward')
    // A chat gets one stanza for every reader, quote and copy together; no device is asked.
    const copied = this.conversationKind(to) === 'chat' ? composeForwardWithCopy(comment, link, quote) : null
    // Only a marked copy makes sendMessage refuse an unencrypted send; a room takes none.
    // A link alone repeats nothing of the source, so it may go anywhere.
    if (forwardRequiresEncryption(source) && !copied && (quote || file)) {
      throw new Error('An encrypted message can only be forwarded into an encrypted chat')
    }
    const { body, references, forwarded } = copied ?? { ...composeForward(comment, link, quote), forwarded: undefined }
    return this.sendMessage(to, body, { references, ...(forwarded && { forwarded }), ...(file && { attachment: file }) })
  }

  /**
   * Resend a previously failed message.
   *
   * Re-creates the message stanza from stored message data and sends it
   * without emitting a new `chat:message` event (the message already
   * exists in the store). The caller should clear the `deliveryError`
   * on the message before calling this.
   *
   * @param to - Recipient bare JID
   * @param body - Message body text
   * @param messageId - The original message ID to reuse
   * @param attachment - Optional file attachment to re-include
   */
  async resendMessage(
    to: string,
    body: string,
    messageId: string,
    attachment?: FileAttachment,
    storedReferences?: MessageReference[],
    storedForwarded?: ForwardedCopy,
    /** The row first went out encrypted: a retry must preserve its protection. */
    wasEncrypted?: boolean,
    beforeWrite?: () => void,
    requestReceipt = false,
  ): Promise<void> {
    if (this.isOmemoRoom(to) || (wasEncrypted && this.conversationKind(to) === 'groupchat')) {
      if (attachment || storedReferences?.length || storedForwarded) throw new E2EEEncryptionRequiredError(this.roomTarget(to))
      await this.sendRoomText(to, body, messageId, undefined, beforeWrite)
      return
    }
    // Before the first await: the caller has just cleared the error, so this record now stands for it.
    const finishRetry = this.deps.beginMessageRetry?.(getBareJid(to), messageId)
    let sent = false
    try {
      const retry = (check?: () => void) => this.sendRetry(to, body, messageId, attachment, storedReferences,
        storedForwarded, wasEncrypted, beforeWrite, requestReceipt, check)
      if (!beforeWrite && wasEncrypted && !attachment && !storedForwarded && !storedReferences?.length) {
        await this.queueDesktopText(to, retry)
      } else await retry()
      sent = true
    } finally {
      finishRetry?.(sent)
    }
    if (wasEncrypted && this.deps.stores?.connection?.getServerInfo?.()?.features?.includes(NS_MAM)) {
      void this.mamModule.confirmArchivedSends(getBareJid(to), messageId).catch(() => {})
    }
  }

  private get burstReceipts() { return this.mamModule.burstReceipts }

  /** Wait for observed burst receipt writes before shutting down the installation. */
  flushDeliveryReceipts(): Promise<void> {
    return this.burstReceipts.flush()
  }
  private readonly recoveringPeers = new Set<string>()

  private outbox(to: string) {
    const peer = getBareJid(to)
    const account = getBareJid(this.deps.getCurrentJid() ?? '')
    const storage = this.deps.getBurstStorage?.()
    if (!account || !peer || !storage) throw new Error('Encrypted outbox storage unavailable')
    const session = this.captureQuery()
    const assertCurrent = () => {
      session.assertCurrent()
      if (storage !== this.deps.getBurstStorage?.()) throw new Error('Outbox storage changed')
    }
    const key = 'fluux/outbox/v1\0' + JSON.stringify([account, peer])
    const load = async (): Promise<Array<{ id: string; body: string }>> => {
      const bytes = await storage.get(key)
      assertCurrent()
      if (!bytes) throw new Error('Missing encrypted outbox')
      let data
      try {
        data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      } catch {
        // Parser diagnostics may contain fragments of private text.
        throw new Error('Invalid encrypted outbox')
      }
      if (data?.account !== account || data.peer !== peer) throw new Error('Invalid outbox scope')
      return orderedTextBatch(data.messages)
    }
    return { peer, account, storage, key, assertCurrent, load }
  }

  /** Requires a sealed backend for persistence. Save a trusted copy on a second installation before recovery. */
  async saveEncryptedOutbox(to: string, rows: readonly { id: string; body: string }[]): Promise<void> {
    await this.stageEncryptedOutbox(to, rows, false)
  }

  /** Save all stable IDs and original bodies before the first encrypted text write. */
  async sendEncryptedBurst(to: string, bodies: readonly string[]): Promise<string[]> {
    return this.stageEncryptedOutbox(to, bodies.map(body => ({ id: generateUUID(), body })), true)
  }

  private async stageEncryptedOutbox(to: string, rows: readonly { id: string; body: string }[], send: boolean) {
    const { peer, account, storage, key, assertCurrent } = this.outbox(to)
    const messages = orderedTextBatch(rows)
    if (this.recoveringPeers.has(peer)) throw new Error('Outbox busy')
    this.recoveringPeers.add(peer)
    try {
      if (await storage.get(key)) throw new Error('Unresolved encrypted outbox')
      assertCurrent()
      await saveOutboxBytes(storage, key, new TextEncoder().encode(JSON.stringify({ account, peer, messages })))
      assertCurrent()
      const ids = messages.map(row => row.id)
      if (!send) return ids
      // Share discovery across the burst. Gate each socket write on its
      // predecessor and keep the lock until even failed sends have settled.
      let previous = Promise.resolve('')
      const pending = messages.map(({ id, body }) => {
        previous = this.sendChatMessage(peer, body, undefined, { id, assertCurrent, previous })
        return previous
      })
      const results = await Promise.allSettled(pending)
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
      return ids
    } finally {
      this.recoveringPeers.delete(peer)
    }
  }

  /** Local text is retry input only. Delivery still requires authoritative reconciliation. */
  async loadEncryptedOutbox(to: string) {
    return this.outbox(to).load()
  }

  /** Retire a resolved batch explicitly, never on a socket write alone. */
  async clearEncryptedOutbox(to: string, firstId: string): Promise<void> {
    const { peer, storage, key, load, assertCurrent } = this.outbox(to)
    if (this.recoveringPeers.has(peer)) throw new Error('Outbox busy')
    this.recoveringPeers.add(peer)
    try {
      if ((await load())[0].id !== firstId) throw new Error('Outbox changed')
      assertCurrent()
      await storage.delete(key)
    } finally {
      this.recoveringPeers.delete(peer)
    }
  }

  /**
   * Explicit recovery for an ordered batch of unconfirmed encrypted text sends.
   * Only use after stream expiry on a server known to archive every outgoing
   * message synchronously. MAM alone cannot guarantee recipient delivery.
   * The caller must keep new sends paused and supply the original account's
   * messages in write order, including the same first ID on every device.
   * Recovery requires exclusive PEP node creation and deletion. An ambiguous
   * archive or unavailable claim leaves retries to the caller.
   *
   * If exactly one non-anchor write may have escaped durable archiving,
   * set recoverArchiveGap on every recovering device, including subsequent checks.
   * Enable requestDeliveryReceipts before the interruption to request XEP-0184
   * on retries. A known gap requires a matching peer receipt observed locally
   * or through validated carbons. Receipts rely on trusted XMPP routing and do
   * not prove decryption. Use unique IDs. Other writes still require synchronous
   * archiving. Evidence survives restart with a persistent OMEMO storage backend.
   *
   * Only enable authoritativeResourceDiscovery on a server that returns
   * every bound and resumable resource and private PEP node title in bare
   * JID disco, and commits all stream writes before removing the resource.
   * Incomplete resource discovery can cause duplicate sends.
   */
  async reconcileEncryptedBurst(
    to: string,
    messages: readonly { id: string; body: string }[],
    options: {
      authoritativeResourceDiscovery?: boolean
      recoverArchiveGap?: boolean
      requestDeliveryReceipts?: boolean
    } = {},
  ) {
    const peer = getBareJid(to)
    const session = this.captureQuery()
    const batch = messages.map(({ id, body }) => ({ id, body }))
    const ids = batch.map(row => row.id)
    if (!peer || !ids.length || ids.some(id => !id) || new Set(ids).size !== ids.length) {
      throw new Error('Expected distinct unconfirmed messages')
    }
    const { requestDeliveryReceipts, recoverArchiveGap } = options
    if (this.recoveringPeers.has(peer)) throw new Error('Recovery already in progress')
    this.recoveringPeers.add(peer)
    try {
      return await withBurstClaim(this.deps, ids[0], session, async check => {
        // Read after acquisition: another device may have advanced the prefix.
        let archived: string[]
        let confirmedId: string | undefined
        if (recoverArchiveGap) {
          const gap = await this.mamModule.archivedBurstGap(peer, ids)
          const own = getBareJid(this.deps.getCurrentJid() ?? '')
          await this.burstReceipts.restore(own)
          if (!this.burstReceipts.confirmed(own, peer, gap.missing)) {
            throw new Error('Unconfirmed recovery archive gap')
          }
          if (ids.slice(gap.archived.length + 1).some(id => this.burstReceipts.requested(own, peer, id))) {
            throw new Error('Multiple unarchived recovery writes')
          }
          archived = gap.archived
          confirmedId = gap.missing
        } else {
          archived = ids.slice(0, await this.mamModule.archivedBurstPrefix(peer, ids))
        }
        const remaining = batch.slice(archived.length + (confirmedId ? 1 : 0))
        for (const { id, body } of remaining) {
          check()
          await this.resendMessage(peer, body, id, undefined, undefined, undefined, true, check, requestDeliveryReceipts)
        }
        return {
          archived, retried: remaining.map(row => row.id),
          ...(confirmedId ? { confirmed: [confirmedId] } : {}),
        }
      }, options.authoritativeResourceDiscovery)
    } finally {
      this.recoveringPeers.delete(peer)
    }
  }

  private async sendRetry(
    to: string,
    body: string,
    messageId: string,
    attachment?: FileAttachment,
    storedReferences?: MessageReference[],
    storedForwarded?: ForwardedCopy,
    wasEncrypted?: boolean,
    beforeWrite?: () => void,
    requestReceipt = false,
    desktopCheck?: () => void,
  ): Promise<void> {
    const recipient = getBareJid(to)

    let fullBody = body
    // Reconstruct OOB fallback if attachment present
    let oobFallbackStart = 0
    let oobFallbackEnd = 0
    if (attachment) {
      if (fullBody.length === 0 || fullBody === attachment.url) {
        fullBody = attachment.url
        oobFallbackStart = 0
      } else {
        oobFallbackStart = fullBody.length + 1
        fullBody = fullBody + '\n' + attachment.url
      }
      oobFallbackEnd = fullBody.length
    }

    const children = [
      xml('body', {}, fullBody),
      xml('active', { xmlns: NS_CHATSTATES })
    ]

    // The stored forward marker survives a retry, so a reader still hides the quote only when it can show the source.
    const resendReferences = roomMessageLinkReferences(body).map(ref => {
      const stored = storedReferences?.find(item => item.type === 'data' && item.uri === ref.uri && item.begin === ref.begin)
      return stored?.type === 'data' && stored.forwardFallback ? { ...ref, forwardFallback: stored.forwardFallback } : ref
    })
    for (const ref of resendReferences) {
      children.push(xml('reference', { xmlns: NS_REFERENCE, type: ref.type, uri: ref.uri,
        begin: String(toCodePointOffset(fullBody, ref.begin!)), end: String(toCodePointOffset(fullBody, ref.end!)) }))
      if (ref.forwardFallback) children.push(forwardFallbackElement(fullBody, 0, ref.forwardFallback))
    }

    // A retry keeps the structured copy inside the same protection as the first send.
    if (storedForwarded) {
      children.push(forwardedCopyElement({ from: storedForwarded.from ?? storedForwarded.author, text: storedForwarded.text, timestamp: storedForwarded.timestamp, type: storedForwarded.type }, { id: storedForwarded.id, stanzaId: storedForwarded.stanzaId, stanzaIdBy: storedForwarded.stanzaIdBy }))
      if (storedForwarded.fallback && body.slice(storedForwarded.fallback.begin, storedForwarded.fallback.end) === storedForwarded.fallback.text) {
        children.push(forwardFallbackElement(fullBody, 0, storedForwarded.fallback, NS_FORWARD))
      }
    }

    if (attachment) {
      const oobUrl = this.attachmentWireUrl(attachment.url, attachment.encryption)
      const oobChildren = [xml('url', {}, oobUrl)]
      if (attachment.thumbnail) {
        const thumbUri = this.attachmentWireUrl(
          attachment.thumbnail.uri,
          attachment.thumbnail.encryption,
        )
        oobChildren.push(xml('thumbnail', {
          xmlns: NS_THUMBS,
          uri: thumbUri,
          'media-type': attachment.thumbnail.mediaType,
          width: String(attachment.thumbnail.width),
          height: String(attachment.thumbnail.height),
        }))
      }
      children.push(xml('x', { xmlns: NS_OOB }, ...oobChildren))
      children.push(xml('fallback', { xmlns: NS_FALLBACK, for: NS_OOB },
        xml('body', {
          start: String(toCodePointOffset(fullBody, oobFallbackStart)),
          end: String(toCodePointOffset(fullBody, oobFallbackEnd)),
        })
      ))
    }

    children.push(createOriginIdElement(messageId))

    // Same E2EE rewrite as the original sendMessage path. Without this a
    // failed encrypted send would retry as plaintext, leaking the body to
    // the server and onward to the recipient. Strict mode bubbles the
    // E2EEEncryptionRequiredError so the UI can decide what to do.
    const outbox = !beforeWrite && wasEncrypted && !attachment && !storedForwarded && !storedReferences?.length
      ? this.captureOutboxSession() : undefined
    const prepared = await this.applyE2EEToOutboundChat(
      recipient,
      fullBody,
      children,
      Chat.E2EE_PROTECTED_CHILD_KEYS,
    )
    const resendSecurityContext = prepared?.securityContext
    // A forward of an encrypted source is never retried unencrypted, even if encryption was turned off since.
    if (storedForwarded?.fromEncrypted && !resendSecurityContext) {
      throw new E2EEEncryptionRequiredError({ kind: 'direct', peer: recipient })
    }
    if ((attachment?.encryption || wasEncrypted) && !resendSecurityContext) {
      throw new E2EEEncryptionRequiredError({ kind: 'direct', peer: recipient })
    }

    const desktopRetry = resendSecurityContext?.protocolId === 'omemo:2' && outbox
    const guard = desktopRetry ? desktopCheck ?? desktopRetry.assertCurrent : undefined
    guard?.()
    if (guard && desktopRetry && desktopRetry.storage && resendSecurityContext) {
      await this.mamModule.pendingTexts.stage(recipient, messageId, body, resendSecurityContext, guard)
      guard()
    }
    const request = (requestReceipt || (desktopRetry && desktopRetry.storage)) && resendSecurityContext
    if (request) children.push(xml('request', { xmlns: NS_RECEIPTS }))
    const message = xml('message', { to: recipient, type: 'chat', id: messageId }, ...children)
    if (request) {
      await this.sendPreparedChat(message, prepared, () => {
        beforeWrite?.()
        guard?.()
        this.burstReceipts.request(getBareJid(this.deps.getCurrentJid() ?? ''), recipient, messageId)
      })
    } else await this.sendPreparedChat(message, prepared, beforeWrite ?? guard)
  }

  /**
   * Send a chat state notification (typing indicator).
   *
   * Implements XEP-0085 Chat State Notifications to inform the other party
   * whether you are typing, have paused, or have gone away.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param state - The chat state to send
   * @param onWritten - Called only after the transport accepts the stanza
   *
   * @example
   * ```typescript
   * // User started typing
   * await client.messages.sendChatState('user@example.com', 'composing')
   *
   * // User paused typing
   * await client.messages.sendChatState('user@example.com', 'paused')
   *
   * // User is active in the conversation
   * await client.messages.sendChatState('user@example.com', 'active')
   * ```
   *
   * @remarks
   * - For 1:1 chats, state is not sent if the contact is offline
   * - Common states: 'composing' (typing), 'paused' (stopped typing),
   *   'active' (focused), 'inactive' (not focused), 'gone' (left)
   */
  async sendChatState(to: string, state: ChatStateNotification, onWritten?: () => void): Promise<void> {
    const type = this.conversationKind(to)
    const recipient = type === 'chat' ? getBareJid(to) : to

    if (type === 'chat') {
      const contact = this.deps.stores?.roster.getContact(recipient)
      if (contact?.presence === 'offline') return
    }

    // XEP-0334: standalone chat states are transient — tell the server not to
    // archive them (and, per the same convention, not to wake devices for them).
    const message = xml('message', { to: recipient, type },
      xml(state, { xmlns: NS_CHATSTATES }),
      xml('no-store', { xmlns: NS_HINTS }),
    )
    await this.deps.sendStanza(message)
    onWritten?.()
  }


  /**
   * Send or update reactions on a message (XEP-0444).
   *
   * Reactions allow users to respond to messages with emoji without sending
   * a full reply. Sending a new set of reactions replaces any previous
   * reactions from this user on the same message.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param target - Message ID or selected message identity; see {@link ChatMessageTarget} and {@link RoomMessageTarget}
   * @param emojis - Array of emoji characters (empty array removes reactions)
   * @throws {AmbiguousMessageTargetError} In a room, when the reference would also name another message
   *
   * @example
   * ```typescript
   * // Add reactions to a message
   * await client.messages.sendReaction('user@example.com', 'msg-123', ['👍', '❤️'])
   *
   * // Remove all your reactions from a message
   * await client.messages.sendReaction('user@example.com', 'msg-123', [])
   *
   * // React in a MUC room
   * await client.messages.sendReaction('room@conference.example.com', 'msg-456', ['🎉'])
   * ```
   */
  async sendReaction(to: string, target: ChatMessageTarget | RoomMessageTarget, emojis: string[]): Promise<void> {
    const messageId = typeof target === 'string' ? target : target.id
    const type = this.conversationKind(to)
    // XEP-0045 §7.5: a reaction on a whisper is addressed privately to the one
    // occupant; whispers are <no-store> so the reference is the origin-id.
    // Other clients (e.g. Gajim) reference room messages by stanzaId in reactions.
    const roomTarget = type === 'groupchat' ? await this.resolveRoomActionTarget(to, target, 'reaction') : undefined
    const whisper = roomTarget?.whisper ?? null
    const isWhisper = whisper !== null
    const recipient = isWhisper ? whisper.recipient : (type === 'chat' ? getBareJid(to) : to)
    const wireType: 'chat' | 'groupchat' = isWhisper ? 'chat' : type
    const referenceId = roomTarget?.referenceId ?? messageId

    const reactionElements = emojis.map(emoji => xml('reaction', {}, emoji))

    // XEP-0444: send a bodiless <reactions> stanza. We intentionally do NOT
    // attach a reply-quote body, a <reply> element, or <fallback> markers —
    // compliant clients render <reactions> natively, and the legacy reply-quote
    // fallback surfaced reactions as quoted replies in other clients. Incoming
    // reply-quoted reactions are still rendered on the receive side. For 1:1
    // chats the reply-quote also leaked the decrypted original body in
    // cleartext; dropping it removes that exposure too.
    const children: Element[] = [
      xml('reactions', { xmlns: NS_REACTIONS, id: referenceId }, ...reactionElements),
    ]

    const reactionStanzaId = generateUUID()
    children.push(createOriginIdElement(reactionStanzaId))

    const security = type === 'chat' ? await this.applyE2EEToOutboundChat(recipient, '', children, Chat.E2EE_REACTION_KEYS, {
      encryptBody: false,
      outerBody: 'remove',
      storeHint: 'store',
    }) : undefined
    if (!security && isWhisper) {
      // Whisper reaction: muc#user marker + no-store (kept off the room archive).
      children.push(xml('x', { xmlns: NS_MUC_USER }), xml('no-store', { xmlns: NS_HINTS }))
    } else if (!security) {
      children.push(xml('store', { xmlns: NS_HINTS }))
    }

    const message = xml('message', { to: recipient, type: wireType, id: reactionStanzaId }, ...children)
    await this.sendPreparedChat(message, security)

    // SDK events only - bindings call store methods
    if (type === 'groupchat') {
      const room = this.deps.stores?.room.getRoom(to)
      const selected = roomTarget?.resident ?? roomTarget?.row
      if (room) this.deps.emitSDK('room:reactions', { roomJid: to, messageId, ...(selected && { target: selected }), reactorNick: room.nickname, emojis, isLive: true })
    } else {
      const myBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
      if (myBareJid) this.deps.emitSDK('chat:reactions', { conversationId: to, messageId, ...(typeof target !== 'string' && { target }), reactorJid: myBareJid, emojis, isLive: true })
    }
  }

  /**
   * The generated quote of the forward being edited, when the new body still ends with it after a
   * comment (or is only it): where it now sits, the copy it stands for and, for a link-only
   * forward, which room link in the new body is the marked one.
   */
  private keptForwardQuote(
    row: Partial<Pick<Message, 'forwarded' | 'body' | 'references'>> | undefined,
    newBody: string,
  ): { range: { begin: number; end: number }; copy?: ForwardedCopy; linkIndex?: number } | undefined {
    if (!row || typeof row.body !== 'string') return undefined
    const copy = row.forwarded
    let range = copy ? forwardedCopyQuoteRange({ body: row.body, forwarded: copy }) : undefined
    let uri: string | undefined
    if (!range) {
      const marked = row.references?.find(ref => ref.type === 'data' && ref.forwardFallback)
      if (marked?.type !== 'data' || !marked.forwardFallback) return undefined
      range = marked.forwardFallback
      uri = marked.uri
    }
    // Only a quote that closes the body is kept: it is what a comment is written above.
    if (range.begin >= range.end || range.end !== row.body.length) return undefined
    const quote = row.body.slice(range.begin, range.end)
    if (!newBody.endsWith(quote)) return undefined
    const begin = newBody.length - quote.length
    if (begin > 0 && newBody[begin - 1] !== '\n') return undefined
    const kept = { begin, end: newBody.length }
    if (uri === undefined) return copy ? { range: kept, copy } : undefined
    const linkIndex = roomMessageLinkReferences(newBody).findIndex(ref => ref.uri === uri && ref.begin! >= begin)
    return linkIndex < 0 ? undefined : { range: kept, linkIndex }
  }

  /**
   * Send a message correction (edit) for a previously sent message (XEP-0308).
   *
   * Allows correcting typos or updating content in a message you previously sent.
   * The correction replaces the original message content while preserving the
   * message ID reference.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param target - Message ID or selected chat identity; see {@link ChatMessageTarget}
   * @param newBody - The corrected message text. For a forward, put the comment first and keep the
   *   stored quote and link at the end after a newline; the correction then keeps the forward's
   *   marker and copy.
   * @param attachment - Optional replacement file attachment
   *
   * @example
   * ```typescript
   * // Correct a typo in a message
   * await client.messages.sendCorrection('user@example.com', 'msg-123', 'Fixed the typo')
   *
   * // Correct a message in a MUC room
   * await client.messages.sendCorrection('room@conference.example.com', 'msg-456', 'Updated content')
   * ```
   *
   * @remarks
   * - Only the original sender can correct a message
   * - The original body is preserved in `originalBody` for display
   * - Corrected messages are marked with `isEdited: true`
   */
  async sendCorrection(to: string, target: ChatMessageTarget, newBody: string, attachment?: FileAttachment): Promise<void> {
    const originalMessageId = typeof target === 'string' ? target : target.id
    const scope = captureStorageScope()
    const jid = this.deps.getCurrentJid()
    const xmpp = this.deps.getXmpp()
    const manager = this.deps.getE2EEManager?.()
    const assertCurrent = () => {
      scope.assertCurrent()
      if (jid !== this.deps.getCurrentJid() || xmpp !== this.deps.getXmpp() || manager !== this.deps.getE2EEManager?.()) throw new DOMException('Correction send cancelled', 'AbortError')
    }
    const type = this.conversationKind(to)
    // A room correction is never encrypted, so a protected room accepts none. Protection can turn on
    // while the original is looked up, so the write checks again.
    const refuseProtectedRoom = () => {
      if (this.isOmemoRoom(to)) throw new E2EEEncryptionRequiredError(this.roomTarget(to))
    }
    if (type === 'groupchat') refuseProtectedRoom()
    // XEP-0308 (Last Message Correction) has NO group-chat carve-out — unlike
    // XEP-0461 replies, XEP-0444 reactions and XEP-0424 retractions, which all
    // switch to the server/MUC stanza-id. A correction MUST reference the id the
    // ORIGINAL SENDER assigned: the origin-id (XEP-0359) when present, otherwise
    // the message id. Referencing the stanza-id breaks correction matching on
    // compliant clients (they render the edit as a brand-new message).
    // A room correction goes out in cleartext, so its privacy, audience and reference all come
    // from one identified row of ours; with none, it is refused below.
    const roomOriginal = type === 'groupchat'
      ? await this.roomCorrectionOriginal(to, originalMessageId, typeof target !== 'string' ? target as Partial<RoomMessage> : undefined)
      : undefined
    const original = type === 'groupchat' ? roomOriginal : this.deps.stores?.chat.getMessage(to, target)
    // An edit opened on a row that has since left the resident window still carries the row it
    // was opened on; read the encryption requirement from it when the store has no row.
    const editedRow = original ?? (type === 'chat' && typeof target !== 'string'
      ? target as Partial<Pick<Message, 'forwarded' | 'securityContext' | 'encryptedPayload' | 'unsupportedEncryption' | 'body' | 'references'>> : undefined)
    // XEP-0045 §7.5: if the target is a whisper, address the correction privately
    // to the one occupant (type=chat to room/nick + muc#user + no-store) instead of
    // broadcasting to the room. Throws WhisperCounterpartGoneError if they have left.
    const whisper = roomOriginal ? this.resolveWhisperRouting(to, roomOriginal.id, roomOriginal) : null
    const isWhisper = whisper !== null
    const recipient = isWhisper ? whisper.recipient : (type === 'chat' ? getBareJid(to) : to)
    const wireType: 'chat' | 'groupchat' = isWhisper ? 'chat' : type
    const referenceId = isWhisper
      ? whisper.referenceId
      : senderReference({ originId: original?.originId, id: roomOriginal?.id ?? originalMessageId })

    // Build the body text, preserving user text when there's an attachment
    let bodyText = newBody
    let oobFallbackStart = 0
    let oobFallbackEnd = 0
    if (attachment) {
      if (newBody.length === 0 || newBody === attachment.url) {
        // No user text, or user explicitly typed the URL - use URL as body
        bodyText = attachment.url
        oobFallbackStart = 0
      } else {
        // User has text - append URL after a newline
        oobFallbackStart = newBody.length + 1 // +1 for newline
        bodyText = newBody + '\n' + attachment.url
      }
      oobFallbackEnd = bodyText.length
    }

    // XEP-0308: send the corrected body verbatim alongside a <replace> marker.
    // We intentionally do NOT add a "[Corrected] " body prefix or a
    // <fallback for="urn:xmpp:message-correct:0"> indication — compliant
    // clients replace the original from <replace> alone, and the prefix
    // confused clients that don't strip the fallback. We still strip an
    // incoming "[Corrected] " prefix on the receive side (see fallbackRegistry).
    const children = [
      xml('body', {}, bodyText),
      xml('replace', { xmlns: NS_CORRECTION, id: referenceId }),
    ]

    if (attachment) {
      const oobUrl = this.attachmentWireUrl(attachment.url, attachment.encryption)
      const oobChildren = [xml('url', {}, oobUrl)]
      if (attachment.thumbnail) {
        const thumbUri = this.attachmentWireUrl(
          attachment.thumbnail.uri,
          attachment.thumbnail.encryption,
        )
        oobChildren.push(xml('thumbnail', {
          xmlns: NS_THUMBS, uri: thumbUri, 'media-type': attachment.thumbnail.mediaType,
          width: String(attachment.thumbnail.width), height: String(attachment.thumbnail.height)
        }))
      }
      children.push(xml('x', { xmlns: NS_OOB }, ...oobChildren))
      // Mark only the URL portion as OOB fallback (preserves user text)
      children.push(xml('fallback', { xmlns: NS_FALLBACK, for: NS_OOB },
        xml('body', { start: String(oobFallbackStart), end: String(oobFallbackEnd) })
      ))

      // XEP-0446: File Metadata Element (for original dimensions)
      const fileChildren: Element[] = []
      if (attachment.mediaType) fileChildren.push(xml('media-type', {}, attachment.mediaType))
      if (attachment.name) fileChildren.push(xml('name', {}, attachment.name))
      if (attachment.size !== undefined) fileChildren.push(xml('size', {}, String(attachment.size)))
      if (attachment.width !== undefined) fileChildren.push(xml('width', {}, String(attachment.width)))
      if (attachment.height !== undefined) fileChildren.push(xml('height', {}, String(attachment.height)))
      if (fileChildren.length > 0) {
        children.push(xml('file', { xmlns: NS_FILE_METADATA }, ...fileChildren))
      }
    }

    for (const ref of roomMessageLinkReferences(newBody)) {
      children.push(xml('reference', { xmlns: NS_REFERENCE, type: ref.type, uri: ref.uri,
        begin: String(toCodePointOffset(bodyText, ref.begin!)), end: String(toCodePointOffset(bodyText, ref.end!)) }))
    }

    // A forward's generated quote and link stay on its correction: an editor that shows only the
    // comment sends the comment followed by the stored quote, and the marker and copy go with it.
    const keptQuote = attachment ? undefined : this.keptForwardQuote(editedRow, newBody)
    if (keptQuote?.copy) {
      const { copy } = keptQuote
      children.push(forwardedCopyElement({ from: copy.from ?? copy.author, text: copy.text, timestamp: copy.timestamp, type: copy.type },
        { id: copy.id, stanzaId: copy.stanzaId, stanzaIdBy: copy.stanzaIdBy }))
      children.push(forwardFallbackElement(bodyText, 0, keptQuote.range, NS_FORWARD))
    } else if (keptQuote?.linkIndex !== undefined) {
      children.push(forwardFallbackElement(bodyText, 0, keptQuote.range))
    }

    const correctionStanzaId = generateUUID()
    children.push(createOriginIdElement(correctionStanzaId))

    if (isWhisper) {
      children.push(xml('x', { xmlns: NS_MUC_USER }), xml('no-store', { xmlns: NS_HINTS }))
    }

    // Encrypt the corrected body and the <replace> marker for 1:1 chats: outside the
    // payload, a server could point the marker at another message. MUC encryption is
    // a later phase.
    const prepared = type === 'chat'
      ? await this.applyE2EEToOutboundChat(
          recipient,
          bodyText,
          children,
          Chat.E2EE_CORRECTION_KEYS,
        )
      : undefined
    const correctionSecurityContext = prepared?.securityContext
    // An edit of an encrypted message stays encrypted: in cleartext it would disclose the text to the
    // server, and the recipient could not tell it from a forgery. The comment of an encrypted-source
    // forward sits beside its quote, so it counts as encrypted too.
    const holdsEncrypted = (row: NonNullable<typeof editedRow>) => isEncryptedSource(row) || !!row.forwarded?.fromEncrypted
    // A bare id can also name a message of the contact, or one that left the resident window.
    const editsEncrypted = type === 'chat'
      ? !!editedRow && holdsEncrypted(editedRow) || !correctionSecurityContext && typeof target === 'string' &&
        !!await this.deps.stores?.chat.resolveReactionTarget?.(recipient, target, row => row.isOutgoing && holdsEncrypted(row))
      // A room correction always goes out in cleartext, even after the room's protection is off, so
      // it needs an original known to be plaintext.
      : !original || holdsEncrypted(original)
    if ((attachment?.encryption || editsEncrypted) && !correctionSecurityContext) {
      throw new E2EEEncryptionRequiredError(type === 'groupchat' ? this.roomTarget(to) : { kind: 'direct', peer: recipient })
    }

    assertCurrent()
    const receiveOrder = this.correctionReceipts.nextOrder()
    await this.sendPreparedChat(xml('message', { to: recipient, type: wireType, id: correctionStanzaId }, ...children), prepared,
      type === 'groupchat' ? refuseProtectedRoom : undefined)
    assertCurrent()

    // SDK events only - bindings call store methods. Reuses the original
    // message fetched above for the correction reference.
    if (original || type === 'chat' && typeof target !== 'string') {
      const updates = {
        body: newBody, isEdited: true, originalBody: original?.originalBody ?? original?.body, attachment,
        references: roomMessageLinkReferences(newBody).map((ref, index) => index === keptQuote?.linkIndex ? { ...ref, forwardFallback: keptQuote.range } : ref),
        ...(keptQuote?.copy && { forwarded: { ...keptQuote.copy, fallback: { ...keptQuote.range, text: newBody.slice(keptQuote.range.begin, keptQuote.range.end) } } }),
        encryptedPayload: undefined,
        ...(correctionSecurityContext && { securityContext: correctionSecurityContext }),
        correctionTimestamp: undefined, correctionTimestampSource: undefined, liveCorrection: true,
        correctionRevision: { ids: [`id:${correctionStanzaId}`, `origin:${correctionStanzaId}`], supersedes: [], receiveOrder },
      }
      if (roomOriginal) {
        // The store updates the row resolved here; an id alone can fall to another row at a weaker tier.
        this.deps.emitSDK('room:message-updated', { roomJid: to, messageId: messageReferences(roomOriginal, 'archive-first')[0], target: roomOriginal, updates, correctionActor: { actorJid: roomOriginal.from, actorOccupantId: roomOriginal.occupantId } })
      } else {
        this.deps.emitSDK('chat:message-updated', { conversationId: to, messageId: originalMessageId, ...(typeof target !== 'string' && { target }), updates, correctionActor: { actorJid: original?.from ?? getBareJid(jid ?? '') } })
      }
    }
  }

  /**
   * Retract (delete) a previously sent message (XEP-0424).
   *
   * Requests that the recipient remove the message from their view.
   * Note that this is a request - recipients may still have seen the
   * original message, and not all clients support retraction.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param target - Message ID or selected message identity; see {@link ChatMessageTarget} and {@link RoomMessageTarget}
   * @throws {AmbiguousMessageTargetError} In a room, when the reference would also name another message of the same author,
   *   or when a message sent to the whole room has no archive ID from the room yet
   *
   * @example
   * ```typescript
   * // Retract a message
   * await client.messages.sendRetraction('user@example.com', 'msg-123')
   *
   * // Retract a message in a MUC room
   * await client.messages.sendRetraction('room@conference.example.com', 'msg-456')
   * ```
   *
   * @remarks
   * - Only the original sender can retract a message
   * - Retracted messages are marked with `isRetracted: true` and `retractedAt`
   * - A fallback message is included for clients that don't support XEP-0424
   */
  async sendRetraction(to: string, target: ChatMessageTarget | RoomMessageTarget): Promise<void> {
    const originalMessageId = typeof target === 'string' ? target : target.id
    const type = this.conversationKind(to)
    const originalChatMessage = type === 'chat' ? this.deps.stores?.chat.getMessage(to, target) : undefined
    // XEP-0045 §7.5: a retraction of a whisper is addressed privately to the one
    // occupant; whispers are <no-store> so the reference is the origin-id.
    const roomTarget = type === 'groupchat' ? await this.resolveRoomActionTarget(to, target, 'retraction') : undefined
    const whisper = roomTarget?.whisper ?? null
    const isWhisper = whisper !== null
    const recipient = isWhisper ? whisper.recipient : (type === 'chat' ? getBareJid(to) : to)
    const wireType: 'chat' | 'groupchat' = isWhisper ? 'chat' : type
    const referenceId = roomTarget?.referenceId ?? originalMessageId

    // XEP-0424: Message Retraction with fallback for non-supporting clients
    const fallbackBody = 'This person attempted to retract a previous message, but it\'s unsupported by your client.'

    const retractionStanzaId = generateUUID()
    const children: Element[] = [
      xml('body', {}, fallbackBody),
      xml('retract', { xmlns: NS_RETRACT, id: referenceId }),
      // XEP-0428: Mark the entire body as fallback
      xml('fallback', { xmlns: NS_FALLBACK, for: NS_RETRACT }),
      createOriginIdElement(retractionStanzaId),
    ]

    if (isWhisper) {
      children.push(xml('x', { xmlns: NS_MUC_USER }), xml('no-store', { xmlns: NS_HINTS }))
    }

    // Encrypt the retract element for 1:1 chats. On success the helper hides
    // the retraction (the English notice is replaced by the generic encrypted
    // fallback and the <fallback for=NS_RETRACT> is dropped); on a mid-flight
    // plugin failure it throws, blocking a silent plaintext downgrade. The
    // plaintext path (no plugin reachable, permissive) keeps the notice.
    const prepared = type === 'chat' ? await this.applyE2EEToOutboundChat(recipient, '', children, Chat.E2EE_RETRACT_KEYS, {
      encryptBody: false,
      outerBody: 'fallback',
      storeHint: 'store',
    }) : undefined

    await this.sendPreparedChat(
      xml('message', { to: recipient, type: wireType, id: retractionStanzaId }, ...children),
      prepared,
    )

    // SDK events only - optimistic update via bindings
    const retractedAt = new Date()
    const updates = { isRetracted: true, retractedAt }
    if (type === 'groupchat') {
      const selected = roomTarget?.resident ?? roomTarget?.row
      if (selected) {
        this.deps.emitSDK('room:message-updated', { roomJid: to, messageId: originalMessageId, selection: selected, updates })
      }
    } else {
      if (originalChatMessage || typeof target !== 'string') {
        this.deps.emitSDK('chat:message-updated', { conversationId: to, messageId: originalMessageId, ...(typeof target !== 'string' && { target }), updates })
      }
    }
  }

  /**
   * Send an easter egg animation to a conversation.
   *
   * Easter eggs are fun visual effects that can be triggered in conversations.
   * These are ephemeral and not stored in message history.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param animation - The animation identifier (e.g., 'confetti', 'fireworks')
   *
   * @example
   * ```typescript
   * // Send confetti animation
   * await client.messages.sendEasterEgg('user@example.com', 'confetti')
   *
   * // Send fireworks in a room
   * await client.messages.sendEasterEgg('room@conference.example.com', 'fireworks')
   * ```
   *
   * @remarks
   * - Messages are sent with no-store hint (not archived)
   * - The animation is triggered locally immediately
   */
  async sendEasterEgg(to: string, animation: string): Promise<void> {
    const type = this.conversationKind(to)
    const recipient = type === 'chat' ? getBareJid(to) : to
    const children: Element[] = [
      xml('no-store', { xmlns: NS_HINTS }),
      xml('easter-egg', { xmlns: NS_EASTER_EGG, animation }),
    ]

    // Encrypt the animation for 1:1 chats. storeHint:'none' keeps the
    // <no-store> we built; a mid-flight plugin failure throws.
    const prepared = type === 'chat' ? await this.applyE2EEToOutboundChat(recipient, '', children, Chat.E2EE_EASTER_EGG_KEYS, {
      encryptBody: false,
      outerBody: 'remove',
      storeHint: 'none',
    }) : undefined

    await this.sendPreparedChat(
      xml('message', { to: recipient, type, id: generateUUID() }, ...children),
      prepared,
    )

    // SDK event only - binding calls store.triggerAnimation
    if (type === 'groupchat') {
      this.deps.emitSDK('room:animation', { roomJid: to, animation, senderNick: '' })
    } else {
      this.deps.emitSDK('chat:animation', { conversationId: to, animation, senderJid: getBareJid(this.deps.getCurrentJid() ?? '') })
    }
  }

  /**
   * Send a link preview (Open Graph metadata) for a message containing a URL.
   *
   * Attaches rich preview metadata (title, description, image) to a message
   * that contains a link. Uses XEP-0422 Message Fastening to attach the
   * preview to the original message.
   *
   * @param to - Recipient JID (user for chat, room for groupchat)
   * @param target - Message ID or selected chat identity; see {@link ChatMessageTarget}
   * @param preview - Open Graph preview data
   * @param preview.url - The URL being previewed
   * @param preview.title - The page title
   * @param preview.description - The page description
   * @param preview.image - URL to the preview image
   * @param preview.siteName - The site name
   *
   * @example
   * ```typescript
   * await client.messages.sendLinkPreview('user@example.com', 'msg-123', {
   *   url: 'https://example.com/article',
   *   title: 'Article Title',
   *   description: 'A brief description of the article',
   *   image: 'https://example.com/preview.jpg',
   *   siteName: 'Example Site'
   * })
   * ```
   *
   * @remarks
   * - Sent with no-store hint (not archived separately)
   * - Updates the local message with the preview immediately
   */
  async sendLinkPreview(to: string, target: ChatMessageTarget, preview: any): Promise<void> {
    const originalId = typeof target === 'string' ? target : target.id
    const type = this.conversationKind(to)
    const recipient = type === 'chat' ? getBareJid(to) : to
    const metaElements: Element[] = [
      xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:url', content: preview.url })
    ]
    if (preview.title) metaElements.push(xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:title', content: preview.title }))
    if (preview.description) metaElements.push(xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:description', content: preview.description }))
    if (preview.image) metaElements.push(xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:image', content: preview.image }))
    if (preview.siteName) metaElements.push(xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:site_name', content: preview.siteName }))

    // The OGP <meta> elements are direct children of <apply-to>, matching the
    // de-facto convention (Prosody mod_ogp, Movim, Gajim). Do NOT wrap them in
    // <external>: per XEP-0422 <external> is an empty pointer to a top-level
    // stanza child, so wrapping payload in it makes the fastening invalid and
    // interop clients silently drop the preview.
    const children: Element[] = [
      xml('apply-to', { xmlns: NS_FASTEN, id: originalId }, ...metaElements),
      xml('no-store', { xmlns: NS_HINTS }),
    ]

    // Encrypt the fastening for 1:1 chats so OGP url/title/description/image
    // don't leak to the server. storeHint:'none' keeps the <no-store> we built
    // (encrypted or not); a mid-flight plugin failure throws, blocking a
    // silent plaintext downgrade.
    const prepared = type === 'chat' ? await this.applyE2EEToOutboundChat(recipient, '', children, Chat.E2EE_FASTEN_KEYS, {
      encryptBody: false,
      outerBody: 'remove',
      storeHint: 'none',
    }) : undefined

    await this.sendPreparedChat(
      xml('message', { to: recipient, type, id: generateUUID() }, ...children),
      prepared,
    )

    // SDK event only - binding calls store.updateMessage
    const updates = { linkPreview: preview }
    if (type === 'groupchat') {
      this.deps.emitSDK('room:message-updated', { roomJid: to, messageId: originalId, updates })
    } else {
      this.deps.emitSDK('chat:message-updated', { conversationId: to, messageId: originalId, ...(typeof target !== 'string' && { target }), updates })
    }
  }

  // --- MAM Methods (delegated to MAM module) ---

  /**
   * Query Message Archive Management (XEP-0313) for message history.
   *
   * Retrieves archived messages from the server for a specific conversation.
   * Supports pagination for loading older messages incrementally.
   *
   * @param options - Query options
   * @param options.with - The JID to fetch history with (conversation partner)
   * @param options.max - Maximum number of messages to retrieve (default: 50)
   * @param options.before - RSM cursor for pagination (empty string for latest, or message ID for older)
   * @returns Query result with messages, completion status, and pagination info
   *
   * @example Fetch recent messages
   * ```typescript
   * const result = await client.messages.queryMAM({
   *   with: 'user@example.com',
   *   max: 50
   * })
   * console.log(`Fetched ${result.messages.length} messages, complete: ${result.complete}`)
   * ```
   *
   * @example Load older messages (pagination)
   * ```typescript
   * // Initial load
   * const initial = await client.messages.queryMAM({ with: 'user@example.com' })
   *
   * // Load more (older messages)
   * if (!initial.complete && initial.page?.first) {
   *   const older = await client.messages.queryMAM({
   *     with: 'user@example.com',
   *     before: initial.page.first
   *   })
   * }
   * ```
   *
   * @remarks
   * - Messages are automatically merged into the chat store
   * - Handles corrections and retractions within the MAM results
   * - Sets loading state in the store during the query
   */
  async queryMAM(options: HistoryQueryOptions): Promise<HistoryResult> {
    return this.mamModule.queryArchive(options)
  }

  /**
   * Query Message Archive Management (XEP-0313) for a MUC room's message history.
   *
   * Retrieves archived messages from the room's archive. Supports pagination
   * for loading older messages incrementally.
   *
   * @param options - Query options
   * @param options.roomJid - The room JID to fetch history for
   * @param options.max - Maximum number of messages to retrieve (default: 50)
   * @param options.before - RSM cursor for pagination (empty string for latest, or message ID for older)
   * @returns Query result with messages, completion status, and pagination info
   *
   * @example Fetch recent room messages
   * ```typescript
   * const result = await client.messages.queryRoomMAM({
   *   roomJid: 'room@conference.example.com',
   *   max: 50
   * })
   * console.log(`Fetched ${result.messages.length} messages, complete: ${result.complete}`)
   * ```
   *
   * @remarks
   * - Room must support MAM (check via disco#info on room JID)
   * - Messages are automatically merged into the room store
   * - The room must be joined to fetch its MAM archive
   */
  async queryRoomMAM(options: RoomHistoryQueryOptions): Promise<RoomHistoryResult> {
    return this.mamModule.queryRoomArchive(options)
  }

  /** Resolve a reader-built quote without changing the room timeline. */
  async readRoomMessagePreview(roomJid: string, stanzaId: string, signal?: AbortSignal) {
    return this.mamModule.readRoomMessagePreview(roomJid, stanzaId, signal)
  }

  /** Resolve a detached quote update against canonical room/cache/archive identity. */
  async resolveRoomMessagePreviewTarget(message: RoomMessage, reference: string, signal?: AbortSignal) {
    return this.mamModule.resolveRoomMessagePreviewTarget(message, reference, signal)
  }

  /** Resolve a joined room's message link from resident history, cache, then bounded archive context. */
  async locateRoomMessage(roomJid: string, stanzaId: string) {
    return this.mamModule.locateRoomMessage(roomJid, stanzaId)
  }

  /**
   * Locate a one-to-one message (resident window, cache, then the account
   * archive by exact id, or by time when the entry has no archive id).
   * A failed query is `unknown`, never `absent`.
   */
  async locateChatMessage(conversationId: string, ref: { id?: string; stanzaId?: string; stanzaIdBy?: string; originId?: string; sentAt?: number; from?: string }) {
    return this.mamModule.locateChatMessage(conversationId, ref)
  }

  /** Reconcile a conversation's cached history with the server archive. */
  async refreshHistory(
    conversationId: string,
    options: { stitchReadPointer?: boolean } = {},
  ): Promise<void> {
    const cachedMessages = this.deps.stores?.chat.getConversationMessages(conversationId) ?? []
    await this.mamModule.catchUpConversationHistory(conversationId, cachedMessages, options)
  }

  /** Search messages using the server's archive search capability. */
  async searchMessages(options: HistorySearchOptions): Promise<HistoryResult> {
    return this.mamModule.searchArchive(options)
  }

  /** Search messages in one room using the server's archive search capability. */
  async searchRoomMessages(options: RoomHistorySearchOptions): Promise<RoomHistoryResult> {
    return this.mamModule.searchRoomArchive(options)
  }

  /** Search one conversation locally while paging through archived history. */
  async searchConversationHistory(
    options: HistoryPagingSearchOptions,
    signal?: AbortSignal,
  ): Promise<HistoryResult> {
    return this.mamModule.searchConversationByPaging(options, signal)
  }

  // --- Internal Message Processing (Migrated from MessageHandler) ---

  /**
   * Handle error-type messages (e.g., MUC invitation rejections, delivery failures).
   *
   * XMPP servers send `<message type="error">` when a stanza cannot be
   * delivered. The original message's `id` attribute is echoed back, letting
   * us correlate the error with the sent message.
   *
   * For MUC mediated invitations, the original `<x xmlns="muc#user">`
   * element is echoed back inside the error stanza, letting us detect the
   * specific failure and surface it to the UI.
   */
  private handleErrorMessage(stanza: Element, from: string): void {
    const bareFrom = from ? getBareJid(from) : undefined
    if (!bareFrom) return

    const error = parseXMPPError(stanza)
    if (!error) return

    // Check if this is a bounced MUC invitation
    const mucUser = stanza.getChild('x', NS_MUC_USER)
    const invite = mucUser?.getChild('invite')
    if (invite) {
      const reason = formatXMPPError(error)
      this.deps.emitSDK('room:invite-error', {
        roomJid: bareFrom,
        error: reason,
        condition: error.condition,
        errorType: error.type,
      })
      // Surface in the exportable XMPP console as an at-a-glance error event;
      // the toast is transient and wouldn't survive in a shared log.
      this.deps.emitSDK('console:event', {
        message: `MUC invitation to ${bareFrom} rejected: ${reason}`,
        category: 'error',
      })
      return
    }

    // Chat message delivery error — correlate via the echoed message ID.
    // Skip 'recipient-unavailable': this means one resource went offline,
    // but the server already delivered the message to other available
    // resources. Marking the message as failed would be a false alarm.
    const messageId = stanza.attrs.id
    // A reader device that cannot take a forwarded copy (Converse.js answers not-allowed) refuses
    // only its own copy: the other readers got the message, so it is partly delivered, not failed.
    if (messageId && getResource(from) && FORWARD_REFUSALS.has(error.condition)
      && this.deps.stores?.chat.getMessage(bareFrom, messageId)?.forwarded) {
      this.deps.emitSDK('console:event', {
        message: `A device of ${bareFrom} refused the forwarded copy (${error.condition}); the message was delivered to the other readers`,
        category: 'error',
      })
      return
    }
    if (messageId && error.condition !== 'recipient-unavailable') {
      this.deps.emitSDK('chat:message-error', {
        conversationId: bareFrom,
        messageId,
        error,
      })
    }
  }

  private handleChatState(stanza: Element, fullFrom: string, bareFrom: string, _bareTo?: string, type?: string): void {
    const state = ['active', 'composing', 'paused', 'inactive', 'gone'].find(s => !!stanza.getChild(s, NS_CHATSTATES)) as ChatStateNotification | undefined
    if (!state) return

    const myBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const isTyping = state === 'composing'

    if (type === 'groupchat') {
      // MUC room: emit room:typing with the nickname
      const nick = getResource(fullFrom)
      if (!nick) return

      // Don't show our own typing indicator in MUC rooms
      const room = this.deps.stores?.room.getRoom(bareFrom)
      if (room && room.nickname.toLowerCase() === nick.toLowerCase()) return

      this.deps.emitSDK('room:typing', { roomJid: bareFrom, nick, isTyping })
    } else {
      // 1:1 chat: emit chat:typing
      // Ignore our own typing state (e.g., from carbon copies)
      if (bareFrom === myBareJid) return
      this.deps.emitSDK('chat:typing', { conversationId: bareFrom, jid: bareFrom, isTyping })
    }
  }

  /**
   * XEP-0045 §7.5: when an operation (correction/reaction/retraction) targets a
   * stored whisper, address it privately to the one occupant — never broadcast to
   * the room. Returns the private routing derived from the stored message, or null
   * when the target is a normal public/1:1 message (caller keeps its existing path).
   *
   * The current nick is re-resolved from the counterpart's stable occupant-id
   * (XEP-0421) so the operation survives a rename. If the counterpart has left
   * (occupant-id gone, or nick gone in rooms without occupant-id), it throws
   * WhisperCounterpartGoneError — it must NEVER fall back to the room-broadcast path.
   */
  /**
   * Fetch the messages surrounding a point in time in a conversation.
   *
   * For opening a search result: the archive holds context the local cache may
   * not. Whether the target is a room is read from the room store, the same
   * way sending is.
   *
   * @param conversationId - The conversation or room JID.
   * @param at - ISO timestamp to centre on.
   * @param size - How many messages to ask for.
   *
   * @example
   * ```typescript
   * declare const at: string
   *
   * const { messages } = await client.messages.fetchContextAround('room@conference.example.com', at, 50)
   * ```
   */
  async fetchContextAround(
    conversationId: string,
    at: string,
    size = 50,
  ): Promise<{ messages: (Message | RoomMessage)[]; complete: boolean }> {
    return this.mamModule.fetchContext(conversationId, this.conversationKind(conversationId) === 'groupchat', at, size)
  }

  /**
   * Page the archive backwards until a point in time is covered.
   *
   * Closes the gap between what the cache holds and an older message the user
   * jumped to. Best-effort and safe to leave unawaited.
   *
   * @param conversationId - The conversation or room JID.
   * @param at - ISO timestamp to reach back to.
   * @param oldestCached - Oldest timestamp already held locally, when known.
   */
  async catchUpTo(conversationId: string, at: string, oldestCached?: string): Promise<void> {
    await this.mamModule.catchUpToTimestamp(
      conversationId,
      this.conversationKind(conversationId) === 'groupchat',
      at,
      oldestCached,
    )
  }

  /**
   * Whether a message addressed to `to` is a room message or a one-to-one one.
   *
   * This is a fact about the session, not a guess. XEP-0045 §7.4 requires
   * presence in a room before sending to it, and `MUC.joinRoom` records the
   * room before it sends that presence, so a JID the room store knows is a
   * room we are addressing as one, and any other JID is a person.
   */
  private conversationKind(to: string): 'chat' | 'groupchat' {
    return this.deps.stores?.room.getRoom(getBareJid(to)) ? 'groupchat' : 'chat'
  }

  private resolveWhisperRouting(
    roomJid: string,
    messageId: string,
    msg = this.deps.stores?.room.getMessage(roomJid, messageId),
  ): WhisperRoute | null {
    return this.whisperRoute(roomJid, msg, messageId)
  }

  private whisperRoute(
    roomJid: string,
    msg: Exclude<RoomMessageTarget, string> | undefined,
    messageId: string,
  ): WhisperRoute | null {
    if (!msg?.isPrivate || !msg.whisperWith) return null

    const occupants = this.getRoomWithOccupants(roomJid)?.occupants
    let nick: string | null = null
    if (msg.whisperWithOccupantId && occupants) {
      for (const [occNick, occ] of occupants) {
        if (occ.occupantId === msg.whisperWithOccupantId) { nick = occNick; break }
      }
    } else if (occupants?.has(msg.whisperWith)) {
      nick = msg.whisperWith
    }
    const counterpart = nick ? occupants?.get(nick) : undefined
    if (!nick || !counterpart) throw new WhisperCounterpartGoneError(roomJid, msg.whisperWith)

    return { recipient: `${roomJid}/${nick}`, referenceId: senderReference({ originId: msg.originId, id: messageId }), nick, counterpart }
  }

  /**
   * The room message a reaction or retraction acts on, the reference it sends and its private
   * recipient. A reference that is not the row's archive ID can name other rows of its audience too,
   * and a receiving client may apply the action to any of them: refuse when another resident or saved
   * row answers to it. A retraction only reaches its author's messages (XEP-0424), so only that
   * author's rows count for it, and any row a receiving client would take first because it answers
   * at a better rung of the same ladder ({@link resolveRoomReference}), read for a saved row at the
   * tiers its indexes matched. Reading the saved rows waits, so the target, its reference,
   * its recipient and the resident rows are read again once it returns, in the same session, and a
   * route that no longer reaches the same audience and counterpart is refused. A retraction of a
   * message sent to the whole room names it by the archive ID the room gave it, the only reference a
   * receiving client applies it at: a row without that ID is refused. A bare reference names a
   * resident row by any of its IDs and is sent as that row's archive ID, or, naming no resident row,
   * goes only as the archive ID of one saved message of the author's; either way, another resident or
   * saved row that counts and answers to it as given refuses it, another author's row counting for a
   * retraction when it answers better than the named row does.
   */
  private async resolveRoomActionTarget(
    roomJid: string,
    requested: ChatMessageTarget | RoomMessageTarget,
    action: 'reaction' | 'retraction',
  ): Promise<RoomActionTarget> {
    const target: RoomMessageTarget = typeof requested === 'string' || 'from' in requested ? requested : archiveReference(requested)
    const messageId = typeof target === 'string' ? target : target.id
    const selected = this.selectRoomActionTarget(roomJid, target, action)
    if (selected.asked === selected.row?.stanzaId) return selected
    const unarchived = (chosen: RoomActionTarget) => action === 'retraction' && !chosen.whisper && chosen.referenceId !== chosen.row?.stanzaId
    if (unarchived(selected) && selected.row) throw new AmbiguousMessageTargetError(roomJid, messageId, 'unarchived')
    const store = this.deps.stores?.room
    const session = captureStorageScope()
    const account = this.deps.getCurrentJid()
    const saved = store?.getReferenceCandidates ? await store.getReferenceCandidates(roomJid, selected.asked) : []
    const unchecked = () => new AmbiguousMessageTargetError(roomJid, messageId, 'unchecked')
    if (!saved || !session.isCurrent() || account !== this.deps.getCurrentJid()) throw unchecked()
    const current = this.selectRoomActionTarget(roomJid, target, action)
    if (!sameWhisperRoute(selected.whisper, current.whisper)) throw unchecked()
    if (current.asked === current.row?.stanzaId) return current
    if (unarchived(current) && current.row) throw new AmbiguousMessageTargetError(roomJid, messageId, 'unarchived')
    if (current.referenceId !== selected.referenceId) throw unchecked()
    const held = current.row && { ...current.row, roomJid }
    const tiers = new Map(saved.map(entry => [entry.row, entry.tiers]))
    const others = roomReferenceCandidates(saved.map(entry => entry.row), current.asked, action, row => tiers.get(row) ?? [])
      .filter(other => current.counts(other) && !(held && roomCopiesOfOneMessage(other.row, held)))
    if (others.length > (current.row ? 0 : 1)) throw new AmbiguousMessageTargetError(roomJid, messageId)
    if (unarchived(current) && !(others.length === 1 && isRoomArchiveRung(action, others[0].rung) && current.authored(others[0].row))) {
      throw new AmbiguousMessageTargetError(roomJid, messageId, 'unarchived')
    }
    return current
  }

  /** {@link resolveRoomActionTarget} from the resident rows alone; `counts` says which other rows collide. */
  private selectRoomActionTarget(
    roomJid: string,
    target: RoomMessageTarget,
    action: 'reaction' | 'retraction',
  ): RoomActionTarget & {
    asked: string
    counts: (other: RoomReferenceCandidate<RoomMessage>) => boolean
    authored: (other: RoomMessage) => boolean
  } {
    const store = this.deps.stores?.room
    const messageId = typeof target === 'string' ? target : target.id
    const rows = store?.getAllRoomMessages().find(entry => entry.jid === roomJid)?.messages ?? []
    let resident: RoomMessage | undefined
    if (typeof target === 'string') {
      if ((resolveMessageReference(rows, target, 'client-id-first')?.candidates.length ?? 0) > 1) {
        throw new AmbiguousMessageTargetError(roomJid, target)
      }
      resident = store?.getMessage(roomJid, target)
    } else {
      const matches = selectedRoomRows(rows, target)
      if (matches.length > 1) throw new AmbiguousMessageTargetError(roomJid, messageId)
      resident = rows[matches[0]]
    }
    const row = resident ?? (typeof target === 'string' ? undefined : target)
    const whisper = this.whisperRoute(roomJid, row, messageId)
    const referenceId = whisper ? whisper.referenceId : archiveReference({ stanzaId: row?.stanzaId, id: messageId })
    const room = store?.getRoom(roomJid)
    const self = room ? roomSelf(room) : undefined
    const author = row
      ? { actorJid: row.from, actorOccupantId: row.occupantId }
      : self && { actorJid: `${roomJid}/${self.nick}`, actorOccupantId: self.occupantId }
    // A bare reference sent as the row's archive ID instead is checked as given: it may be another
    // message's archive ID, the one the caller meant.
    const asked = typeof target === 'string' && !whisper ? target : referenceId
    // A receiving client takes the reference's best rung before it checks the author (XEP-0424),
    // so another author's row that answers there keeps the retraction from this one. A bare
    // reference is placed where the row answers to it as given, so another author's row that answers
    // to it better, such as one with that archive ID, keeps it from becoming this row's archive ID.
    const own = roomReferenceCandidates([row ?? { id: referenceId }], asked, action)[0]
    const ownRung = own ? own.rung : Infinity
    const authored = (other: RoomMessage) => !!author && roomMessageAuthor(other, author)
    const counts = ({ row: other, rung }: RoomReferenceCandidate<RoomMessage>) => sameRoomAudience(other, row ?? {}) &&
      (action === 'reaction' || authored(other) || rung < ownRung)
    if (asked !== row?.stanzaId && roomReferenceCandidates(rows, asked, action)
      .some(other => other.row !== resident && counts(other))) {
      throw new AmbiguousMessageTargetError(roomJid, messageId)
    }
    return { resident, row, referenceId, whisper, asked, counts, authored }
  }

  /**
   * Get the best message ID for referencing in protocol stanzas (reactions, etc.).
   * For MUC, prefers the server-assigned stanzaId since it is the canonical, stable
   * identifier that other clients will also reference.
   */
  private getMessageReferenceId(entityId: string, messageId: string, type: 'chat' | 'groupchat'): string {
    // Per XEP-0461: only groupchat messages should use stanza-id for reply references.
    // Chat-type messages must use the message id or origin-id.
    if (type === 'groupchat') {
      const msg = this.deps.stores?.room.getMessage(entityId, messageId)
      return archiveReference({ stanzaId: msg?.stanzaId, id: messageId })
    }
    return messageId
  }

  /** `privately`: the reaction came as a whisper, so it names a whisper shared with its sender. */
  private handleIncomingReaction(stanza: Element, reactionsEl: Element, from: string, bareFrom: string, bareTo: string | undefined, type: string, isSentCarbon: boolean, privately = false): void {
    const messageId = reactionsEl.attrs.id
    if (!messageId) return

    const myBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const isOutgoing = isSentCarbon || bareFrom === myBareJid
    const conversationId = isOutgoing ? bareTo : bareFrom
    if (!conversationId) return

    const emojiElements = reactionsEl.getChildren('reaction')
    const emojis = emojiElements.map(el => el.getText()).filter(Boolean) as string[]

    // Extract XEP-0203 delay timestamp if present (offline-queued or replayed reactions).
    const delayEl = stanza.getChild('delay', NS_DELAY)
    const stamp = delayEl?.attrs.stamp
    const timestamp = stamp ? new Date(stamp) : undefined

    // A delay stamp marks a reaction that was stored and replayed — MUC history on
    // re-join or offline-queued delivery on reconnect — not something happening now.
    // Treat only undelayed reactions as live so the app doesn't fire a burst of
    // reaction notifications after a reconnect (mirrors MAM replay, which is never live).
    const isLive = !timestamp

    // SDK events only - bindings call store methods
    if (type === 'groupchat') {
      const roomNick = getResource(from)
      if (roomNick) {
        const occupantId = privately ? stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id : undefined
        const whisper = privately ? { whisperWith: roomNick, ...(occupantId && { whisperWithOccupantId: occupantId }) } : undefined
        this.deps.emitSDK('room:reactions', { roomJid: conversationId, messageId, reactorNick: roomNick, emojis, isLive, ...(timestamp && { timestamp }), ...(whisper && { whisper }) })
      }
    } else {
      this.deps.emitSDK('chat:reactions', { conversationId, messageId, reactorJid: bareFrom, emojis, isLive,
        ...signalAuthentication(readStashedSecurityContext(stanza)), ...(timestamp && { timestamp }) })
    }
  }

  private handleFastening(stanza: Element, applyToEl: Element, bareFrom: string, bareTo: string | undefined, type: string, isSentCarbon: boolean): void {
    const messageId = applyToEl.attrs.id
    if (!messageId) return

    const myBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const isOutgoing = isSentCarbon || bareFrom === myBareJid
    const conversationId = isOutgoing ? bareTo : bareFrom
    if (!conversationId) return

    const linkPreview = parseOgpFastening(applyToEl)
    if (linkPreview) {
      // SDK event only - binding calls store.updateMessage
      if (type === 'groupchat') {
        this.deps.emitSDK('room:message-updated', { roomJid: conversationId, messageId, updates: { linkPreview } })
      } else {
        this.deps.emitSDK('chat:message-updated', { conversationId, messageId, updates: { linkPreview },
          ...signalAuthentication(readStashedSecurityContext(stanza)) })
      }
    }
  }

  /**
   * XEP-0421: in a MUC the occupant-id is the stable, unforgeable author
   * identity — the full room JID is nick-based and a nick can be reassigned to
   * a different occupant once the author leaves. Prefer occupant-id when BOTH
   * the stored message and the incoming stanza carry one; otherwise fall back to
   * the full MUC JID (older servers / no XEP-0421 support). XEP-0424 mandates
   * this occupant-id check for retractions; we apply the same gate to corrections.
   */
  private isSameMucAuthor(original: RoomMessage, from: string, senderOccupantId: string | undefined): boolean {
    if (original.occupantId && senderOccupantId) {
      return original.occupantId === senderOccupantId
    }
    return original.from === from
  }

  /**
   * Make a refused edit an ordinary message. A standalone correction takes the id
   * of the message it names, which would merge it into the encrypted original.
   */
  private detachRefusedEdit(stanza: Element): false {
    stanza.children = stanza.children.filter(child => typeof child === 'string' || !child.is('replace', NS_CORRECTION))
    return false
  }

  /**
   * Apply an incoming XEP-0308 correction.
   *
   * @returns false when the stanza corrects nothing here and the caller should
   *   treat it as a new message. That includes a cleartext edit of an encrypted
   *   message: it stays visible, but beside the encrypted text and without a lock.
   */
  private handleIncomingCorrection(stanza: Element, originalId: string, from: string, bareFrom: string, bareTo: string | undefined, body: string, type: string, isSentCarbon: boolean, delayEl?: Element, onMissing?: () => void): boolean {
    const myBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const isOutgoing = isSentCarbon || bareFrom === myBareJid
    const conversationId = isOutgoing ? bareTo : bareFrom
    if (!conversationId) return false

    // Capture the correction stanza's own stanza-id so replies referencing
    // the corrected version's archive entry can resolve to the original message.
    // XEP-0359: pick the id stamped by the relevant archive — the room itself
    // for MUC, our own archive (bare JID) for 1:1.
    const correctionExpectedBy = type === 'groupchat' ? conversationId : myBareJid
    const correctionStanzaId = parseStanzaId(stanza, correctionExpectedBy)

    if (!this.deps.stores) return false
    const scope = captureStorageScope()
    const jid = this.deps.getCurrentJid()
    const manager = this.deps.getE2EEManager?.()
    const onCorrectionMissing = onMissing ? (reason?: 'refused') => {
      if (!scope.isCurrent() || jid !== this.deps.getCurrentJid() || manager !== this.deps.getE2EEManager?.()) return
      if (reason === 'refused') this.detachRefusedEdit(stanza)
      onMissing()
    } : undefined
    if (type === 'groupchat') {
      const candidate = this.deps.stores.room.getMessage(conversationId, originalId)
      const senderOccupantId = stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id
      const original = candidate && this.isSameMucAuthor(candidate, from, senderOccupantId) ? candidate : undefined
      if (!original && !onMissing) return false
      const updates = this.correctionUpdates(stanza, body, original, delayEl, correctionStanzaId, correctionExpectedBy, true)
      if (original && updates && refusesCleartextEdit(original, updates, scope.jid)) return this.detachRefusedEdit(stanza)
      if (updates) {
        shareInboundRecovery(stanza, updates)
        this.deps.emitSDK('room:message-updated', {
          roomJid: conversationId, messageId: originalId, updates,
          correctionActor: { actorJid: from, actorOccupantId: senderOccupantId }, ...(!original && { onCorrectionMissing }),
          onCorrectionResolved: this.mamModule.correctionCompletion(conversationId, true, updates.correctionRevision),
        })
      }
    } else {
      const candidate = this.deps.stores.chat.getMessage(conversationId, originalId)
      const original = candidate?.from === bareFrom ? candidate : undefined
      if (!original && !onMissing) return false
      const updates = this.correctionUpdates(stanza, body, original, delayEl, correctionStanzaId, correctionExpectedBy)
      if (original && updates && refusesCleartextEdit(original, updates, scope.jid)) return this.detachRefusedEdit(stanza)
      if (updates) {
        shareInboundRecovery(stanza, updates)
        this.deps.emitSDK('chat:message-updated', {
          conversationId, messageId: originalId, updates, correctionActor: { actorJid: bareFrom }, ...(!original && { onCorrectionMissing }),
          onCorrectionResolved: this.mamModule.correctionCompletion(conversationId, false, updates.correctionRevision),
        })
      }
    }
    return true
  }

  /**
   * The updates an incoming XEP-0308 correction contributes to its target.
   *
   * The correction's own stanza-id is always recorded, even when the target
   * already holds a newer revision: a reply or retraction may name the
   * superseded revision's archive entry and must keep resolving.
   */
  private correctionUpdates(
    stanza: Element,
    body: string,
    original: StoredMessage | StoredRoomMessage | undefined,
    delayEl: Element | undefined,
    correctionStanzaId: string | undefined,
    expectedStanzaIdBy: string,
    room = false,
  ): (Partial<StoredMessage> & Partial<StoredRoomMessage>) | undefined {
    const authoredAt = readStashedAuthoredAt(stanza)
    const correctionData = this.correctionReceipts.withOrder(stanza, applyCorrection(stanza, body, original?.originalBody ?? original?.body ?? '', {
      ...(delayEl && { delayEl }),
      ...(authoredAt && { authoredAt }),
      expectedStanzaIdBy,
      room,
    }))
    if (correctionStanzaId) {
      correctionData.correctionStanzaIds = withCorrectionStanzaId(original ? getCorrectionStanzaIds(original) : undefined, correctionStanzaId)
    }
    return correctionData
  }

  /**
   * XEP-0424: apply an incoming retraction, or defer it when its target is not
   * loaded.
   *
   * Only the ACTIVE conversation keeps its messages resident, so a retraction
   * arriving for a backgrounded conversation — or for a message older than the
   * loaded window — cannot resolve here. That is not a reason to drop it: the
   * store records it and replays it the moment the target loads. In a room one
   * sent to the room is applied only at the archive ID the room gave the target or
   * one of its edits, and a whisper's retraction is checked against the saved
   * history first; a later replay applies either only at the archive ID. A target that
   * IS loaded but was written by someone else, or is encrypted while nothing proves
   * who retracted it, makes the retraction unauthorized and it is dropped outright.
   * In a room the target is the sender's own message in the audience the retraction
   * came through: a whisper retraction (`privately`) names a whisper, a room one a
   * room message.
   */
  private handleIncomingRetraction(stanza: Element, originalId: string, from: string, bareFrom: string, bareTo: string | undefined, type: string, isSentCarbon: boolean, senderOccupantId?: string, privately = false): void {
    const myBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const isOutgoing = isSentCarbon || bareFrom === myBareJid
    const conversationId = isOutgoing ? bareTo : bareFrom
    if (!conversationId) return

    // SDK events only - bindings call store methods
    if (type === 'groupchat') {
      const actor = { actorJid: from, ...(senderOccupantId ? { actorOccupantId: senderOccupantId } : {}) }
      const rows = this.deps.stores?.room.getAllRoomMessages().find(entry => entry.jid === conversationId)?.messages ?? []
      // The window decides alone only at the archive ID; below it the store reads the saved history too.
      const resolution = resolveRoomReference(roomReferenceCandidates(rows, originalId, 'retraction'), {
        audience: { isPrivate: privately }, isAuthor: row => roomMessageAuthor(row, actor),
      })
      const original = resolution.status === 'unique' && resolution.rung === 0 ? resolution.row : undefined
      const retractionData = applyRetraction(!!original)
      if (retractionData && original) {
        shareInboundRecovery(stanza, retractionData)
        this.deps.emitSDK('room:message-updated', { roomJid: conversationId, messageId: originalId, selection: original, updates: retractionData })
      } else if (resolution.status !== 'none' || !resolution.authoritative || resolution.rung !== 0) {
        const pending = {
          roomJid: conversationId,
          targetId: originalId,
          ...actor,
          ...(privately && { isPrivate: true as const }),
        }
        shareInboundRecovery(stanza, pending)
        this.deps.emitSDK('room:retraction-pending', pending)
      }
    } else {
      const original = this.deps.stores?.chat.getMessage(conversationId, originalId)
      const actor = { actorJid: bareFrom, ...signalAuthentication(readStashedSecurityContext(stanza)) }
      const retractionData = applyRetraction(!!original && chatMessageAuthor(original, actor))
      if (retractionData && original) {
        shareInboundRecovery(stanza, retractionData)
        // Several rows can carry `originalId`: name the one checked above. It may also
        // leave memory while the binding waits behind earlier arrivals.
        const { id, stanzaId, originId, ownArchiveId, ownArchiveBy } = original
        const target = { id, stanzaId, originId, ownArchiveId, ownArchiveBy, from: original.from, ...(actor.unauthenticated && { unauthenticated: true }) }
        this.deps.emitSDK('chat:message-updated', { conversationId, messageId: originalId, updates: retractionData, target })
      } else if (!original) {
        const pending = { conversationId, targetId: originalId, ...actor }
        shareInboundRecovery(stanza, pending)
        this.deps.emitSDK('chat:retraction-pending', pending)
      }
    }
  }

  private handleMucInvitation(stanza: Element, from: string): boolean {
    // Mediated Invitation (XEP-0045), checked first: ejabberd also adds a
    // jabber:x:conference element to it, whose sender is the room, not the inviter.
    // For mediated invitations, quickchat marker is INSIDE the <invite> element
    // (so it gets forwarded by the MUC server)
    const mucUser = stanza.getChild('x', NS_MUC_USER)
    const invite = mucUser?.getChild('invite')
    if (invite) {
      const roomJid = from
      // Use inviter JID if present, otherwise fall back to room JID
      // (some servers may omit the from attribute)
      const inviteFrom = invite.attrs.from || roomJid
      const reason = invite.getChildText('reason') || undefined
      const password = mucUser?.getChildText('password') || undefined
      // Detect quickchat from marker element OR fallback to JID naming pattern.
      // The fallback is needed because some MUC servers strip unknown namespaced elements
      // when forwarding invitations.
      const isQuickChat = !!invite.getChild('quickchat', NS_FLUUX) || isQuickChatJid(roomJid)
      if (roomJid) {
        // SDK event only - binding calls store.addMucInvitation
        this.deps.emitSDK('events:room-invitation', {
          roomJid,
          from: inviteFrom,
          reason,
          password,
          isDirect: false,
          isQuickChat,
        })
        return true
      }
    }

    // Direct Invitation (XEP-0249)
    // For direct invitations, quickchat marker is a sibling of <x> (message goes directly to invitee)
    const directInvite = stanza.getChild('x', NS_CONFERENCE)
    if (directInvite) {
      const roomJid = directInvite.attrs.jid
      if (roomJid) {
        // Detect quickchat from marker element OR fallback to JID naming pattern.
        // The fallback is needed because some MUC servers strip unknown namespaced elements
        // when forwarding invitations.
        const isQuickChat = !!stanza.getChild('quickchat', NS_FLUUX) || isQuickChatJid(roomJid)
        // SDK event only - binding calls store.addMucInvitation
        this.deps.emitSDK('events:room-invitation', {
          roomJid,
          from,
          reason: directInvite.attrs.reason,
          password: directInvite.attrs.password,
          isDirect: true,
          isQuickChat,
        })
        return true
      }
    }

    return false
  }

  private processChatMessage(stanza: Element, _from: string, bareFrom: string, bareTo: string | undefined, body: string, isCarbonCopy: boolean, isSentCarbon: boolean, delayEl?: Element): Message | null {
    const myBareJid = getBareJid(this.deps.getCurrentJid() ?? '')
    const isOutgoing = isSentCarbon || bareFrom === myBareJid
    const conversationId = isOutgoing ? bareTo : bareFrom
    if (!conversationId) return null

    // SDK event only - binding calls store.setTyping
    if (!isCarbonCopy) {
      this.deps.emitSDK('chat:typing', { conversationId, jid: bareFrom, isTyping: false })
    }

    const authoredAt = readStashedAuthoredAt(stanza)
    const parsed = parseMessageContent({
      messageEl: stanza,
      body,
      // XEP-0359: the valid stanza-id for a 1:1 message is the one stamped by
      // the user's own archive (bare JID), so it works as a MAM cursor.
      expectedStanzaIdBy: myBareJid,
      ...(delayEl && { delayEl }),
      ...(authoredAt && { authoredAt }),
    })
    const isCorrection = !!stanza.getChild('replace', NS_CORRECTION)

    // For corrections whose target isn't in store: use the replace target ID
    // so subsequent corrections for the same original can find and update this message
    const replaceTargetId = isCorrection ? stanza.getChild('replace', NS_CORRECTION)?.attrs.id : undefined
    // Use stable ID for messages without ID (e.g., from IRC bridges) to enable deduplication
    const messageId = replaceTargetId || stanza.attrs.id || generateStableMessageId(bareFrom, parsed.timestamp, body)

    const securityContext = readMessageSecurityContext(stanza)
    const encryptedPayload = readStashedEncryptedPayload(stanza)
    const unsupportedEncryption = readStashedUnsupportedEncryption(stanza)

    // A non-empty <body> that XEP-0428 fallback stripping reduces to '' (e.g. a
    // reply quote with no new text) would store a blank bubble. Drop it unless it
    // carries an attachment or encrypted payload to render.
    if (!hasRenderableContent({
      processedBody: parsed.processedBody,
      attachment: parsed.attachment,
      hasEncryptedContent: !!encryptedPayload || !!unsupportedEncryption,
      hasForwarded: !!parsed.forwarded,
    })) {
      return null
    }

    const message: Message = {
      type: 'chat',
      id: messageId,
      stanzaId: parsed.stanzaId || undefined,
      ownArchiveId: parsed.ownArchiveId,
      ownArchiveBy: parsed.ownArchiveBy,
      originId: parsed.originId || undefined,
      conversationId,
      from: bareFrom,
      body: parsed.processedBody,
      ...(parsed.references && { references: parsed.references }),
      ...(parsed.forwarded && { forwarded: parsed.forwarded }),
      timestamp: parsed.timestamp,
      isOutgoing,
      ...(parsed.isDelayed && { isDelayed: true }),
      ...(parsed.noStyling && { noStyling: true }),
      ...(parsed.replyTo && { replyTo: parsed.replyTo }),
      ...(parsed.attachment && { attachment: parsed.attachment }),
      ...(isCorrection && this.correctionReceipts.withOrder(stanza, correctionMarks(parsed))),
      ...(securityContext && { securityContext }),
      contentAvailability: readStashedContentAvailability(stanza),
      ...(encryptedPayload && { encryptedPayload }),
      ...(unsupportedEncryption && { unsupportedEncryption }),
    }
    badgeMessageKey(message, stanza)

    if (!isOutgoing && this.deps.stores) {
      // Skip stranger message handling for rooms - they should never be treated as contacts
      if (!this.deps.stores.roster.hasContact(conversationId) && !this.isKnownRoomAddress(conversationId)) {
        // SDK event only - binding calls store.addStrangerMessage
        this.deps.emitSDK('events:stranger-message', { from: conversationId, body: parsed.processedBody })
        return message
      }
    }

    if (this.deps.stores && !this.deps.stores.chat.hasConversation(conversationId)) {
      const rosterContact = this.deps.stores.roster.getContact(conversationId)
      const conversation = { id: conversationId, name: rosterContact?.name || getLocalPart(conversationId), type: 'chat' as const, unreadCount: 0 }
      // SDK event only - binding calls store.addConversation
      this.deps.emitSDK('chat:conversation', { conversation })
    }

    // A resumed stream's resend can repeat a copy the client already stored,
    // so the chat store checks such a resend against the local archive.
    const resentAfterResume = !!message.isDelayed && !isOutgoing
      && this.replayedStanzas.has(stanza)
      && isDelayStampedByOwnServer(stanza, this.deps.getCurrentJid(), delayEl)

    // SDK event only - binding calls store.addMessage
    shareInboundRecovery(stanza, message)
    this.deps.emitSDK('chat:message', { message, isLiveArrival: true, ...(resentAfterResume && { resentAfterResume: true }) })
    return message
  }

  private processRoomMessage(stanza: Element, from: string, bareFrom: string, body: string, _isCarbonCopy: boolean, isSentCarbon: boolean): RoomMessage | null {
    const roomJid = bareFrom
    const nick = getResource(from) || ''
    const room = this.getRoomWithOccupants(roomJid)
    if (!room) return null

    const isOutgoing = roomOutgoing(stanza) ?? (isSentCarbon || isOwnRoomMessage(nick, stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id, roomSelf(room)))
    const roomAuthoredAt = readStashedAuthoredAt(stanza)
    const replay = this.joinHistoryOrders.get(stanza)
    const joinHistoryOrder: JoinHistoryOrder | undefined = replay && roomAuthoredAt && +roomAuthoredAt !== replay.delayTime
      ? ['', replay.order[1]] : replay?.order
    const parsed = parseMessageContent({
      messageEl: stanza,
      body,
      preserveFullReplyToJid: true,
      messageContext: 'room',
      // XEP-0359: in a MUC the archive that matters is the room itself, so the
      // valid stanza-id is the one stamped by the room bare JID.
      expectedStanzaIdBy: roomJid,
      ...(roomAuthoredAt && { authoredAt: roomAuthoredAt }),
    })
    const isCorrection = !!stanza.getChild('replace', NS_CORRECTION)

    // For corrections whose target isn't in store: use the replace target ID
    // so subsequent corrections for the same original can find and update this message
    const replaceTargetId = isCorrection ? stanza.getChild('replace', NS_CORRECTION)?.attrs.id : undefined
    // Use stable ID for messages without ID (e.g., from IRC bridges) to enable deduplication
    const messageId = replaceTargetId || stanza.attrs.id || generateStableMessageId(from, parsed.timestamp, body)

    // XEP-0421: Anonymous Unique Occupant Identifiers
    const occupantId = stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id

    const securityContext = readMessageSecurityContext(stanza)
    const encryptedPayload = readStashedEncryptedPayload(stanza)
    const unsupportedEncryption = readStashedUnsupportedEncryption(stanza)

    // A non-empty <body> that XEP-0428 fallback stripping reduces to '' (e.g. a
    // reply quote with no new text) would store a blank bubble. Drop it unless it
    // carries an attachment, poll, or encrypted payload to render.
    if (!hasRenderableContent({
      processedBody: parsed.processedBody,
      attachment: parsed.attachment,
      hasPoll: !!stanza.getChild('poll', NS_POLL),
      hasPollClosed: !!stanza.getChild('poll-closed', NS_POLL),
      hasEncryptedContent: !!encryptedPayload || !!unsupportedEncryption,
    })) {
      return null
    }

    const message: RoomMessage = {
      type: 'groupchat',
      id: messageId,
      stanzaId: parsed.stanzaId || undefined,
      originId: parsed.originId || undefined,
      roomJid,
      from,
      nick,
      body: parsed.processedBody,
      ...(parsed.references && { references: parsed.references }),
      timestamp: parsed.timestamp,
      receivedAt: new Date(),
      ...(joinHistoryOrder && { joinHistoryOrder }),
      isOutgoing,
      ...(parsed.isDelayed && { isDelayed: true }),
      ...(parsed.noStyling && { noStyling: true }),
      ...(parsed.replyTo && { replyTo: parsed.replyTo }),
      ...(parsed.attachment && { attachment: parsed.attachment }),
      ...(isCorrection && this.correctionReceipts.withOrder(stanza, correctionMarks(parsed))),
      occupantId: occupantId || undefined,
      ...(securityContext && { securityContext }),
      contentAvailability: readStashedContentAvailability(stanza),
      ...(encryptedPayload && { encryptedPayload }),
      ...(unsupportedEncryption && { unsupportedEncryption }),
    }
    badgeMessageKey(message, stanza)

    // Poll detection: check for <poll> or <poll-closed> elements
    const pollEl = stanza.getChild('poll', NS_POLL)
    if (pollEl) {
      const pollData = parsePollElement(pollEl)
      if (pollData) {
        message.poll = pollData
        // Set creator ID from occupant-id if available
        if (occupantId) {
          message.poll.creatorId = occupantId
        }
      }
    }
    const pollClosedEl = stanza.getChild('poll-closed', NS_POLL)
    if (pollClosedEl) {
      const pollClosedData = parsePollClosedElement(pollClosedEl)
      if (pollClosedData) {
        // Verify against the original poll message (if available in store)
        const originalMsg = this.deps.stores?.room.getMessage(roomJid, pollClosedData.pollMessageId)
        if (originalMsg?.poll) {
          if (this.verifyPollClosed(pollClosedData, originalMsg, nick, occupantId)) {
            message.pollClosed = pollClosedData
            this.applyVerifiedPollClosed(roomJid, pollClosedData, message.timestamp)
          } else {
            logWarn(`Poll-closed rejected: verification failed for poll ${pollClosedData.pollMessageId} in ${roomJid}`)
          }
        } else {
          // Original poll not in store — accept on trust, then verify asynchronously via MAM
          message.pollClosed = pollClosedData
          this.deferredPollClosedVerification(roomJid, messageId, pollClosedData, nick, occupantId, message.timestamp)
        }
      }
    }

    // Mentions logic
    if (!isOutgoing) {
      const mentions = this.parseMentions(stanza)
      const isMention = checkForMention(parsed.processedBody, room.nickname)
      const isMentionAll = this.checkForMentionAll(parsed.processedBody, !!stanza.getChild('mention-all', NS_MENTION_ALL))
      
      if (isMention || isMentionAll) {
        message.isMention = true
        message.isMentionAll = isMentionAll
      }
      if (mentions.length > 0) message.mentions = mentions.filter((ref): ref is MentionReference => ref.type === 'mention')
    }

    // A resumed stream's replay that carries a delay stamped only by the
    // account's own server is the resend of a live message this client never
    // acknowledged. The user has not seen it, so it counts unread like the live
    // message it was. It still is not an arrival: it is not notified, and keeps
    // its delay for deduplication.
    const missedLive = !!message.isDelayed && !message.isOutgoing
      && this.replayedStanzas.has(stanza)
      && isDelayStampedByOwnServer(stanza, this.deps.getCurrentJid())

    shareInboundRecovery(stanza, message)
    // SDK event only - binding calls store.addMessage
    this.deps.emitSDK('room:message', {
      roomJid,
      message,
      // XEP-0045 replays recent history on join, and each replayed stanza carries
      // a delay. For a ROOM that marker means history replay — the same reading
      // `notificationState` already documents and relies on — so a replayed
      // message is not an arrival. The 1:1 path is deliberately the opposite:
      // there a delay means offline delivery, which the user has never seen.
      isLiveArrival: !message.isDelayed,
      incrementUnread: !message.isOutgoing,
      incrementMentions: message.isMention,
      ...(missedLive && { treatDelayedAsNew: true }),
    })
    this.trackRoomRetrievalIntegration(message)
    return message
  }

  private trackRoomRetrievalIntegration(message: RoomMessage): void {
    const roomJid = message.roomJid
    // Delayed room/whisper publication can await cache reconciliation after the SDK
    // event returns. Keep this target active through that existing boundary.
    const arrivals = this.deps.stores?.room.waitForMessageArrivals?.(roomJid)
    if (arrivals && (message.isDelayed || this.deps.stores?.connection?.isReceivingReplay?.())) {
      const endUpdate = this.deps.stores?.connection?.beginUpdate?.([`room:${roomJid}`, 'rooms'])
      void arrivals.then(() => endUpdate?.(), () => endUpdate?.())
    }
  }

  /**
   * XEP-0045 §7.5: build a RoomMessage for an incoming/sent private message.
   * Mirrors the core of processRoomMessage but marks the message private
   * (persisted locally, kept off the server archive), and skips public-only
   * concerns (polls, public mention scanning).
   */
  private parseRoomWhisper(
    stanza: Element,
    from: string,
    bareFrom: string,
    body: string,
    isSentCarbon: boolean
  ): RoomMessage | null {
    const roomJid = bareFrom
    const nick = getResource(from) || ''
    const room = this.getRoomWithOccupants(roomJid)
    if (!room) return null

    const isOutgoing = isSentCarbon || isOwnRoomMessage(nick, stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id, roomSelf(room))
    const parsed = parseMessageContent({
      messageEl: stanza,
      body,
      preserveFullReplyToJid: true,
      messageContext: 'room',
    })
    const messageId = stanza.attrs.id || generateStableMessageId(from, parsed.timestamp, body)
    const occupantId = stanza.getChild('occupant-id', NS_OCCUPANT_ID)?.attrs.id

    // whisperWith is always the remote occupant: the sender for incoming, or
    // (rare sent-carbon case) the recipient derived from the `to` resource.
    const whisperWith = isOutgoing ? (getResource(stanza.attrs.to) || nick) : nick
    // Counterpart's stable occupant-id (XEP-0421): the sender's id for an incoming
    // whisper, or the recipient's (looked up by nick) for a sent-carbon echo.
    const whisperWithOccupantId = isOutgoing
      ? room.occupants.get(whisperWith)?.occupantId
      : occupantId

    const message: RoomMessage = {
      type: 'groupchat',
      id: messageId,
      // A private message carries no room-archive stanza-id: it was parsed without
      // an expected archive, so any stanza-id on it belongs to another namespace.
      stanzaId: undefined,
      originId: parsed.originId || undefined,
      roomJid,
      from,
      nick,
      body: parsed.processedBody,
      ...(parsed.references && { references: parsed.references }),
      timestamp: parsed.timestamp,
      receivedAt: new Date(),
      isOutgoing,
      isPrivate: true,
      whisperWith,
      ...(whisperWithOccupantId && { whisperWithOccupantId }),
      ...(parsed.isDelayed && { isDelayed: true }),
      ...(parsed.noStyling && { noStyling: true }),
      ...(parsed.replyTo && { replyTo: parsed.replyTo }),
      ...(parsed.attachment && { attachment: parsed.attachment }),
      occupantId: occupantId || undefined,
    }
    badgeMessageKey(message, stanza)
    return message
  }

  /**
   * Verify a poll-closed message against the original poll data.
   * Checks creator identity, title match, and emoji validity.
   */
  private verifyPollClosed(
    pollClosed: PollClosedData,
    originalMsg: RoomMessage,
    senderNick: string,
    senderOccupantId?: string,
  ): boolean {
    if (!originalMsg.poll) return false
    // Verify the sender is the original poll creator
    const senderIsCreator = (senderOccupantId && originalMsg.occupantId)
      ? senderOccupantId === originalMsg.occupantId
      : senderNick === originalMsg.nick
    // Verify the title matches
    const titleMatches = pollClosed.title === originalMsg.poll.title
    // Verify result emojis are a subset of the original poll options
    const originalEmojis = new Set(originalMsg.poll.options.map(o => o.emoji))
    const emojisMatch = pollClosed.results.every(r => originalEmojis.has(r.emoji))
    return senderIsCreator && titleMatches && emojisMatch
  }

  /**
   * Build a reactions map from results that include voter lists.
   * Returns undefined if no voters are present in any result.
   */
  private buildReactionsFromResults(
    results: { emoji: string; voters?: string[] }[]
  ): Record<string, string[]> | undefined {
    const reactions: Record<string, string[]> = {}
    let hasVoters = false
    for (const r of results) {
      if (r.voters && r.voters.length > 0) {
        reactions[r.emoji] = [...r.voters]
        hasVoters = true
      }
    }
    return hasVoters ? reactions : undefined
  }

  private applyVerifiedPollClosed(roomJid: string, pollClosed: PollClosedData, timestamp: Date): void {
    const updates: Partial<RoomMessage> = { pollClosedAt: timestamp }
    const reactions = this.buildReactionsFromResults(pollClosed.results)
    if (reactions) updates.reactions = reactions
    this.deps.emitSDK('room:message-updated', {
      roomJid,
      messageId: pollClosed.pollMessageId,
      updates,
    })
  }

  /**
   * Asynchronously fetch the original poll via MAM and verify the poll-closed message.
   * If verification fails, remove pollClosed from the message via an update.
   */
  private deferredPollClosedVerification(
    roomJid: string,
    closeMsgId: string,
    pollClosed: PollClosedData,
    senderNick: string,
    senderOccupantId?: string,
    closedTimestamp?: Date,
  ): void {
    const session = this.captureQuery()
    this.mamModule.fetchRoomMessageById(roomJid, pollClosed.pollMessageId).then((originalMsg) => {
      if (!session.isCurrent()) return
      if (!originalMsg?.poll) return // MAM fetch failed or message has no poll — keep trust-based acceptance
      if (!this.verifyPollClosed(pollClosed, originalMsg, senderNick, senderOccupantId)) {
        logWarn(`Poll-closed rejected (deferred): verification failed for poll ${pollClosed.pollMessageId} in ${roomJid}`)
        // Verification failed — remove pollClosed from the message
        this.deps.emitSDK('room:message-updated', {
          roomJid,
          messageId: closeMsgId,
          updates: { pollClosed: undefined },
        })
      } else {
        this.applyVerifiedPollClosed(roomJid, pollClosed, closedTimestamp ?? new Date())
      }
    }).catch(() => {
      // MAM query failed — keep trust-based acceptance
    })
  }

  private parseMentions(stanza: Element): MessageReference[] {
    return parseMessageReferences(stanza) ?? []
  }

  private checkForMentionAll(body: string, hasMentionAllElement: boolean): boolean {
    return hasMentionAllElement || mentionsAll(body)
  }
}

function orderedTextBatch(rows: unknown): Array<{ id: string; body: string }> {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Empty encrypted outbox')
  const ids = new Set<string>()
  return rows.map(row => {
    if (typeof row?.id !== 'string' || !row.id || ids.has(row.id) ||
        typeof row.body !== 'string' || !row.body) throw new Error('Invalid encrypted outbox')
    ids.add(row.id)
    return { id: row.id, body: row.body }
  })
}
