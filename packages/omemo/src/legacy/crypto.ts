import { gcm } from '@noble/ciphers/aes.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { concatBytes, type Rng } from '../primitives/bytes'
import { stripKey } from './wire'

export function signLegacyPreKey(seed: Uint8Array, edPub: Uint8Array, prefixedSpk: Uint8Array): Uint8Array {
  const sig = ed25519.sign(prefixedSpk, seed)
  // Signal v3 stores the Edwards sign bit in the otherwise unused high bit of S.
  sig[63] |= edPub[31] & 0x80
  return sig
}

export function verifyLegacyPreKey(ik: Uint8Array, prefixedSpk: Uint8Array, sig: Uint8Array): boolean {
  if (sig.length !== 64) return false
  try {
    const { Fp } = ed25519.Point
    const u = Fp.fromBytes(stripKey(ik))
    if (!Fp.isValid(u)) return false
    const y = Fp.div(Fp.sub(u, 1n), Fp.add(u, 1n))
    const edPub = Fp.toBytes(y)
    edPub[31] |= sig[63] & 0x80
    const signature = Uint8Array.from(sig)
    signature[63] &= 0x7f
    return ed25519.verify(signature, prefixedSpk, edPub, { zip215: false })
  } catch {
    return false
  }
}

export function encryptLegacyPayload(rng: Rng, content: Uint8Array) {
  const key = rng(16)
  const iv = rng(12)
  const sealed = gcm(key, iv).encrypt(content)
  return { iv, payload: sealed.slice(0, -16), keyMaterial: concatBytes(key, sealed.slice(-16)) }
}

export function decryptLegacyPayload(keyMaterial: Uint8Array, iv: Uint8Array, payload: Uint8Array): Uint8Array {
  if (keyMaterial.length !== 32) throw new Error('invalid legacy payload key and tag length')
  if (iv.length !== 12 && iv.length !== 16) throw new Error('invalid legacy payload IV length')
  return gcm(keyMaterial.subarray(0, 16), iv).decrypt(concatBytes(payload, keyMaterial.subarray(16)))
}
