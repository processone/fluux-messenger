// Intent: the OMEMO trust lifecycle bounds stored skipped keys per session, dropping the oldest first.
import { expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { generateEd25519, generateX25519 } from '../primitives/curve'
import { concatBytes } from '../primitives/bytes'
import { deserializeRatchet, initRatchetInitiator, initRatchetResponder, ratchetDecrypt, ratchetEncrypt, serializeRatchet } from './ratchet'

it('evicts the oldest skipped key across gaps in the same session and keeps the remaining ciphertext readable', () => {
  const rng = (size: number) => crypto.getRandomValues(new Uint8Array(size))
  const secret = rng(32)
  const prekey = generateX25519(rng)
  const ad = concatBytes(generateEd25519(rng).pub, generateEd25519(rng).pub)
  let sender = initRatchetInitiator(secret, prekey.pub, rng)
  let receiver = initRatchetResponder(secret, prekey.priv, prekey.pub)
  receiver.rng = rng
  const bytes = (n: number) => new TextEncoder().encode(`Message ${n}`)
  const sent = Array.from({ length: 1_003 }, (_, n) => {
    const result = ratchetEncrypt(sender, bytes(n), ad)
    sender = result.state
    return result.authMessage
  })
  // Each jump is within the wire counter limit, but together they leave 1,001 skipped keys.
  receiver = ratchetDecrypt(receiver, sent[600], ad).state
  receiver = ratchetDecrypt(receiver, sent[1_002], ad).state
  const reloaded = deserializeRatchet(serializeRatchet(receiver))
  reloaded.rng = rng
  expect(() => ratchetDecrypt(reloaded, sent[0], ad)).toThrowError(expect.objectContaining({ code: 'duplicate' }))
  const next = ratchetDecrypt(reloaded, sent[1], ad)
  expect(next.plaintext).toEqual(bytes(1))
  expect(ratchetDecrypt(next.state, sent[1_001], ad).plaintext).toEqual(bytes(1_001))
  if (process.env.OMEMO_RETENTION_EVIDENCE) {
    writeFileSync(process.env.OMEMO_RETENTION_EVIDENCE, JSON.stringify({
      skippedBeforeBound: 1001, skippedAfterReload: reloaded.skipped.size,
      oldestReadable: 1, latestReadable: 1001,
    }, null, 2))
  }
})
