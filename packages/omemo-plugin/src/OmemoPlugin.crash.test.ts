// The app can stop at any moment while a first message from a device is read. Whatever was saved by
// then, the message must open when the server delivers it again.
import { describe, expect, it } from 'vitest'
import { xml } from '@xmpp/client'
import { parsePayloadEnvelope, serializePayloadEnvelope, type XMLElementData } from '@fluux/sdk'
import type { OmemoProtocol } from '@fluux/omemo'
import { OmemoPlugin } from './OmemoPlugin'
import { createMockPluginContext, withoutOmemo2 } from './testing/MockPluginContext'

async function firstMessage(version: OmemoProtocol) {
  const alice = createMockPluginContext('alice@x')
  const bob = createMockPluginContext('bob@x', alice.net)
  const plugins = []
  for (const { ctx } of [alice, bob]) {
    if (version === 'legacy') withoutOmemo2(ctx)
    ctx.xmpp.sendStanza = async () => {}
    const plugin = new OmemoPlugin()
    await plugin.init(ctx)
    await plugin.ensureIdentity()
    plugins.push(plugin)
  }
  const [from, at] = plugins
  const body = new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, 'first')]))
  const stanza = (await from.encrypt(await from.openConversation({ kind: 'direct', peer: 'bob@x' }), body)).stanzaElement
  return { bob, at, stanza }
}

async function receive(plugin: OmemoPlugin, stanzaElement: XMLElementData): Promise<string | undefined> {
  const handle = await plugin.openConversation({ kind: 'direct', peer: 'alice@x' })
  const result = await plugin.decrypt(handle, { protocolId: 'omemo:2', stanzaElement })
  return result.plaintext ? parsePayloadEnvelope(new TextDecoder().decode(result.plaintext))![0].text() : result.status
}

describe.each<OmemoProtocol>(['omemo2', 'legacy'])('a first message the app stops on (%s)', (version) => {
  it('opens once when it is delivered again, whichever write was the last', async () => {
    const { bob, stanza } = await firstMessage(version)
    const { storage } = bob.ctx
    const { put, delete: remove } = storage
    const before = new Map(await Promise.all((await storage.list('')).map(async (key) => [key, (await storage.get(key))!] as const)))
    const start = async () => {
      const plugin = new OmemoPlugin()
      await plugin.init(bob.ctx)
      await plugin.ensureIdentity()
      return plugin
    }

    /** Whether reading the message fits in `writes` writes. The app stops at the next one. */
    async function readWithin(writes: number): Promise<boolean> {
      for (const key of await storage.list('')) await storage.delete(key)
      for (const [key, value] of before) await storage.put(key, value)
      const plugin = await start()
      let left = writes
      const guard = <A extends unknown[]>(write: (...args: A) => Promise<void>) => async (...args: A) => {
        if (left-- <= 0) throw new Error('the app stopped')
        await write.apply(storage, args)
      }
      storage.put = guard(put)
      storage.delete = guard(remove)
      const shown = await receive(plugin, stanza).then((text) => text === 'first', () => false)
      storage.put = put
      storage.delete = remove
      return shown
    }

    let writes = 0
    for (; !await readWithin(writes); writes++) {
      const restarted = await start()
      expect(await receive(restarted, stanza), `after ${writes} writes`).toBe('first')
      expect(await receive(restarted, stanza), `after ${writes} writes`).toBe('control-message')
    }
    expect(writes).toBeGreaterThanOrEqual(5)
  }, 20_000)

  it('is shown without waiting for the server to take the new keys', async () => {
    const { bob, at, stanza } = await firstMessage(version)
    let publishing = 0
    bob.ctx.xmpp.publishPEP = async () => { publishing++; return new Promise<never>(() => {}) }
    expect(await Promise.race([receive(at, stanza), new Promise((resolve) => setTimeout(resolve, 2000, 'still waiting'))])).toBe('first')
    await expect.poll(() => publishing).toBeGreaterThan(0)
  })
})
