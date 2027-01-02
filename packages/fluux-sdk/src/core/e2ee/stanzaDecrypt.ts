import { isRoomOmemo, knownRoomText, markRoomAuthor, prepareRoomInput, type RoomInput, type RoomText } from './roomOmemo'
import { createBadgeMessageKey } from '../../diagnostics/badgeIdentity'
/**
 * Shared inbound-decrypt step for any message source.
 *
 * Live stanzas (handled by {@link Chat}) and archived stanzas (handled by
 * {@link MAM}) both arrive as `<message>` elements that may carry an
 * E2EE-claimed child plus a XEP-0373 hint body. Historically only the live
 * path decrypted them; MAM would surface the hint body verbatim and the
 * ciphertext was never opened. Both paths now route through
 * {@link decryptStanzaInPlace}, which is the single place that knows how to:
 *
 * - look up a plugin claim,
 * - call {@link E2EEManager.decryptInbound} with the sender as the peer,
 * - strip the encrypted child so the stanza doesn't get re-claimed on a
 *   second pass,
 * - replace the hint `<body>` with the plaintext on success,
 * - keep the sender hint only while decryption is retryable, and show a local
 *   placeholder for unavailable content, with a distinct reason for device omission,
 * - stash the resulting security context on the stanza so downstream
 *   parsers can attach it to the emitted {@link Message}.
 */
import type { BaseMessage } from '../types/message-base'
import { publishDiagnostic, type BadgeDecisionDiagnostic } from '../../diagnostics/channel'
import { getStorageScopeJid } from '../../utils/storageScope'
import { xml } from '@xmpp/client'
import { parse as parseXml } from 'ltx'
import type { Element } from '@xmpp/client'
import { dataToElement, elementToData } from './stanzaAdapter'
import { parse as parsePayloadEnvelope } from './payloadEnvelope'
import type { E2EEManager, SecurityContext } from './index'
import { isE2EEPluginError } from './errors'
import type { DecryptFailureReason, InboundDecryptContext, InboundSource, XMLElementData } from './types'
import type { StoreBindings } from '../types'
import { getBareJid, getDomain } from '../jid'
import { logInfo } from '../logger'
import {
  NS_CARBONS,
  NS_DELAY,
  NS_EME,
  NS_HINTS,
  NS_MUC_USER,
  NS_STANZA_ID,
  NS_REFERENCE,
  NS_FORWARD,
  NS_OOB,
  NS_FILE_METADATA,
  NS_REACTIONS,
  NS_RETRACT,
  NS_FASTEN,
  NS_EASTER_EGG,
  NS_CORRECTION,
  NS_REPLY,
  NS_FALLBACK,
  NS_RECEIPTS,
  NS_CHAT_MARKERS,
  NS_CHATSTATES,
} from '../namespaces'

/**
 * Client-side placeholder body stamped onto a stanza whose decrypt was
 * deferred (key locked / plugin not ready). It doubles as the carrier that
 * keeps the stanza persisted so {@link retryPendingDecrypts} can re-attempt
 * later — `retryPendingDecrypts` matches on this exact string to tell a
 * deferred bodiless-signal placeholder apart from a real message.
 */
export const COULD_NOT_DECRYPT_BODY = '[Encrypted message: could not decrypt]'

/** Client-side placeholder body for a message whose signature was rejected. */
export const MESSAGE_REJECTED_BODY = '[Message rejected: invalid signature]'

/**
 * Bucket an `E2EEPluginError.code` into the reason the UI shows the user.
 *
 * Unknown codes read as `unreadable`, never `key-unavailable`: claiming a cause
 * we have not established is precisely the bug this replaces (#1059), so the
 * fallback has to be the arm that asserts least. A new error code added later
 * degrades to a vague-but-true message rather than a confident-but-wrong one.
 */
export function decryptFailureReasonFor(code: string | undefined): DecryptFailureReason {
  switch (code) {
    case 'signature-failed':
    case 'signature-missing':
      return 'signature-invalid'
    case 'no-session-key':
    case 'key-locked':
    case 'peer-key-missing':
      return 'key-unavailable'
    default:
      return 'unreadable'
  }
}

// Elements permitted inside a decrypted payload envelope. XEP-0374 §2.2
// processes payload children as if they were direct children of the message,
// and Gajim encrypts every child except hints, origin-id and thread, so this
// covers what Fluux and Gajim put there. Anything else is dropped: elements
// only the server or the outer envelope may set (<delay/>, <origin-id/>,
// <stanza-id/>, carbons, MUC markers) must not be injectable by a sender.
// A correction or reply lifted out of the payload goes through the same
// sender and conversation checks as a cleartext one, because both take the
// sender from the stanza envelope rather than from the payload.
const ALLOWED_PAYLOAD_CHILDREN = [
  ['reference', NS_REFERENCE],
  // A forwarded copy of one message; the parser reads only its plain body, sender and time.
  ['forwarded', NS_FORWARD],
  ['x', NS_OOB],
  ['file', NS_FILE_METADATA],
  ['reactions', NS_REACTIONS],
  ['retract', NS_RETRACT],
  ['apply-to', NS_FASTEN],
  ['easter-egg', NS_EASTER_EGG],
  ['replace', NS_CORRECTION],
  ['reply', NS_REPLY],
  ['fallback', NS_FALLBACK],
  ['request', NS_RECEIPTS],
  ['received', NS_RECEIPTS],
  ['markable', NS_CHAT_MARKERS],
  ['received', NS_CHAT_MARKERS],
  ['displayed', NS_CHAT_MARKERS],
  ['acknowledged', NS_CHAT_MARKERS],
  ...['active', 'composing', 'paused', 'inactive', 'gone'].map((state) => [state, NS_CHATSTATES] as const),
] as const

/**
 * An element's name and namespace as the feature parsers resolve them. `<c:replace xmlns:c="…"/>`
 * and `<replace xmlns="…"/>` are the same element to `getChild`, so a check on the raw tag name or
 * `xmlns` attribute would let an intermediary spell its way past it.
 */
type ResolvedElement = Element & { getName?(): string; getNS?(): string | undefined }
const localName = (el: ResolvedElement): string => el.getName?.() ?? el.name.slice(el.name.indexOf(':') + 1)
const namespaceOf = (el: ResolvedElement): string | undefined => el.getNS?.() ?? el.attrs?.xmlns
const isElement = (el: Element, name: string, ns: string): boolean => localName(el) === name && namespaceOf(el) === ns

const isCorrectionMarker = (el: Element): boolean => isElement(el, 'replace', NS_CORRECTION)

/** A reaction, retraction or link preview: it changes another message instead of holding one. */
const isMessageSignal = (el: Element): boolean =>
  isElement(el, 'reactions', NS_REACTIONS) || isElement(el, 'retract', NS_RETRACT) || isElement(el, 'apply-to', NS_FASTEN)

