import { describe, expect, it } from 'vitest'
import {
  encodeSasMcaMessage,
  generateSasMcaNumber,
  openSasMcaCommitment,
  sasMcaCode,
  sasMcaCommitment,
  toHex,
} from './sasMca'

// FLM-2145's test vector, reproduced there by a Node sketch and an independent Python run.
const sessionId = '0123456789abcdef0123456789abcdef'
const alice = 'alice@example.com'
const bob = 'bob@example.com'
const fpAlice = 'AAAA1111'.repeat(5)
const fpBob = 'BBBB2222'.repeat(5)
const nA = Uint8Array.from({ length: 32 }, (_, i) => i)
const nB = 12345678
const mA = encodeSasMcaMessage('initiator', { sessionId, initiatorJid: alice, responderJid: bob, fingerprint: fpAlice })
const mB = encodeSasMcaMessage('responder', { sessionId, initiatorJid: alice, responderJid: bob, fingerprint: fpBob })

describe('SAS-MCA math', () => {
  it('reproduces the commitment and the code of the FLM-2145 vector', async () => {
    expect(await sasMcaCommitment(mA, nA)).toBe('158d9efd0419e861e47fd74e44d1b96c964d00ab8dbe23a9930cb1ded2f31f19')
    expect(await sasMcaCode(nA, mB, nB)).toBe('72233847')
  })

  it('frames each field with a two-byte big-endian length', () => {
    const bytes = encodeSasMcaMessage('initiator', { sessionId: 's', initiatorJid: 'a', responderJid: 'b', fingerprint: 'ff' })
    const hex = (text: string) => toHex(new TextEncoder().encode(text))
    expect(toHex(bytes)).toBe(
      `000f${hex('fluux-sas-mca/1')}` + `0009${hex('initiator')}` + `0001${hex('s')}` + `0001${hex('a')}` + `0001${hex('b')}` + `0002${hex('FF')}`,
    )
  })

  it('keeps field boundaries: the same text split between the two JIDs differently gives another message', () => {
    // Without the length prefixes both would be the bytes of "...abc...".
    const a = encodeSasMcaMessage('initiator', { sessionId, initiatorJid: 'ab', responderJid: 'c', fingerprint: fpAlice })
    const b = encodeSasMcaMessage('initiator', { sessionId, initiatorJid: 'a', responderJid: 'bc', fingerprint: fpAlice })
    expect(toHex(a)).not.toBe(toHex(b))
  })

  it('writes the fingerprint in canonical upper case without separators', () => {
    const spaced = encodeSasMcaMessage('initiator', { sessionId, initiatorJid: alice, responderJid: bob, fingerprint: 'aaaa 1111 '.repeat(5).trim() })
    const plain = encodeSasMcaMessage('initiator', { sessionId, initiatorJid: alice, responderJid: bob, fingerprint: fpAlice })
    expect(toHex(spaced)).toBe(toHex(plain))
  })

  it('opens only with the committed secret and message', async () => {
    const commitment = await sasMcaCommitment(mA, nA)
    expect(await openSasMcaCommitment(commitment, mA, nA)).toBe(true)
    expect(await openSasMcaCommitment(commitment, mA, new Uint8Array(32))).toBe(false)
    const swapped = encodeSasMcaMessage('initiator', { sessionId, initiatorJid: alice, responderJid: bob, fingerprint: 'CCCC3333'.repeat(5) })
    expect(await openSasMcaCommitment(commitment, swapped, nA)).toBe(false)
  })

  it('gives a different code when a relay swaps the responder key under the same numbers', async () => {
    const swapped = encodeSasMcaMessage('responder', { sessionId, initiatorJid: alice, responderJid: bob, fingerprint: 'CCCC3333'.repeat(5) })
    expect(await sasMcaCode(nA, swapped, nB)).not.toBe(await sasMcaCode(nA, mB, nB))
  })

  it('refuses a responder number outside [0, 10^8)', async () => {
    await expect(sasMcaCode(nA, mB, 1e8)).rejects.toThrow(RangeError)
    await expect(sasMcaCode(nA, mB, -1)).rejects.toThrow(RangeError)
  })

  it('draws responder numbers below 10^8', () => {
    for (let i = 0; i < 200; i++) {
      const n = generateSasMcaNumber()
      expect(Number.isInteger(n) && n >= 0 && n < 1e8).toBe(true)
    }
  })
})
