import { expect, it } from 'vitest'
import { OmemoAccount } from '../account/OmemoAccount'
import { concatBytes } from '../primitives/bytes'
import { bytesField, varintField } from '../primitives/protobuf'
import { MemoryStore } from '../store/MemoryStore'
import { assertOmemo2KeyStructure, decodeAuthMessage, decodeKeyExchange, decodeOmemoMessage } from './wire'

it('requires declared OMEMO 2 fields before confirming device omission (FLM-2007)', async () => {
  const rng = (size: number) => crypto.getRandomValues(new Uint8Array(size))
  const alice = await OmemoAccount.create(new MemoryStore(), rng)
  const bob = await OmemoAccount.create(new MemoryStore(), rng)
  const rid = bob.publishableDeviceId()
  await alice.processBundle('bob@example.test', rid, await bob.publishableBundleAsync())
  const sealed = await alice.encrypt([{ jid: 'bob@example.test', deviceIds: [rid] }],
    new TextEncoder().encode('The office opens at nine.'))
  const key = sealed.keys[0]
  expect(key.kex).toBe(true)
  expect(() => assertOmemo2KeyStructure(key.data, true, true)).not.toThrow()
  const exchange = decodeKeyExchange(key.data)
  const auth = decodeAuthMessage(exchange.message)
  const ratchet = decodeOmemoMessage(auth.message)
  const wrapAuth = (message: Uint8Array) => concatBytes(bytesField(1, auth.mac), bytesField(2, message))
  const wrapExchange = (message: Uint8Array) => concatBytes(...exchangeFields.slice(0, -1), bytesField(5, message))
  const exchangeFields = [varintField(1, exchange.pkId), varintField(2, exchange.spkId),
    bytesField(3, exchange.ik), bytesField(4, exchange.ek), bytesField(5, exchange.message)]
  const ratchetFields = [varintField(1, ratchet.n), varintField(2, ratchet.pn),
    bytesField(3, ratchet.dhPub), bytesField(4, ratchet.ciphertext!)]

  const wrongType = [bytesField(1, new Uint8Array(0)), ...ratchetFields.slice(1)]
  const missing = (fields: Uint8Array[], index: number) => concatBytes(...fields.filter((_, i) => i !== index))
  const cases: [string, Uint8Array, boolean][] = [
    ['missing current ratchet counter', wrapAuth(missing(ratchetFields, 0)), false],
    ['missing previous ratchet counter inside exchange', wrapExchange(wrapAuth(missing(ratchetFields, 1))), true],
    ['length-delimited ratchet counter', wrapAuth(concatBytes(...wrongType)), false],
    ['missing one-time prekey ID', missing(exchangeFields, 0), true],
    ['missing signed prekey ID', missing(exchangeFields, 1), true],
  ]
  for (const [description, malformed, kex] of cases) {
    expect(() => assertOmemo2KeyStructure(malformed, kex, true), description).toThrow()
  }
})