/**
 * A forwarded copy holds text the forwarder chose, a correction marker names the message the
 * decrypted text replaces, and a message signal changes another message, so on an encrypted
 * message only those inside the authenticated payload count. Anything an intermediary appended
 * outside it is dropped.
 */
function dropUnauthenticatedOuterChildren(stanza: Element): void {
  // The marker that hides body text for the copy is dropped with it: only the payload may say which text the copy replaces.
  stanza.children = stanza.children.filter((child) => {
    if (typeof child === 'string') return true
    const el = child as Element
    return !(isElement(el, 'forwarded', NS_FORWARD)
      || isCorrectionMarker(el)
      || isMessageSignal(el)
      || (isElement(el, 'fallback', NS_FALLBACK) && el.attrs?.for === NS_FORWARD))
  })
}

const LEGACY_OMEMO_NAMESPACE = 'eu.siacs.conversations.axolotl'
const OMEMO2_NAMESPACE = 'urn:xmpp:omemo:2'

const isEncryptedEnvelope = (child: Element, ns: string) =>
  isElement(child, 'encrypted', ns)

export function hasStashedLegacyEnvelope(payload: string): boolean {
  try {
    const element = parseXml(payload) as Element
    return isEncryptedEnvelope(element, LEGACY_OMEMO_NAMESPACE) ||
      (element.name === 'message' && element.children.some(child =>
        typeof child !== 'string' && isEncryptedEnvelope(child, LEGACY_OMEMO_NAMESPACE)))
  } catch {
    return false
  }
}

/**
 * Legacy OMEMO authenticates text, not extensions capable of changing existing messages.
 * Once a stanza is decrypted its extensions come from the payload, so they stay.
 */
export function dropUnauthenticatedLegacyExtensions(stanza: Element, selectedLegacy = false): void {
  if ((stanza as unknown as { [DECRYPTED_MARKER]?: boolean })[DECRYPTED_MARKER]) return
  // A deferred wrapper may expose the encrypted child without the live stanza methods.
  const encrypted = (ns: string) => stanza.children.some((child) => typeof child !== 'string' && isEncryptedEnvelope(child, ns))
  if (!encrypted(LEGACY_OMEMO_NAMESPACE)) return
  // OMEMO 2 replies still carry their quote metadata outside the ciphertext.
  const keepReply = !selectedLegacy && encrypted(OMEMO2_NAMESPACE)
  stanza.children = stanza.children.filter((child) => typeof child === 'string' ||
    !ALLOWED_PAYLOAD_CHILDREN.some(([name, ns]) => child.is(name, ns)) ||
    (keepReply && (child.is('reply', NS_REPLY) || (child.is('fallback', NS_FALLBACK) && child.attrs.for === NS_REPLY))))
}

function isAllowedPayloadChild(child: Element): boolean {
  if (localName(child) === 'body') return true
  return ALLOWED_PAYLOAD_CHILDREN.some(([name, ns]) => isElement(child, name, ns))
}

/**
 * Identity under which a payload child supersedes a cleartext sibling. The
 * authenticated copy wins, so a cleartext `<replace/>` cannot redirect a
 * correction the payload names. Fallbacks are told apart by the feature they
 * describe: a payload reply fallback leaves a cleartext fallback for another
 * feature in place.
 */
function supersedeKey(child: Element): string {
  const name = localName(child)
  if (name === 'body') return 'body'
  const key = `${name}\0${namespaceOf(child) ?? ''}`
  return name === 'fallback' ? `${key}\0${child.attrs?.for ?? ''}` : key
}

const DECRYPTED_MARKER = '__e2eeDecrypted'
const SECURITY_CONTEXT_STASH = '__securityContext'
const AUTHORED_AT_STASH = '__authoredAt'
const ENCRYPTED_PAYLOAD_STASH = '__encryptedPayload'
const CONTENT_AVAILABILITY_STASH = '__contentAvailability'

/**
 * Result of {@link decryptStanzaInPlace}. `attempted` is true whenever a
 * plugin claimed one of the stanza's children — regardless of whether the
 * decrypt itself succeeded. Callers use it to decide whether the security
 * context stash should be consulted.
 */
export interface DecryptInPlaceResult {
  attempted: boolean
  legacyBodyOnly?: true
  chatControl?: 'legacy' | 'omemo2-transport'
  contentAvailability?: BaseMessage['contentAvailability']
  securityContext?: SecurityContext
  /**
   * Sender-attested composition time recovered from inside the decrypted
   * envelope (e.g. XEP-0373 §4.1 `<time stamp='…'/>`). Callers that care
   * about authentic timestamps — message list ordering, MAM replay —
   * should prefer this over the stanza's `<delay/>` or arrival time.
   */
  authoredAt?: Date
  /**
   * Serialized XML of the `<message>` after legacy extension filtering and
   * before ciphertext removal, present when:
   * - a plugin claimed the stanza but decrypt failed (e.g. key locked), or
   * - decrypt succeeded but the signature could not be verified yet
   *   (deferred re-verification), or
   * - an EME hint was present but no plugin is registered yet (deferred retry).
   * The whole stanza — not just the encrypted child — is kept so that outer
   * cleartext context (XEP-0461 `<reply>`, XEP-0428 `<fallback>` ranges,
   * XEP-0066 OOB) survives until the retry, which re-runs the normal parse.
   * Stashes persisted before this format hold just the encrypted child;
   * {@link XMPPClient.retryPendingDecrypts} handles both shapes.
   * Mutually exclusive with `unsupportedEncryption`.
   */
  encryptedPayloadXml?: string
  /**
   * Set when decrypt succeeded but the signature could not be checked yet
   * (the sender's key is not cached). The stanza holds the plaintext and
   * `encryptedPayloadXml` the original, kept for the later signature check.
   */
  awaitsVerification?: true
  /**
   * Set when the stanza is encrypted with a protocol this client has no plugin
   * for (e.g. OMEMO when only OpenPGP is wired). Mutually exclusive with
   * `encryptedPayloadXml`. Callers tag the message and surface its fallback
   * `<body>` instead of a decrypt-failure placeholder.
   */
  unsupportedEncryption?: { namespace: string; name: string }
}

type DecryptOptions = RoomInput & {
  isSelfOutgoing?: boolean
  presenceHidden?: boolean
  canRepairRoomSession?: (author: string) => boolean
  canRepairDirectSession?: () => boolean
  archiveTimestamp?: Date
  entityKind?: 'chat' | 'room'
  onDecryptStart?: () => void
}

