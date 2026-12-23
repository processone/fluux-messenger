// The archive hands the same ciphertext over as often as a server likes, so a readable OMEMO 2
// message carries a name that the host can recognise it by, whatever the server changed around it.
import { expect, it } from 'vitest'
import { parsePayloadEnvelope, serializePayloadEnvelope, type EncryptedPayload } from '@fluux/sdk'
import { b64decode, b64encode } from '@fluux/omemo'
import { xml } from '@xmpp/client'
import { OmemoPlugin } from './OmemoPlugin'
import { createMockPluginContext, type MockNetwork } from './testing/MockPluginContext'
import { dataToElement, elementToData } from './stanzaData'

const alice = 'alice@example.org'
const bob = 'bob@example.org'
const text = (value: string) => new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, value)]))
const body = (value?: Uint8Array) => parsePayloadEnvelope(new TextDecoder().decode(value))?.[0]?.text()

async function ready(jid: string, peer: string, net?: MockNetwork) {
  const { ctx, net: network } = createMockPluginContext(jid, net)
  const plugin = new OmemoPlugin()
  await plugin.init(ctx)
  await plugin.ensureIdentity()
  const chat = await plugin.openConversation({ kind: 'direct', peer })
  return {
    network,
    send: (value: string) => plugin.encrypt(chat, text(value)),
    live: (payload: EncryptedPayload) => plugin.decrypt(chat, plugin.tryClaimInbound(payload.stanzaElement)!),
    archived: (payload: EncryptedPayload) => plugin.decryptArchive(chat, plugin.tryClaimInbound(payload.stanzaElement)!),
  }
}

/** The same message with an extra protobuf field in its outer key data, which no MAC covers. */
function rewrapped(payload: EncryptedPayload): EncryptedPayload {
  const element = dataToElement(payload.stanzaElement)
  for (const keys of element.getChild('header')!.getChildren('keys')) {
    for (const key of keys.getChildren('key')) {
      const extra = Uint8Array.of(...b64decode(key.text()), 15 << 3, 1)
      key.children = [b64encode(extra)]
    }
  }
  return { ...payload, stanzaElement: elementToData(element) }
}

it('names a message the same way in every copy that opens', async () => {
  const sender = await ready(alice, bob)
  const receiver = await ready(bob, alice, sender.network)
  const sent = await sender.send('Meet at noon.')

  const first = await receiver.archived(sent)
  const again = await receiver.archived(rewrapped(sent))
  const live = await receiver.live(rewrapped(sent))
  expect([first, again, live].map(({ plaintext }) => body(plaintext))).toEqual(Array(3).fill('Meet at noon.'))
  const name = first.securityContext.legacyReplayKey
  expect(name).toMatch(/^[A-Za-z0-9+/]{43}=$/)
  expect(again.securityContext.legacyReplayKey).toBe(name)
  expect(live.securityContext.legacyReplayKey).toBe(name)

  // Once consumed it no longer opens, and the claimed name is only a candidate.
  const consumed = await receiver.archived(sent)
  expect(consumed).toMatchObject({ status: 'control-message', securityContext: { legacyReplayCandidate: name } })
  expect(consumed.securityContext).not.toHaveProperty('legacyReplayKey')
})

it('names two messages with the same text differently', async () => {
  const sender = await ready(alice, bob)
  const receiver = await ready(bob, alice, sender.network)
  const names = []
  for (let i = 0; i < 2; i++) names.push((await receiver.live(await sender.send('ok'))).securityContext.legacyReplayKey)
  expect(names[0]).toBeTruthy()
  expect(names[1]).not.toBe(names[0])
})
