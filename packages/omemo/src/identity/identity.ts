import { generateEd25519, ed25519PubToMontgomery } from '../primitives/curve'
import { xeddsaVerify } from '../primitives/xeddsa'
import { stripKey } from '../legacy/wire'
import { bytesEqual } from '../primitives/bytes'
import type { Rng } from '../primitives/bytes'
import type { IdentityRecord } from '../store/types'

export function createIdentity(rng: Rng, deviceId: number): IdentityRecord {
  const kp = generateEd25519(rng)
  return { edSeed: kp.priv, edPub: kp.pub, deviceId }
}

/** The same Montgomery fingerprint for a 32-byte OMEMO 2 or 0x05-prefixed legacy identity. */
export function fingerprint(identityKey: Uint8Array): Uint8Array {
  return identityKey.length === 32 ? ed25519PubToMontgomery(identityKey) : stripKey(identityKey)
}

export function verifyDeviceLabel(identityKey: Uint8Array, label: string, signature: Uint8Array): boolean {
  return xeddsaVerify(identityKey, new TextEncoder().encode(label), signature)
}

export function sameIdentity(a: Uint8Array, b: Uint8Array): boolean {
  try {
    return bytesEqual(fingerprint(a), fingerprint(b))
  } catch {
    return false
  }
}

export function randomDeviceId(rng: Rng): number {
  const b = rng(4)
  const n = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) & 0x7fffffff
  return n === 0 ? 1 : n
}