function waitForRoomAuthor(stanza: Element): DecryptInPlaceResult {
  const encryptedPayloadXml = stanza.toString()
  stashPayload(stanza, encryptedPayloadXml)
  stanza.children = stanza.children.filter(c => typeof c !== 'string' && localName(c) !== 'encrypted')
  stanza.children.push(xml('body', {}, COULD_NOT_DECRYPT_BODY))
  const contentAvailability = { state: 'waiting' as const }
  Object.assign(stanza, { [DECRYPTED_MARKER]: true, [CONTENT_AVAILABILITY_STASH]: contentAvailability })
  return { attempted: false, contentAvailability, encryptedPayloadXml }
}

export function deferRoomOmemo(stanza: Element, room: string, source: InboundSource, options: RoomInput,
  manager?: E2EEManager | null) {
  // A host with no OMEMO support retains the ordinary unsupported-method hint.
  if (manager && isUnsupportedNamespace(manager, OMEMO2_NAMESPACE)) {
    recordUnclaimedEME(stanza, manager, { peer: room, source, entityKind: 'room' })
    return
  }
  prepareRoomInput(stanza, room, source, options)
  return waitForRoomAuthor(stanza)
}

// A live copy and a MAM page can overlap before either has reached the store.
interface RoomRead {
  result: DecryptInPlaceResult
  text?: RoomText
}
const opening = new WeakMap<E2EEManager, Map<string, Promise<RoomRead>>>()

function restoreRoomText(stanza: Element, text: RoomText): DecryptInPlaceResult {
  stanza.children = stanza.children.filter(c => typeof c !== 'string' && localName(c) !== 'encrypted')
  stanza.children.push(xml('body', {}, text.body))
  restoreArchiveSignalContext(stanza, text.securityContext, text.authoredAt)
  const contentAvailability = { state: 'ready' as const }
  Object.assign(stanza, { [CONTENT_AVAILABILITY_STASH]: contentAvailability })
  return { attempted: true, securityContext: text.securityContext, contentAvailability, authoredAt: text.authoredAt }
}

/**
 * Mutates `stanza` so that, if an E2EE plugin claims one of its children,
 * the stanza is decrypted in place and tagged with a security context.
 *
 * @param stanza - The `<message>` element (live or MAM-forwarded).
 * @param manager - The registered E2EE manager.
 * @param senderPeer - Bare JID of the **conversation peer** whose handle the
 *   plugin should open. For received messages this is `bareFrom`; for
 *   self-outgoing entries (XEP-0280 sent carbons, XEP-0313 MAM self-replays)
 *   it's the recipient (`bareTo`) — callers are responsible for that mapping.
 *   Pair the `bareTo` mapping with `options.isSelfOutgoing = true` so the
 *   plugin can invert its peer-key / reflection checks.
 * @param source - `'live'` for freshly-delivered stanzas, `'archive'` for
 *   stanzas replayed from XEP-0313 MAM. Routing through the archive path
 *   lets ratcheting plugins (OMEMO/MLS) decrypt history without advancing
 *   their live session state; stateless plugins (OpenPGP) see no
 *   difference. Defaults to `'live'` for backwards compatibility.
 * @param options - Optional context forwarded to the plugin's `decrypt`
 *   call. `isSelfOutgoing` signals that we are decrypting one of our own
 *   messages (sent-carbon or self-MAM-replay) and the plugin should branch
 *   its sender-key / envelope-addressees logic accordingly.
 */
export async function decryptStanzaInPlace(
  stanza: Element,
  manager: E2EEManager,
  senderPeer: string,
  source: InboundSource = 'live',
  options: DecryptOptions = {},
): Promise<DecryptInPlaceResult> {
  if (isRoomOmemo(stanza) && !manager.roomOmemo) {
    // The OMEMO plugin may be registered for direct chats; room text still shows the sender's fallback body.
    const disposition = recordUnclaimedEME(stanza, true, { peer: senderPeer, source, entityKind: 'room' })
    return disposition.kind === 'unsupported' ? { attempted: false, unsupportedEncryption: disposition.info } : { attempted: false }
  }
  if (!isRoomOmemo(stanza) || (!stanzaHasE2EEClaim(stanza, manager) && isUnsupportedNamespace(manager, OMEMO2_NAMESPACE))) {
    return decryptContent(stanza, manager, senderPeer, source, options)
  }
  const { sender, id, origin } = prepareRoomInput(stanza, senderPeer, source, options)
  if (!sender) return waitForRoomAuthor(stanza)
  markRoomAuthor(stanza, sender === manager.getAccountJid())
  const pending = opening.get(manager) ?? new Map<string, Promise<RoomRead>>()
  opening.set(manager, pending)
  const key = JSON.stringify([senderPeer, id, sender])
  const existing = id && pending.get(key)
  if (existing) {
    const { text } = await existing
    return text ? restoreRoomText(stanza, text) : waitForRoomAuthor(stanza)
  }
  const run = async (): Promise<RoomRead> => {
    const known = await knownRoomText(manager, stanza, senderPeer, sender, id, origin, options.roomStore)
    if (known) return { text: known, result: restoreRoomText(stanza, known) }
    if (!stanzaHasE2EEClaim(stanza, manager)) return { result: waitForRoomAuthor(stanza) }
    const result = await decryptContent(stanza, manager, senderPeer, source, {
      ...options, entityKind: 'room', presenceHidden: true, isSelfOutgoing: false, roomSender: sender,
    })
    const body = stanza.getChildText('body')
    const text = body && result.contentAvailability?.state === 'ready' && result.securityContext?.authenticatedDevice
      ? { body, securityContext: result.securityContext, authoredAt: result.authoredAt } : undefined
    return { result, text }
  }
  const task = run()
  if (id) pending.set(key, task)
  try { return (await task).result } finally {
    if (pending.get(key) === task) pending.delete(key)
  }
}

