import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createIdentity, fingerprint } from '../identity/identity'
import { x25519 } from '../primitives/curve'
import { x3dhInitiator, x3dhResponder } from '../x3dh/x3dh'
import { initRatchetInitiator, initRatchetResponder, MAX_RETIRED_CHAINS, MAX_STORED_SKIPPED_KEYS, ratchetDecrypt, ratchetEncrypt } from '../ratchet/ratchet'
import { decryptLegacyPayload } from './crypto'
import { decodeLegacyAuth, prefixKey } from './wire'

const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'))
const aliceSeed = hex('9d61b19deffd5a60ba844af492ec2cc4' + '4449c5697b326919703bac031cae7f60')
const bobSeed = hex('4ccd089b28ff96da9db6c346ec114e0f' + '5b8a319f35aba624da8cf6ed4fb8a6fb')
const spk = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a')
const ephemeral = hex('4b66e9d4d1b4673c5ad22691957d6af5c11b6421e0ea01d42ca4169e7918ba0d')
const otk = hex('a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4')
const bobSpk = x25519.getPublicKey(spk)
const bobOtk = x25519.getPublicKey(otk)

// FLM-1201 part 4: both X3DH domains must agree with the peer, not just with themselves.
// Keys are from RFC 8032 §7.1 and RFC 7748 §§5.2, 6.1. The secrets were calculated
// independently with Python cryptography (X25519 and HKDF-SHA256).
const vectors = [
  { protocol: 'omemo2', secret: '0688c3e131d7b20919cf8aa75973573d3536473df0b9ef9f0d8c25fd289d9e27', macSize: 16 },
  { protocol: 'legacy', secret: '0bf7f4950bec2ea6ca3cc91d7cf37fe71950422331a58c38abfb4dac3dece803', macSize: 8 },
] as const

function wireIdentity(seed: Uint8Array, protocol: 'omemo2' | 'legacy') {
  const { edPub } = createIdentity(() => seed, 1)
  return protocol === 'legacy' ? prefixKey(fingerprint(edPub)) : edPub
}

const enc = (s: string) => new TextEncoder().encode(s)

describe.each(vectors)('$protocol', ({ protocol, secret, macSize }) => {
  it('derives the agreed X3DH secret from the RFC key fixtures', () => {
    const init = x3dhInitiator({ protocol, identitySeed: aliceSeed, rng: () => ephemeral,
      remoteIdentityEd: wireIdentity(bobSeed, protocol), remoteSignedPreKey: bobSpk, remoteOneTimePreKey: bobOtk })
    const resp = x3dhResponder({ protocol, identitySeed: bobSeed, remoteIdentityEd: wireIdentity(aliceSeed, protocol),
      signedPreKeyPriv: spk, oneTimePreKeyPriv: otk, remoteEphemeral: init.ephemeralPub })
    expect(init.sharedSecret).toEqual(hex(secret))
    expect(resp.sharedSecret).toEqual(hex(secret))
  })

  it('authenticates late messages across a DH turn with the protocol MAC length', () => {
    let counter = 0
    const rng = (n: number) => Uint8Array.from(createHash('sha256').update(`ratchet fixture ${counter++}`).digest().subarray(0, n))
    const aId = wireIdentity(aliceSeed, protocol)
    const bId = wireIdentity(bobSeed, protocol)
    const fromAlice = Uint8Array.of(...aId, ...bId)
    const fromBob = protocol === 'legacy' ? Uint8Array.of(...bId, ...aId) : fromAlice
    const alice = initRatchetInitiator(hex(secret), bobSpk, rng, protocol)
    const bob = initRatchetResponder(hex(secret), spk, bobSpk)
    bob.rng = rng
    const late = ratchetEncrypt(alice, enc('Pick up the tickets.'), fromAlice, protocol)
    expect(late.authMessage.mac).toHaveLength(macSize)
    const next = ratchetEncrypt(late.state, enc('They are at reception.'), fromAlice, protocol)
    const recv = ratchetDecrypt(bob, next.authMessage, fromAlice, protocol)
    expect(recv.plaintext).toEqual(enc('They are at reception.'))
    const reply = ratchetEncrypt(recv.state, enc('On my way.'), fromBob, protocol)
    const a = ratchetDecrypt(next.state, reply.authMessage, fromBob, protocol)
    expect(a.plaintext).toEqual(enc('On my way.'))
    const turn = ratchetEncrypt(a.state, enc('See you outside.'), fromAlice, protocol)
    const b = ratchetDecrypt(reply.state, turn.authMessage, fromAlice, protocol)
    expect(ratchetDecrypt(b.state, late.authMessage, fromAlice, protocol).plaintext).toEqual(enc('Pick up the tickets.'))
  })
})

