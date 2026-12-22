/** A desktop that only ever reads its phone's sent messages from the archive must stay able to read them. */
import { expect, it } from 'vitest'
import { parsePayloadEnvelope, serializePayloadEnvelope } from '@fluux/sdk'
import { xml } from '@xmpp/client'
import { OmemoPlugin } from './OmemoPlugin'
import { createMockPluginContext, type MockNetwork } from './testing/MockPluginContext'

const owner = 'alice@example.org'
const peer = 'bob@example.org'
const text = (value: string) => new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, value)]))
const body = (value?: Uint8Array) => parsePayloadEnvelope(new TextDecoder().decode(value))?.[0]?.text()

async function ready(jid: string, net?: MockNetwork) {
  const { ctx, net: network } = createMockPluginContext(jid, net)
  const plugin = new OmemoPlugin()
  await plugin.init(ctx)
  await plugin.ensureIdentity()
  const chat = await plugin.openConversation({ kind: 'direct', peer: jid === owner ? peer : owner })
  return { ctx, network, plugin, chat }
}

it('reads a thousand archived messages sent from another own device, across a restart, then a live one', async () => {
  const phone = await ready(owner)
  const desktop = await ready(owner, phone.network)
  await ready(peer, phone.network)
  const own = { isSelfOutgoing: true }

  const hello = await desktop.plugin.encrypt(desktop.chat, text('hello'))
  await phone.plugin.decrypt(phone.chat, phone.plugin.tryClaimInbound(hello.stanzaElement)!, own)

  let reader = desktop.plugin
  for (let i = 0; i < 1_050; i++) {
    if (i === 700) {
      await reader.shutdown()
      reader = new OmemoPlugin()
      await reader.init(desktop.ctx)
      await reader.ensureIdentity()
    }
    const sent = await phone.plugin.encrypt(phone.chat, text(`message ${i}`))
    const result = await reader.decryptArchive(desktop.chat, reader.tryClaimInbound(sent.stanzaElement)!, own)
    expect(body(result.plaintext)).toBe(`message ${i}`)
  }
  const live = await phone.plugin.encrypt(phone.chat, text('live'))
  expect(body((await reader.decrypt(desktop.chat, reader.tryClaimInbound(live.stanzaElement)!, own)).plaintext)).toBe('live')
}, 60_000)