async function decryptContent(stanza: Element, manager: E2EEManager, senderPeer: string, source: InboundSource,
  options: DecryptOptions & { roomSender?: string }): Promise<DecryptInPlaceResult> {
  const accountScope = getStorageScopeJid() ?? ''
  const entityKind = options?.entityKind ?? (stanza.attrs.type === 'groupchat' ? 'room' : 'chat')
  const report = (phase: BadgeDecisionDiagnostic['phase'], status: BadgeDecisionDiagnostic['status']) => {
    publishDiagnostic('badge-decision', () => ({ kind: 'badge-decision', phase, status,
      entityKind, entityId: senderPeer,
      messageKey: createBadgeMessageKey(stanza), accountScope, source,
    }), undefined)
  }
  const marked = stanza as unknown as {
    [DECRYPTED_MARKER]?: boolean
    [SECURITY_CONTEXT_STASH]?: SecurityContext
    [AUTHORED_AT_STASH]?: Date
    [CONTENT_AVAILABILITY_STASH]?: BaseMessage['contentAvailability']
  }
  if (marked[DECRYPTED_MARKER]) {
    return {
      attempted: true,
      contentAvailability: readStashedContentAvailability(stanza),
      ...(marked[SECURITY_CONTEXT_STASH] && {
        securityContext: marked[SECURITY_CONTEXT_STASH],
      }),
      ...(marked[AUTHORED_AT_STASH] && {
        authoredAt: marked[AUTHORED_AT_STASH],
      }),
    }
  }

  dropUnauthenticatedLegacyExtensions(stanza)

  let claim: ReturnType<E2EEManager['claimInbound']> = null
  const encryptedChildren: Element[] = []
  const envelopes: XMLElementData[] = []
  for (const child of stanza.children) {
    if (typeof child === 'string') continue
    const childEl = child as Element
    const c = manager.claimInbound(elementToData(childEl))
    if (c && (!claim || (claim.plugin === c.plugin && c.plugin.selectInboundEnvelope))) {
      claim ??= c
      encryptedChildren.push(childEl)
      envelopes.push(c.payload.stanzaElement)
      if (!c.plugin.selectInboundEnvelope) break
    }
  }
  if (!claim) {
    // No plugin claimed. recordUnclaimedEME tells apart "E2EE not ready yet"
    // (no plugin registered — stash for deferred retry) from "protocol we have
    // no plugin for" (e.g. OMEMO when only OpenPGP is wired — surface the
    // sender's XEP-0380 fallback <body> with an unsupported-method tag).
    const disposition = recordUnclaimedEME(stanza, manager, { peer: senderPeer, source, entityKind })
    if (disposition.kind === 'retry') {
      return { attempted: false, encryptedPayloadXml: disposition.encryptedPayloadXml }
    }
    if (disposition.kind === 'unsupported') {
      return { attempted: false, unsupportedEncryption: disposition.info }
    }
    return { attempted: false }
  }

  report('decrypt-start', 'pending')
  options?.onDecryptStart?.()

  // Keep the ciphertext and surviving outer context for deferred retry.
  // Legacy extensions were already filtered; a mixed stanza keeps reply metadata
  // until selection determines which envelope carries this device’s key.
  let originalStanzaXml = stanza.toString()
  // Whatever the outcome, these are unauthenticated; the payload's own are added back on success.
  dropUnauthenticatedOuterChildren(stanza)

  let plaintext: string | null = null
  let securityContext: SecurityContext | null = null
  let authoredAt: Date | null = null
  let failureReason: string | null = null
  // The plugin error's `code`, kept alongside the human-readable
  // `failureReason` so both failure paths below can bucket it for display and
  // the diagnostic log can record it verbatim.
  let failureCode: string | undefined
  let prerequisiteWaiting = false
  let terminalFailure: 'malformed' | 'not-addressed' | undefined
  // A retry cannot reopen this message. Only a user decision may start repair.
  let sessionNeedsRepair = false
  // Set when the plugin consumed a control message (key transport, replay): it carries no
  // content, so there is nothing to verify later and nothing to stash or archive.
  let consumedControl = false
  let legacyBodyOnly = false
  let chatControl: DecryptInPlaceResult['chatControl']

  try {
    const messageId = stanza.attrs.id
    const isSelfOutgoing = options?.isSelfOutgoing === true
    const historicalDelivery = options?.historicalDelivery === true
    const presenceHidden = options?.presenceHidden === true
    const fromArchive = source === 'archive' && options?.archiveTimestamp != null
    const fromRetry = source === 'archive' && options?.archiveTimestamp == null
    const context: InboundDecryptContext | undefined =
      messageId || isSelfOutgoing || historicalDelivery || presenceHidden || fromArchive || fromRetry
        ? {
            ...(messageId && { messageId }),
            ...(options.roomSender && { roomSender: options.roomSender }),
            ...(isSelfOutgoing && { isSelfOutgoing: true as const }),
            ...(historicalDelivery && { historicalDelivery: true as const }),
            ...(presenceHidden && { presenceHidden: true as const }),
            ...(fromArchive && {
              fromArchive: true as const,
              archiveTimestamp: options!.archiveTimestamp!,
            }),
            ...(fromRetry && { fromRetry: true as const }),
          }
        : undefined
    const target = options.roomSender ? { kind: 'muc' as const, room: senderPeer, participants: [] }
      : { kind: 'direct' as const, peer: senderPeer }
    const selected = envelopes.length > 1 && claim.plugin.selectInboundEnvelope
      ? await claim.plugin.selectInboundEnvelope(envelopes) : claim.payload.stanzaElement
    const wireElement = encryptedChildren[envelopes.indexOf(selected)] ?? dataToElement(selected)
    legacyBodyOnly = isEncryptedEnvelope(wireElement, LEGACY_OMEMO_NAMESPACE)
    if (legacyBodyOnly) {
      dropUnauthenticatedLegacyExtensions(stanza, true)
      originalStanzaXml = stanza.toString()
    }
    const result =
      source === 'archive'
        ? await manager.decryptArchive(selected, target, context)
        : await manager.decryptInbound(selected, target, context)
    if (result) {
      const status = result.status ?? 'ok'
      if (status === 'not-addressed') {
        const directChat = entityKind === 'chat' && !stanza.getChild('x', NS_MUC_USER)
        terminalFailure = directChat ? 'not-addressed' : 'malformed'
        failureReason = 'OMEMO 2 envelope omitted the local device'
        // No extensions were authenticated. Keep only transport metadata so an outer
        // invitation or other feature child cannot take precedence over the notice.
        if (directChat) {
          stanza.children = stanza.children.filter((child) => typeof child !== 'string' && (
            child.is('delay', NS_DELAY) || child.is('origin-id', NS_STANZA_ID) || child.is('stanza-id', NS_STANZA_ID) ||
            child.is('private', NS_CARBONS) || child.is('no-store', NS_HINTS) || child.is('no-permanent-store', NS_HINTS)
          ))
        }
      } else if (status === 'broken-session') {
        sessionNeedsRepair = true
        failureReason = result.securityContext?.notes?.[0] ?? 'broken session'
        // XEP-0384 §8: detection must never emit a key exchange. Bind the
        // suggestion to the resolved live author, never to the room address.
        const device = result.senderDevice
        const author = options.roomSender
        const expected = author ?? (isSelfOutgoing ? manager.getAccountJid() : senderPeer)
        const { roomStore, canRepairRoomSession, canRepairDirectSession } = options
        if (source === 'live' && !historicalDelivery && claim.plugin.descriptor.id === 'omemo:2' &&
          device?.jid === expected && (device.version === 'legacy' || device.version === 'omemo2') &&
          /^[1-9]\d{0,9}$/.test(device.deviceId) && Number(device.deviceId) <= 0xffffffff) {
          const current = author
            ? () => !!roomStore?.getRoom(senderPeer)?.omemoEligible && !!canRepairRoomSession?.(author)
            : () => entityKind === 'chat' && !presenceHidden && (canRepairDirectSession?.() ?? true)
          if (current()) manager.sessionRepairs.offer(senderPeer, device, current)
        }
      } else {
        // `ok` and `unverifiable` carry plaintext; `control-message` carries
        // none (a key-transport / ratchet-advance message). When plaintext is
        // absent, nothing is decoded and no body is synthesized below — the
        // control message is consumed silently. Trust comes from the plugin's
        // securityContext either way (`unverifiable` reports a reduced trust).
        if (result.plaintext) plaintext = new TextDecoder().decode(result.plaintext)
        if (status === 'control-message') {
          // A control message carries no user content. Everything outside the encrypted
          // element (<body>, OOB attachments, reactions, retractions, replies) is sender- or
          // server-controlled and unauthenticated, so it must reach no feature handler under
          // the plugin's trusted context: consume the stanza here, before dispatch.
          stanza.children = []
          consumedControl = true
          if (entityKind === 'chat') {
            if (legacyBodyOnly) chatControl = 'legacy'
            else if (isEncryptedEnvelope(wireElement, OMEMO2_NAMESPACE) && !wireElement.getChild('payload')) {
              chatControl = 'omemo2-transport'
            }
          }
        }
        securityContext = result.securityContext
        if (result.authoredAt) authoredAt = result.authoredAt
      }
    } else {
      failureReason = 'no plugin claimed the payload'
    }
  } catch (err) {
    failureReason = err instanceof Error ? err.message : String(err)
    failureCode = isE2EEPluginError(err) ? err.code : undefined
    prerequisiteWaiting = isE2EEPluginError(err) && err.kind === 'transient' &&
      ['key-locked', 'timeout', 'server-unreachable', 'server-error', 'signature-not-yet-valid'].includes(err.code)
    if (isE2EEPluginError(err) && (err.code === 'signature-failed' || err.code === 'signature-missing')) {
      securityContext = {
        protocolId: claim.plugin.descriptor.id,
        trust: 'rejected',
        failureReason: decryptFailureReasonFor(failureCode),
        notes: [failureReason],
      }
    } else if (isE2EEPluginError(err) && err.kind === 'permanent' && err.code === 'malformed-data') {
      terminalFailure = 'malformed'
    }
  }

  // Leaving an encrypted element in place would let the caller claim it again on re-entry.
  for (const child of encryptedChildren) {
    const index = stanza.children.indexOf(child)
    if (index >= 0) stanza.children.splice(index, 1)
  }

  if (failureReason !== null) {
    const isRejection = securityContext?.trust === 'rejected'
    const existingBody = stanza.getChild('body')
    const isBodilessSignal = isRejection && !existingBody
    manager
      .getDiagnosticLogger()
      .warn(
        `decrypt failed from ${getDomain(senderPeer)} (${
          isBodilessSignal
            ? 'rejected: invalid signature — bodiless signal dropped'
            : isRejection
              ? 'rejected: invalid signature'
              : terminalFailure
                ? `permanent: ${terminalFailure} — not retried`
                : sessionNeedsRepair
                  ? 'broken session — not retried'
                  : 'retryable'
        }): [${failureCode ?? 'no-code'}] ${failureReason}`,
      )
    if (isRejection) {
      // Signature rejection: the rejection is final, so do NOT stash for
      // deferred retry.
      if (existingBody) {
        // A real message carries a fallback <body> — replace it with a
        // client-side placeholder so the user is warned the message could
        // not be trusted.
        existingBody.children = [MESSAGE_REJECTED_BODY]
      }
      // Otherwise this is a bodiless signal stanza (XEP-0444 reaction,
      // XEP-0424 retraction, fastening): there is no content to show and a
      // forged signature can't be trusted, so drop it entirely. Synthesizing
      // a placeholder body would surface a forged reaction as a ghost text
      // message. The warn above records the drop in the E2EE events log.
    } else {
      // Neither terminal failures nor broken sessions can benefit from a plain retry.
      // Everything else (key locked, plugin missing, etc.) is retryable: stash
      // for deferred retry.
      const noRetry = terminalFailure || sessionNeedsRepair
      if (!noRetry) stashPayload(stanza, originalStanzaXml)
      const existingBody = stanza.getChild('body')
      if (noRetry && existingBody) {
        // The payload won't be opened by a retry, so the sender's XEP-0373
        // fallback <body> (cleartext the sender controls) must not stand in as
        // the message — it would otherwise be shown verbatim forever and
        // counted as a successful decrypt when retryPendingDecrypts re-runs.
        // Replace it with the placeholder, mirroring the signature-rejection
        // path above. A RETRYABLE failure instead keeps the hint: a later
        // successful retry replaces it with the real plaintext.
        existingBody.children = [COULD_NOT_DECRYPT_BODY]
      } else if (!existingBody) {
        stanza.children.push(xml('body', {}, COULD_NOT_DECRYPT_BODY))
      }
      securityContext = {
        protocolId: claim.plugin.descriptor.id,
        trust: 'untrusted',
        failureReason: terminalFailure === 'not-addressed' && entityKind === 'chat'
          ? 'not-addressed' : decryptFailureReasonFor(failureCode),
        notes: [
          terminalFailure
            ? `Could not decrypt (${terminalFailure})`
            : sessionNeedsRepair
              ? 'Could not decrypt (session needs repair)'
              : 'Could not decrypt',
        ],
      }
    }
  }

  // An authenticated device awaiting a trust decision does not need another
  // decrypt. In particular, OMEMO has already consumed the live message key.
  // Untrusted results without that evidence still need signature verification.
  const needsDeferredVerification = failureReason === null && !consumedControl &&
    securityContext?.trust === 'untrusted' && !securityContext.authenticatedDevice
  const payloadChildren = plaintext === null ? null : parsePayloadEnvelope(plaintext)
  // A message signal has no text to show while its signature is unchecked, and applying it
  // would change another message in an unproven name. It stays encrypted until a retry checks it.
  const signalAwaitsVerification = needsDeferredVerification &&
    !!payloadChildren?.some(child => typeof child !== 'string' && isMessageSignal(child as Element))
  if (signalAwaitsVerification) {
    if (!stanza.getChild('body')) stanza.children.push(xml('body', {}, COULD_NOT_DECRYPT_BODY))
  } else if (failureReason === null && plaintext !== null) {
    // Plaintext can come in two shapes. New senders ship an XML payload
    // envelope — `<payload xmlns='jabber:client'>…children…</payload>` —
    // that carries `<body/>` alongside stanza extensions (XEP-0066 OOB,
    // XEP-0446 file-metadata, and in later phases chat states / receipts
    // / reactions / reply). We unwrap those children back onto the stanza
    // root so the existing parsers (parseOobData, chat-state handler, …)
    // continue to work unchanged — the decrypted stanza looks structurally
    // identical to a plaintext stanza carrying the same elements.
    //
    // Legacy senders (including our own code before this change) ship a
    // bare body string as the plaintext. `parsePayloadEnvelope` returns
    // `null` for that shape, and we fall back to replacing just `<body/>`.
    if (payloadChildren) {
      const accepted: Array<Element | string> = []
      for (const child of payloadChildren) {
        if (typeof child === 'string' || isAllowedPayloadChild(child as Element)) {
          accepted.push(child)
        } else {
          manager
            .getDiagnosticLogger()
            .debug(`dropped disallowed payload child <${(child as Element).name}> from ${getDomain(senderPeer)}`)
        }
      }
      // The body hint always yields to the decrypted content, even when the
      // payload carries no body of its own.
      const superseded = new Set(['body'])
      for (const child of accepted) {
        if (typeof child !== 'string') superseded.add(supersedeKey(child))
      }
      stanza.children = stanza.children.filter(
        (child) => typeof child === 'string' || !superseded.has(supersedeKey(child as Element)),
      )
      stanza.children.push(...accepted)
    } else {
      const bodyEl = stanza.getChild('body')
      if (bodyEl) {
        bodyEl.children = [plaintext]
      } else {
        stanza.children.push(xml('body', {}, plaintext))
      }
    }
  }

  if (needsDeferredVerification) {
    stashPayload(stanza, originalStanzaXml)
  }
  // An edit replaces text the user may have trusted, so it needs an author the user trusts. Without
  // one it names no target and is a separate message. An unchecked signature is retried, and the
  // retry applies the edit; an untrusted device has nothing to retry, so its edit stays separate.
  if (failureReason === null && !consumedControl && (securityContext?.trust === 'untrusted' || securityContext?.trust === 'rejected')) {
    stanza.children = stanza.children.filter(child => typeof child === 'string' || !isCorrectionMarker(child as Element))
  }

  const contentAvailability: BaseMessage['contentAvailability'] =
    failureReason !== null || securityContext?.trust === 'rejected'
      ? prerequisiteWaiting ? { state: 'waiting' } : { state: 'failed', reason: securityContext?.failureReason ?? 'unreadable' }
      : { state: signalAwaitsVerification ? 'waiting' : needsDeferredVerification ? 'verification' : 'ready' }
  marked[CONTENT_AVAILABILITY_STASH] = contentAvailability
  if (securityContext) {
    marked[SECURITY_CONTEXT_STASH] = securityContext
  }
  if (authoredAt) {
    marked[AUTHORED_AT_STASH] = authoredAt
  }
  marked[DECRYPTED_MARKER] = true
  report('decrypt-complete', failureReason !== null || securityContext?.trust === 'rejected' ? 'failed' : 'succeeded')

  return {
    attempted: true,
    contentAvailability,
    ...(securityContext && { securityContext }),
    ...(legacyBodyOnly && { legacyBodyOnly: true as const }),
    ...(chatControl && { chatControl }),
    ...(authoredAt && { authoredAt }),
    ...((failureReason !== null && !terminalFailure && !sessionNeedsRepair && securityContext?.trust !== 'rejected' || needsDeferredVerification) && {
      encryptedPayloadXml: originalStanzaXml,
    }),
    ...(needsDeferredVerification && !signalAwaitsVerification && { awaitsVerification: true as const }),
  }
}