it('decrypts the last delayed legacy message when Signal v3 reports its inclusive previous index', () => {
  // Independently encoded Signal v3 protobufs with Python cryptography X25519, WhisperRatchet
  // and WhisperMessageKeys HKDF, AES-CBC and HMAC. The new chain reports pn=1, not length=2.
  const first = hex('330a2105ff63fe57bfbf43fa3f563628b149af704d3db625369c49983650347a6a71e00e100018002220bd4b23d43d6d9b40277f6394fb1195c1b0eea504ba88ae258fac21a659d6fcee3a5454fd4d664b4d')
  const delayed = hex('330a2105ff63fe57bfbf43fa3f563628b149af704d3db625369c49983650347a6a71e00e100118002220a51f2b44421f8435a08a81437144c51c40ffc9d17bcae765a379b4b9677ee93eb2e91ba372806875')
  const next = hex('330a21051c9fd88f45606d932a80c71824ae151d15d73e77de38e8e000852e614fae70191000180122100aaed2e1a65c6f0a94df458a05dbad5148da4c5b9d73dc13')
  const protocol = 'legacy'
  const ad = Uint8Array.of(...wireIdentity(aliceSeed, protocol), ...wireIdentity(bobSeed, protocol))
  const receiver = initRatchetResponder(hex(vectors[1].secret), spk, bobSpk)
  const rfcBobScalar = hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb')
  const fresh = createHash('sha256').update('second responder ratchet draw').digest()
  const draws = [rfcBobScalar, Uint8Array.from(fresh)]
  receiver.rng = () => draws.shift()!
  const a = ratchetDecrypt(receiver, decodeLegacyAuth(first), ad, protocol)
  expect(a.plaintext).toEqual(enc('The train is leaving.'))
  const b = ratchetDecrypt(a.state, decodeLegacyAuth(next), ad, protocol)
  expect(b.plaintext).toEqual(enc('I can see you.'))
  const c = ratchetDecrypt(b.state, decodeLegacyAuth(delayed), ad, protocol)
  expect(c.plaintext).toEqual(enc('Meet by the doors.'))
  expect(() => ratchetDecrypt(c.state, decodeLegacyAuth(delayed), ad, protocol)).toThrow('already consumed')
})

it('keeps an ordinary delayed legacy message when speculative keys reach the storage bound', () => {
  const protocol = 'legacy'
  const rng = (n: number) => crypto.getRandomValues(new Uint8Array(n))
  const aId = wireIdentity(aliceSeed, protocol)
  const bId = wireIdentity(bobSeed, protocol)
  const fromAlice = Uint8Array.of(...aId, ...bId)
  const fromBob = Uint8Array.of(...bId, ...aId)
  let alice = initRatchetInitiator(hex(vectors[1].secret), bobSpk, rng, protocol)
  let bob = initRatchetResponder(hex(vectors[1].secret), spk, bobSpk)
  bob.rng = rng
  const delayed = ratchetEncrypt(alice, enc('I picked up the tickets.'), fromAlice, protocol)
  const seen = ratchetEncrypt(delayed.state, enc('I am by the station.'), fromAlice, protocol)
  alice = seen.state
  bob = ratchetDecrypt(bob, seen.authMessage, fromAlice, protocol).state
  // Each in-order turn uses the previous chain's length, so its boundary candidate is never sent.
  for (let turn = 0; turn <= MAX_RETIRED_CHAINS; turn++) {
    const reply = ratchetEncrypt(bob, enc(`Station update ${turn}`), fromBob, protocol)
    alice = ratchetDecrypt(alice, reply.authMessage, fromBob, protocol).state
    const next = ratchetEncrypt(alice, enc(`Reply ${turn}`), fromAlice, protocol)
    alice = next.state
    bob = ratchetDecrypt(reply.state, next.authMessage, fromAlice, protocol).state
  }
  const delivered = ratchetDecrypt(bob, delayed.authMessage, fromAlice, protocol)
  expect(delivered.plaintext).toEqual(enc('I picked up the tickets.'))
  expect(bob.skipped.size).toBeLessThanOrEqual(MAX_STORED_SKIPPED_KEYS)
}, 30_000)

it('authenticates a historical 16-byte legacy IV (FLM-1201 part 4)', () => {
  // AESGCM from Python cryptography, with the key from the NIST GCM examples and no AAD.
  const iv = hex('cafebabefacedbaddecaf88811223344')
  const keyAndTag = hex('feffe9928665731c6d6a8f9467308308' + '8a59f433145713b9371b61bea85f7114')
  const payload = hex('c2836a5c997e558097c55cd64e58dff70758d1ea3321d5a7e2103b725b49')
  expect(decryptLegacyPayload(keyAndTag, iv, payload)).toEqual(enc('The train is on platform four.'))
  iv[0] ^= 1
  expect(() => decryptLegacyPayload(keyAndTag, iv, payload)).toThrow()
})
