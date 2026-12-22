import { cbc } from '@noble/ciphers/aes.js'
import { x25519, generateX25519 } from '../primitives/curve'
import { hkdf, hmacSha256 } from '../primitives/hash'
import { concatBytes, bytesEqual } from '../primitives/bytes'
import type { Rng } from '../primitives/bytes'
import { encodeOmemoMessage, decodeOmemoMessage, OMEMO2_MAC_LENGTH } from '../omemo2/wire'
import { OmemoError } from '../errors'
import { encodeLegacyMessage, decodeLegacyMessage } from '../legacy/wire'
import type { OmemoProtocol } from '../protocol'

const ROOT_INFO = new TextEncoder().encode('OMEMO Root Chain')
const MSG_INFO = new TextEncoder().encode('OMEMO Message Key Material')
const LEGACY_ROOT_INFO = new TextEncoder().encode('WhisperRatchet')
const LEGACY_MSG_INFO = new TextEncoder().encode('WhisperMessageKeys')
const LEGACY_MAC_LENGTH = 8
const ZERO32 = new Uint8Array(32)
/**
 * How far one message may move a chain. The counter is read before the MAC, so this bounds the
 * work a forged header can cause (tens of milliseconds). It is wider than the number of keys
 * kept, so a session left far behind can still catch up.
 */
export const MAX_SKIP = 25_000
export const MAX_STORED_SKIPPED_KEYS = 1000
export const MAX_RETIRED_CHAINS = 1000

interface Header {
  dhPub: Uint8Array
  pn: number
  n: number
  crossedAck?: Uint8Array
}

export interface RatchetState {
  rng: Rng
  dhSelfPriv: Uint8Array
  dhSelfPub: Uint8Array
  dhRemote: Uint8Array | null
  rootKey: Uint8Array
  sendChain: Uint8Array | null
  recvChain: Uint8Array | null
  ns: number
  nr: number
  pn: number
  /**
   * dhPubHex -> final receive counter. Retain one public marker per retired
   * receiving chain, not message keys or plaintext, for the newest 1,000 chains.
   * Like the current-chain nr check, this recognizes consumed indices, not fresh
   * authentication of replays. Evicted, replaced-session and already-discarded
   * pre-upgrade chains cannot be recognized through these markers.
   */
  retiredChains: Map<string, number>
  skipped: Map<string, Uint8Array> // `${dhPubHex}:${n}` -> messageKey
}

function kdfRoot(rootKey: Uint8Array, dhOut: Uint8Array, protocol?: OmemoProtocol): { rootKey: Uint8Array; chainKey: Uint8Array } {
  const okm = hkdf(dhOut, rootKey, protocol === 'legacy' ? LEGACY_ROOT_INFO : ROOT_INFO, 64)
  return { rootKey: okm.slice(0, 32), chainKey: okm.slice(32, 64) }
}

// Chain step: mk = HMAC(ck, [0x01]) (DIRECT HMAC output, not further expanded);
// ck' = HMAC(ck, [0x02]).
function nextChainKey(chainKey: Uint8Array): Uint8Array {
  return hmacSha256(chainKey, new Uint8Array([0x02]))
}
function kdfChain(chainKey: Uint8Array): { chainKey: Uint8Array; messageKey: Uint8Array } {
  return { chainKey: nextChainKey(chainKey), messageKey: hmacSha256(chainKey, new Uint8Array([0x01])) }
}

function deriveMsgKeys(mk: Uint8Array, protocol?: OmemoProtocol): { enc: Uint8Array; auth: Uint8Array; iv: Uint8Array } {
  const okm = hkdf(mk, ZERO32, protocol === 'legacy' ? LEGACY_MSG_INFO : MSG_INFO, 80)
  return { enc: okm.slice(0, 32), auth: okm.slice(32, 64), iv: okm.slice(64, 80) }
}