// ---------------------------------------------------------------------------
// Conversation-context derivation
// ---------------------------------------------------------------------------

/**
 * From a `<message>` element and the account's own bare JID, derive
 * the conversation peer plus whether this stanza is one of our own
 * outgoing messages being delivered back to us (XEP-0280 sent carbon
 * or XEP-0313 MAM self-replay).
 *
 * The single rule both the live (`Chat`) and archive (`MAM`) paths
 * follow: if the message's bare `from` is our own JID, the message
 * originated from one of our devices — the conversation peer is then
 * the recipient (`to`), and the plugin needs `isSelfOutgoing: true`
 * to invert its sender-key / envelope-addressees checks. Otherwise
 * the peer is the sender (`from`).
 *
 * Centralizing this here is load-bearing: the bug Adrien reported in
 * production was that the live path used the message's `from` as the
 * peer for sent carbons (i.e. our own JID), while the archive path
 * mapped to `to` correctly. Now both call this helper.
 *
 * Note for MUC: room messages have `from = roomJid/nickname` and
 * `to = our-jid/resource`, so `bareFrom !== ownBareJid` — the helper
 * naturally returns `peer = roomJid` and `isSelfOutgoing = false`.
 *
 * @param messageEl - The `<message>` element after carbon unwrapping
 *   (live path) or after MAM `<forwarded>` extraction (archive path).
 * @param ownBareJid - The current account's bare JID. Empty string
 *   disables self-outgoing detection (defensive fallback for callers
 *   that may not yet have a current JID).
 */
