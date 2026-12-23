/**
 * A server can deliver a stored ciphertext again under new ids, live or from the archive.
 * The chat keeps one row for it, also after the message was edited. These tests drive the
 * real Chat and MAM modules, store bindings, chat store and message cache.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { xml, type Element } from '@xmpp/client'
import { chatStore } from './chatStore'
import { serialize as serializePayloadEnvelope } from '../core/e2ee/payloadEnvelope'
import * as cache from '../utils/messageCache'
import {
  OWN, PEER, resident, stored, settle, harness, managerWithPlugin, setUpEncryptedConversation, tearDownEncryptedConversation,
} from './encryptedConversation.testHelpers'

const CORRECT = 'urn:xmpp:message-correct:0'
const ciphertext = (...children: Element[]) => Buffer.from(serializePayloadEnvelope(children)).toString('base64')
const original = ciphertext(xml('body', {}, 'genuine'))
const edit = ciphertext(xml('body', {}, 'corrected'), xml('replace', { xmlns: CORRECT, id: 'enc-1' }))
const stanza = (id: string, payload: string) => xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id },
  xml('plain', { xmlns: 'urn:fluux:e2ee-dummy:0' }, payload))

/** A plugin that names each delivery by its ciphertext, as the OMEMO plugin does. */
async function start() {
  const manager = await managerWithPlugin()
  const plugin = manager.getPlugin('dummy-plaintext')!
  const decrypt = vi.mocked(plugin.decrypt).getMockImplementation()!
  vi.mocked(plugin.decrypt).mockImplementation(async (handle, payload, context) => {
    const result = await decrypt(handle, payload, context)
    const name = JSON.stringify(payload.stanzaElement.children)
    return { ...result, securityContext: { ...result.securityContext, legacyReplayKey: name } }
  })
  const { chat, mam, serve } = harness(manager)
  return {
    async live(message: Element) {
      chat.handle(message)
      await chat.whenLiveDecryptsSettled()
      await settle()
    },
    async archive(id: string, message: Element) {
      serve([{ id, message }])
      await mam.queryArchive({ with: PEER, before: '' })
      await settle()
    },
  }
}

beforeEach(setUpEncryptedConversation)
afterEach(tearDownEncryptedConversation)

describe.each(['live', 'archive'] as const)('an encrypted message delivered again, %s, under new ids', (route) => {
  const replay = (host: Awaited<ReturnType<typeof start>>, payload: string) => {
    const message = stanza('replayed-1', payload)
    return route === 'live' ? host.live(message) : host.archive('arch-9', message)
  }

  it('adds no second row', async () => {
    const host = await start()
    await host.archive('arch-1', stanza('enc-1', original))
    await replay(host, original)
    for (const rows of [resident(), await stored()]) expect(rows.map(({ id, body }) => [id, body])).toEqual([['enc-1', 'genuine']])
  })

  it('adds no second row once the message has been edited', async () => {
    const host = await start()
    await host.archive('arch-1', stanza('enc-1', original))
    await host.live(stanza('edit-1', edit))
    await replay(host, original)
    for (const rows of [resident(), await stored()]) expect(rows.map(({ id, body }) => [id, body])).toEqual([['enc-1', 'corrected']])
  })

  it('adds no second row when the edited message is only in the cache', async () => {
    const host = await start()
    await host.archive('arch-1', stanza('enc-1', original))
    chatStore.setState({ messages: new Map() })
    expect(await cache.getMessages('chat', PEER, {})).toHaveLength(1)
    await host.live(stanza('edit-1', edit))
    await replay(host, original)
    expect((await stored()).map(({ id, body }) => [id, body])).toEqual([['enc-1', 'corrected']])
  })

  it('still shows a new message with the same text', async () => {
    const host = await start()
    await host.archive('arch-1', stanza('enc-1', original))
    await replay(host, ciphertext(xml('body', {}, 'genuine'), xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id: 'second' })))
    expect((await stored()).map(({ body }) => body)).toEqual(['genuine', 'genuine'])
  })
})