function chainId(dhPub: Uint8Array): string {
  return [...dhPub].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function hexKey(dhPub: Uint8Array, n: number): string {
  return chainId(dhPub) + ':' + n
}

function sealMessage(
  mk: Uint8Array,
  ad: Uint8Array,
  header: Header,
  plaintext: Uint8Array,
  protocol?: OmemoProtocol,
): { mac: Uint8Array; message: Uint8Array } {
  const { enc, auth, iv } = deriveMsgKeys(mk, protocol)
  const ciphertext = cbc(enc, iv).encrypt(plaintext)
  const encode = protocol === 'legacy' ? encodeLegacyMessage : encodeOmemoMessage
  const message = encode({ ...header, ciphertext })
  const mac = hmacSha256(auth, concatBytes(ad, message)).slice(0, protocol === 'legacy' ? LEGACY_MAC_LENGTH : OMEMO2_MAC_LENGTH)
  return { mac, message }
}

function openMessage(
  mk: Uint8Array,
  ad: Uint8Array,
  authMessage: { mac: Uint8Array; message: Uint8Array },
  protocol?: OmemoProtocol,
): Uint8Array {
  const { enc, auth, iv } = deriveMsgKeys(mk, protocol)
  // Verify-before-decrypt: recompute the MAC over ad || message and compare
  // constant-time. Throw BEFORE touching AES-decrypt on mismatch.
  if (!bytesEqual(hmacSha256(auth, concatBytes(ad, authMessage.message)).slice(0, protocol === 'legacy' ? LEGACY_MAC_LENGTH : OMEMO2_MAC_LENGTH), authMessage.mac)) {
    throw new OmemoError('malformed', 'ratchet message authentication failed')
  }
  const parsed = decodeRatchetMessage(authMessage.message, protocol)
  return cbc(enc, iv).decrypt(parsed.ciphertext!)
}

export function decodeRatchetMessage(message: Uint8Array, protocol?: OmemoProtocol) {
  return protocol === 'legacy' ? decodeLegacyMessage(message) : decodeOmemoMessage(message)
}

export function initRatchetInitiator(sharedSecret: Uint8Array, remoteSpkPub: Uint8Array, rng: Rng, protocol?: OmemoProtocol): RatchetState {
  const dh = generateX25519(rng)
  const first = kdfRoot(sharedSecret, x25519.scalarMult(dh.priv, remoteSpkPub), protocol)
  return {
    rng,
    dhSelfPriv: dh.priv,
    dhSelfPub: dh.pub,
    dhRemote: remoteSpkPub,
    rootKey: first.rootKey,
    sendChain: first.chainKey,
    recvChain: null,
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: new Map(),
    retiredChains: new Map(),
  }
}

export function initRatchetResponder(sharedSecret: Uint8Array, spkPriv: Uint8Array, spkPub: Uint8Array): RatchetState {
  return {
    rng: () => new Uint8Array(0),
    dhSelfPriv: spkPriv,
    dhSelfPub: spkPub,
    dhRemote: null,
    rootKey: sharedSecret,
    sendChain: null,
    recvChain: null,
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: new Map(),
    retiredChains: new Map(),
  }
}

export function ratchetEncrypt(
  state: RatchetState,
  plaintext: Uint8Array,
  ad: Uint8Array,
  protocol?: OmemoProtocol,
  crossedAck?: Uint8Array,
): { state: RatchetState; authMessage: { mac: Uint8Array; message: Uint8Array } } {
  const s = { ...state, skipped: new Map(state.skipped) }
  if (!s.sendChain) throw new Error('ratchet: no send chain established')
  const step = kdfChain(s.sendChain)
  s.sendChain = step.chainKey
  const header: Header = { dhPub: s.dhSelfPub, pn: s.pn, n: s.ns, crossedAck }
  s.ns += 1
  return { state: s, authMessage: sealMessage(step.messageKey, ad, header, plaintext, protocol) }
}

/** A message key taken from the receiving chain, and how many chain steps reaching it took. */
export interface ReceivedKey {
  id: string
  messageKey: Uint8Array
  advance: number
}

/** `received` is absent when the message used a key that was already stored. */
export function ratchetDecrypt(
  state: RatchetState,
  authMessage: { mac: Uint8Array; message: Uint8Array },
  ad: Uint8Array,
  protocol?: OmemoProtocol,
): { state: RatchetState; plaintext: Uint8Array; received?: ReceivedKey } {
  const header = decodeRatchetMessage(authMessage.message, protocol)
  let s: RatchetState = { ...state, skipped: new Map(state.skipped), retiredChains: new Map(state.retiredChains) }

  // A previously-skipped (out-of-order) message: consume its stored key exactly once.
  const skipId = hexKey(header.dhPub, header.n)
  const skippedKey = s.skipped.get(skipId)
  if (skippedKey) {
    s.skipped.delete(skipId)
    return { state: s, plaintext: openMessage(skippedKey, ad, authMessage, protocol) }
  }

  // Same sending chain, index already consumed and not held as a skipped key: a replay.
  if (s.dhRemote && bytesEqual(s.dhRemote, header.dhPub) && header.n < s.nr) {
    throw new OmemoError('duplicate', 'ratchet message already consumed')
  }

  // A retired chain must never ratchet backwards. Skipped keys above still own
  // undelivered messages; lower indices without a key have already been consumed.
  const retiredUntil = s.retiredChains.get(chainId(header.dhPub))
  if (retiredUntil !== undefined) {
    if (header.n < retiredUntil) throw new OmemoError('duplicate', 'ratchet message already consumed')
    throw new OmemoError('malformed', 'message exceeds retired ratchet chain')
  }

  let advance = -s.nr
  const isNewRemote = !s.dhRemote || !bytesEqual(s.dhRemote, header.dhPub)
  if (isNewRemote) {
    s = skipMessageKeys(s, header.pn)
    // Signal v3 can report the last index rather than the old chain length. Keep one
    // extra candidate, authenticated on delivery, without widening the normal skip window.
    if (protocol === 'legacy' && s.nr === header.pn) s = skipMessageKeys(s, header.pn + 1)
    if (s.dhRemote) {
      s.retiredChains.set(chainId(s.dhRemote), s.nr)
      if (s.retiredChains.size > MAX_RETIRED_CHAINS) {
        const [chain, until] = s.retiredChains.entries().next().value!
        s.retiredChains.delete(chain)
        // The last index is either consumed or speculative; normal skipped keys
        // precede it and must remain available after the chain marker is gone.
        if (protocol === 'legacy') s.skipped.delete(`${chain}:${until - 1}`)
      }
    }
    advance += s.nr
    s = dhRatchet(s, header.dhPub, protocol)
  }
  s = skipMessageKeys(s, header.n)
  trimSkipped(s.skipped, protocol === 'legacy' ? s.retiredChains : undefined)

  const step = kdfChain(s.recvChain!)
  s.recvChain = step.chainKey
  s.nr += 1
  advance += s.nr
  return {
    state: s,
    plaintext: openMessage(step.messageKey, ad, authMessage, protocol),
    received: { id: skipId, messageKey: step.messageKey, advance },
  }
}

/** The same position, with the message just read still readable like any other skipped one. */
export function keepReceivedKey(state: RatchetState, received: ReceivedKey): RatchetState {
  const skipped = new Map(state.skipped).set(received.id, received.messageKey)
  trimSkipped(skipped)
  return { ...state, skipped }
}

function skipMessageKeys(state: RatchetState, until: number): RatchetState {
  if (state.recvChain === null) return state
  if (state.nr + MAX_SKIP < until) throw new Error('too many skipped messages')
  const s = { ...state, skipped: new Map(state.skipped) }
  while (s.nr < until) {
    if (until - s.nr > MAX_STORED_SKIPPED_KEYS) {
      s.recvChain = nextChainKey(s.recvChain!)
    } else {
      const step = kdfChain(s.recvChain!)
      s.recvChain = step.chainKey
      s.skipped.set(hexKey(s.dhRemote!, s.nr), step.messageKey)
    }
    s.nr += 1
  }
  return s
}

function dhRatchet(state: RatchetState, remoteDhPub: Uint8Array, protocol?: OmemoProtocol): RatchetState {
  const s = { ...state }
  s.pn = s.ns
  s.ns = 0
  s.nr = 0
  s.dhRemote = remoteDhPub
  const recv = kdfRoot(s.rootKey, x25519.scalarMult(s.dhSelfPriv, remoteDhPub), protocol)
  s.rootKey = recv.rootKey
  s.recvChain = recv.chainKey
  const dh = generateX25519(s.rng)
  s.dhSelfPriv = dh.priv
  s.dhSelfPub = dh.pub
  const send = kdfRoot(s.rootKey, x25519.scalarMult(s.dhSelfPriv, remoteDhPub), protocol)
  s.rootKey = send.rootKey
  s.sendChain = send.chainKey
  return s
}

interface SerializableState {
  dhSelfPriv: number[]
  dhSelfPub: number[]
  dhRemote: number[] | null
  rootKey: number[]
  sendChain: number[] | null
  recvChain: number[] | null
  ns: number
  nr: number
  pn: number
  retiredChains?: [string, number][] // absent in sessions written before replay tracking
  skipped: [string, number[]][]
}

export function serializeRatchet(s: RatchetState): Uint8Array {
  const obj: SerializableState = {
    dhSelfPriv: [...s.dhSelfPriv],
    dhSelfPub: [...s.dhSelfPub],
    dhRemote: s.dhRemote ? [...s.dhRemote] : null,
    rootKey: [...s.rootKey],
    sendChain: s.sendChain ? [...s.sendChain] : null,
    recvChain: s.recvChain ? [...s.recvChain] : null,
    ns: s.ns,
    nr: s.nr,
    pn: s.pn,
    retiredChains: [...s.retiredChains.entries()],
    skipped: [...s.skipped.entries()].map(([k, v]) => [k, [...v]]),
  }
  return new TextEncoder().encode(JSON.stringify(obj))
}

function trimSkipped(skipped: Map<string, Uint8Array>, legacyChains?: Map<string, number>): void {
  // A legacy boundary candidate may never have been sent. Prefer evicting it over
  // a key for a known gap, without exceeding the same storage ceiling.
  if (legacyChains && skipped.size > MAX_STORED_SKIPPED_KEYS) {
    for (const [chain, until] of legacyChains) {
      skipped.delete(`${chain}:${until - 1}`)
      if (skipped.size <= MAX_STORED_SKIPPED_KEYS) return
    }
  }
  // Map iteration preserves insertion order across serialization and across DH chains.
  while (skipped.size > MAX_STORED_SKIPPED_KEYS) skipped.delete(skipped.keys().next().value!)
}

export function deserializeRatchet(bytes: Uint8Array): RatchetState {
  const o: SerializableState = JSON.parse(new TextDecoder().decode(bytes))
  const skipped = new Map(o.skipped.map(([k, v]) => [k, Uint8Array.from(v)]))
  trimSkipped(skipped)
  return {
    // Fail-loud stub: any DH-ratchet step before the account layer re-injects the real
    // rng throws instead of silently minting a predictable (all-zero-scalar) keypair.
    rng: () => {
      throw new Error('ratchet: rng not re-injected after deserialize (set state.rng before encrypt/decrypt)')
    },
    dhSelfPriv: Uint8Array.from(o.dhSelfPriv),
    dhSelfPub: Uint8Array.from(o.dhSelfPub),
    dhRemote: o.dhRemote ? Uint8Array.from(o.dhRemote) : null,
    rootKey: Uint8Array.from(o.rootKey),
    sendChain: o.sendChain ? Uint8Array.from(o.sendChain) : null,
    recvChain: o.recvChain ? Uint8Array.from(o.recvChain) : null,
    ns: o.ns,
    nr: o.nr,
    pn: o.pn,
    retiredChains: new Map(o.retiredChains ?? []),
    skipped,
  }
}