export function deriveConversationContext(
  messageEl: Element,
  ownBareJid: string,
): { peer: string; isSelfOutgoing: boolean } {
  const bareFrom = messageEl.attrs.from ? getBareJid(messageEl.attrs.from) : ''
  const bareTo = messageEl.attrs.to ? getBareJid(messageEl.attrs.to) : ''
  const isSelfOutgoing = ownBareJid !== '' && bareFrom === ownBareJid
  return {
    peer: isSelfOutgoing ? bareTo : bareFrom,
    isSelfOutgoing,
  }
}

/**
 * Whether an automatic answer to this message would show our presence to someone who may not see
 * it. Every inbound path must ask before anything is sent without the user. The sender chooses the
 * stanza type, so claiming to be a room exempts nobody, and without a roster nobody is allowed.
 */
export function isPresenceHiddenFrom(
  { peer, isSelfOutgoing }: { peer: string; isSelfOutgoing: boolean },
  ownBareJid: string,
  roster: Pick<StoreBindings['roster'], 'getContact'> | undefined,
): boolean {
  if (isSelfOutgoing || peer === ownBareJid) return false
  const subscription = roster?.getContact(peer)?.subscription
  return subscription !== 'from' && subscription !== 'both'
}

// ---------------------------------------------------------------------------
// Stanza stash helpers
// ---------------------------------------------------------------------------

/**
 * Stash the serialized original `<message>` stanza on a (mutated) stanza for
 * deferred decrypt. See {@link DecryptInPlaceResult.encryptedPayloadXml} for
 * why the whole stanza is kept rather than just the encrypted child.
 */
function stashPayload(stanza: Element, payloadXml: string): void {
  ;(stanza as unknown as { [ENCRYPTED_PAYLOAD_STASH]?: string })[
    ENCRYPTED_PAYLOAD_STASH
  ] = payloadXml
}

// ---------------------------------------------------------------------------
// Unsupported / not-yet-ready encryption classification
// ---------------------------------------------------------------------------

/**
 * Display names for known XEP-0380 EME namespaces, used to label messages
 * encrypted with a protocol this build has no plugin for. Falls back to the
 * EME `name` attribute, then the raw namespace, when not listed here.
 */
const EME_PROTOCOL_NAMES: Record<string, string> = {
  [LEGACY_OMEMO_NAMESPACE]: 'OMEMO',
  [OMEMO2_NAMESPACE]: 'OMEMO 2',
  'urn:xmpp:openpgp:0': 'OpenPGP',
  'jabber:x:encrypted': 'Legacy OpenPGP',
  'urn:xmpp:otr:0': 'OTR',
}

const KNOWN_ENCRYPTION_NAMESPACES = new Set(Object.keys(EME_PROTOCOL_NAMES))

const EME_NAMESPACE_PLUGIN_IDS: Record<string, string> = {
  [LEGACY_OMEMO_NAMESPACE]: 'omemo:2',
  'urn:xmpp:openpgp:0': 'openpgp',
  [OMEMO2_NAMESPACE]: 'omemo:2',
}

/** Plugin id that handles an EME namespace, if any (for supported-vs-unsupported classification). */
export function emePluginIdFor(namespace: string): string | undefined {
  return EME_NAMESPACE_PLUGIN_IDS[namespace]
}

/**
 * Identity of an encryption protocol surfaced to the UI. Structurally mirrors
 * `UnsupportedEncryptionInfo` in the message types; kept separate to avoid an
 * e2ee→types import cycle (same pattern as SecurityContext/MessageSecurityContext).
 */
interface EMEIdentity {
  namespace: string
  name: string
}

/**
 * Outcome of classifying a `<message>` whose encrypted child no plugin claimed.
 * - `retry`: a plugin that may handle this protocol is not ready yet — the
 *   payload is stashed for deferred retry.
 * - `unsupported`: no registered or declared plugin handles this protocol — the
 *   sender's fallback `<body>` should be shown; the message is tagged so the UI
 *   can render an "unsupported method" hint.
 * - `none`: the stanza isn't actually encryption-tagged (cleartext / malformed).
 */
export type UnclaimedEMEDisposition =
  | { kind: 'retry'; encryptedPayloadXml: string }
  | { kind: 'unsupported'; info: EMEIdentity }
  | { kind: 'none' }

const UNSUPPORTED_ENC_STASH = '__unsupportedEncryption'

interface PluginRegistry {
  hasPlugins(): boolean
  getPlugin(id: string): unknown
  hasDeclaredPlugins?(): boolean
  expectsPlugin?(id: string): boolean
}

type UnclaimedEMEPluginState = boolean | PluginRegistry

/**
 * Whether an unclaimed stanza in `namespace` can never be decrypted by this
 * client, so it is unsupported now rather than worth a later retry.
 *
 * With declared plugins the answer is known before registration finishes: only
 * a protocol whose plugin is declared or registered can still be claimed.
 * Without a declaration nothing is known until the first plugin registers, and
 * a protocol whose plugin is registered but failed to claim this exact shape
 * stays retryable.
 */
function isUnsupportedNamespace(state: UnclaimedEMEPluginState, namespace: string): boolean {
  if (typeof state === 'boolean') return state
  const pluginId = emePluginIdFor(namespace)
  if (state.hasDeclaredPlugins?.()) {
    return !pluginId || !state.expectsPlugin?.(pluginId)
  }
  if (!state.hasPlugins()) return false
  return !pluginId || !state.getPlugin(pluginId)
}

/**
 * Locate the encryption namespace + encrypted child of an unclaimed stanza.
 * Prefers the XEP-0380 EME hint; falls back to any child whose own namespace
 * is a known encryption namespace (covers retry stanzas rebuilt from a stashed
 * `<encrypted>` element, which carry no EME hint).
 */
function findEncryptionTarget(
  stanza: Element,
): { namespace: string; child: Element | null; emeName?: string } | null {
  const emeEl = stanza.getChild('encryption', NS_EME)
  const emeNs = emeEl?.attrs.namespace as string | undefined
  const emeName = emeEl?.attrs.name as string | undefined
  for (const child of stanza.children) {
    if (typeof child === 'string') continue
    const childEl = child as Element
    const xmlns = childEl.attrs?.xmlns as string | undefined
    if (!xmlns) continue
    if (emeNs ? xmlns === emeNs : KNOWN_ENCRYPTION_NAMESPACES.has(xmlns)) {
      return { namespace: xmlns, child: childEl, ...(emeName && { emeName }) }
    }
  }
  if (emeNs) return { namespace: emeNs, child: null, ...(emeName && { emeName }) }
  return null
}

/**
 * OMEMO namespaces whose `<encrypted>` element follows the
 * `<header>` + optional `<payload>` shape. Both the legacy siacs namespace and
 * OMEMO 2 use it; OpenPGP (`<openpgp>` wrapping base64 directly) does not.
 */
const OMEMO_NAMESPACES = new Set([LEGACY_OMEMO_NAMESPACE, OMEMO2_NAMESPACE])

/** Does `el` have a direct child element named `name`, whatever its namespace? */
function hasChildElement(el: Element, name: string): boolean {
  return el.children.some(
    (child) => typeof child !== 'string' && (child as Element).name === name,
  )
}

/**
 * Whether this is an XEP-0384 **empty OMEMO message** — an `<encrypted>` with a
 * `<header>` but no `<payload>`.
 *
 * The spec calls them "empty OMEMO messages, which are used in various places
 * throughout the protocol purely to manage sessions and not to transfer
 * content": the ack a device sends back to confirm a session was established,
 * and the heartbeats that forward the ratchet. They encrypt 32 zero-bytes, not
 * anything a human wrote, and every real client consumes them silently (Gajim:
 * `if properties.omemo.payload is None: # Key Transport message`).
 *
 * They carry the `<store/>` hint, so they land in MAM and are replayed on every
 * catch-up. Without this check a build with no OMEMO plugin classifies each one
 * as an unsupported protocol and manufactures a "message encrypted with OMEMO"
 * placeholder — a bubble, a preview and an unread badge for something the
 * sender's client never displayed. Reported in the field as "phantom OMEMO
 * messages": a burst of them arrives across many contacts at once, right after
 * our account announces a new OMEMO device and each peer builds its session.
 *
 * Gated on the `<header>` being present: an element with neither header nor
 * payload is malformed rather than empty, and keeps the visible unsupported
 * treatment instead of disappearing.
 *
 * Note this only ever runs for stanzas **no plugin claimed**. Once an OMEMO
 * plugin is registered it claims the stanza first and reports `control-message`
 * from `decrypt`, which the main path already consumes without a body.
 */
function isEmptyOmemoElement(namespace: string, child: Element | null): boolean {
  if (!child || !OMEMO_NAMESPACES.has(namespace)) return false
  return hasChildElement(child, 'header') && !hasChildElement(child, 'payload')
}

/**
 * Classify and tag an encryption-tagged stanza that no plugin claimed, mutating
 * the stanza with the appropriate stash. See {@link UnclaimedEMEDisposition}.
 *
 * @param pluginState - the E2EE manager, or a bare "a plugin is registered"
 *   flag. See {@link isUnsupportedNamespace} for how it decides between an
 *   unsupported tag and a stash for retry.
 */
export function recordUnclaimedEME(
  stanza: Element,
  pluginState: UnclaimedEMEPluginState,
  diagnostic?: { peer: string; source: InboundSource; entityKind: 'chat' | 'room' },
): UnclaimedEMEDisposition {
  const report = (status: BadgeDecisionDiagnostic['status']) => {
    if (diagnostic) publishDiagnostic('badge-decision', () => ({ kind: 'badge-decision', phase: 'decrypt-complete', status,
      entityKind: diagnostic.entityKind, entityId: diagnostic.peer,
      messageKey: createBadgeMessageKey(stanza), accountScope: getStorageScopeJid() ?? '', source: diagnostic.source,
    }), undefined)
  }
  // The EME hint outlives decryption and is unauthenticated: it cannot reclassify a decrypted stanza.
  if ((stanza as unknown as { [DECRYPTED_MARKER]?: boolean })[DECRYPTED_MARKER]) return { kind: 'none' }
  const target = findEncryptionTarget(stanza)
  if (!target) return { kind: 'none' }

  // Session bookkeeping, not a message — drop before either branch below can
  // turn it into a placeholder. See {@link isEmptyOmemoElement}.
  if (isEmptyOmemoElement(target.namespace, target.child)) {
    report('discarded')
    logInfo(`E2EE: dropped empty OMEMO message (ns=${target.namespace})`)
    return { kind: 'none' }
  }

  if (isUnsupportedNamespace(pluginState, target.namespace)) {
    const name = EME_PROTOCOL_NAMES[target.namespace] ?? target.emeName ?? target.namespace
    const info: EMEIdentity = { namespace: target.namespace, name }
    ;(stanza as unknown as Record<string, EMEIdentity>)[UNSUPPORTED_ENC_STASH] = info
    dropUnauthenticatedOuterChildren(stanza)
    logInfo(`E2EE: message uses unsupported encryption (${name} / ${target.namespace})`)
    report('unsupported')
    return { kind: 'unsupported', info }
  }

  // Not ready yet — stash for retryPendingDecrypts(). The full stanza is
  // kept (not just the encrypted child) so outer cleartext context like
  // XEP-0461 <reply> / XEP-0428 <fallback> ranges survives until the retry.
  if (!target.child) return { kind: 'none' }
  const payloadXml = stanza.toString()
  stashPayload(stanza, payloadXml)
  dropUnauthenticatedOuterChildren(stanza)
  logInfo(`E2EE: stashed encrypted payload (ns=${target.namespace}) for deferred decrypt`)
  report('unavailable')
  return { kind: 'retry', encryptedPayloadXml: payloadXml }
}

/** Read back the unsupported-encryption identity recorded by {@link recordUnclaimedEME}. */
export function readStashedUnsupportedEncryption(stanza: Element): EMEIdentity | undefined {
  return (stanza as unknown as { [UNSUPPORTED_ENC_STASH]?: EMEIdentity })[
    UNSUPPORTED_ENC_STASH
  ]
}

/**
 * Read back the security context that {@link decryptStanzaInPlace} stashed
 * on a stanza. Returns `undefined` for stanzas that were never claimed by a
 * plugin (cleartext messages).
 */
export function readStashedSecurityContext(
  stanza: Element,
): SecurityContext | undefined {
  return (stanza as unknown as { [SECURITY_CONTEXT_STASH]?: SecurityContext })[
    SECURITY_CONTEXT_STASH
  ]
}

/**
 * Read back the sender-attested `authoredAt` timestamp that
 * {@link decryptStanzaInPlace} stashed on a stanza. Returns `undefined`
 * when the stanza wasn't E2EE-claimed, the plugin had no in-envelope
 * timestamp, or decrypt failed.
 */
export function readStashedAuthoredAt(stanza: Element): Date | undefined {
  return (stanza as unknown as { [AUTHORED_AT_STASH]?: Date })[AUTHORED_AT_STASH]
}

/** Settled availability, with legacy deferred ciphertext classified as waiting. */
export function readStashedContentAvailability(stanza: Element): BaseMessage['contentAvailability'] {
  return (stanza as unknown as Record<string, BaseMessage['contentAvailability']>)[CONTENT_AVAILABILITY_STASH]
    ?? (readStashedEncryptedPayload(stanza) ? { state: 'waiting' } : undefined)
}

/**
 * Read back the serialized encrypted payload that was stashed on a stanza
 * because decryption failed or no plugin was available. Returns `undefined`
 * for cleartext messages or successfully-decrypted messages.
 */
export function readStashedEncryptedPayload(stanza: Element): string | undefined {
  return (stanza as unknown as { [ENCRYPTED_PAYLOAD_STASH]?: string })[
    ENCRYPTED_PAYLOAD_STASH
  ]
}

/**
 * Fast synchronous probe: does any child of this stanza look like something
 * a registered E2EE plugin would claim? Used by the live path to decide
 * whether to short-circuit normal processing in favour of the async
 * decrypt-and-reprocess flow. Pure peek — doesn't mutate the stanza or
 * advance any plugin state.
 */
export function stanzaHasE2EEClaim(
  stanza: Element,
  manager: E2EEManager,
): boolean {
  const marked = stanza as unknown as { [DECRYPTED_MARKER]?: boolean }
  if (marked[DECRYPTED_MARKER]) return false
  for (const child of stanza.children) {
    if (typeof child === 'string') continue
    if (manager.claimInbound(elementToData(child as Element))) return true
  }
  return false
}

/**
 * Fast synchronous check: does this stanza carry an XEP-0380 EME hint
 * indicating it's encrypted, regardless of whether any plugin is registered?
 * Used by the live path when no E2EE manager or plugin is available to
 * detect messages that should carry an {@link encryptedPayload} for deferred
 * decryption.
 */
export function stanzaHasEMEHint(stanza: Element): boolean {
  return !!stanza.getChild('encryption', NS_EME)
}

/** Restore only locally authenticated signal metadata, never wire-provided fields. */
export function restoreArchiveSignalContext(stanza: Element, securityContext?: SecurityContext, authoredAt?: Date): void {
  Object.assign(stanza, {
    [DECRYPTED_MARKER]: true,
    [SECURITY_CONTEXT_STASH]: securityContext,
    [AUTHORED_AT_STASH]: authoredAt,
  })
}
