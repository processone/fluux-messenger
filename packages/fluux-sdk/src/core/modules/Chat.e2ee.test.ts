/**
 * Integration tests for the E2EE wiring in the Chat module.
 *
 * These exercise the full encrypt-on-send / decrypt-on-receive path with the
 * real @xmpp/client builder (no mocking) plus the {@link DummyPlaintextPlugin},
 * so we cover stanza construction, claim routing, and async decrypt-reprocess.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPresenceReader } from '../presenceReader'
import { xml } from '@xmpp/client'
import type { Element } from '@xmpp/client'
import { Chat } from './Chat'
import * as uuid from '../../utils/uuid'
import { sortMessagesByTimestamp } from '../../stores/shared/messageArrayUtils'
import { createMockRoom, createMockStores } from '../test-utils'
import { connectionStore } from '../../stores/connectionStore'
import { MAM } from './MAM'
import type { ModuleDependencies } from './BaseModule'
import {
  E2EEEncryptionRequiredError,
  E2EEPluginError,
  E2EEManager,
  InMemoryStorageBackend,
  type XMPPPrimitives,
} from '../e2ee'
import { parse as parsePayloadEnvelope } from '../e2ee/payloadEnvelope'
import { DummyPlaintextPlugin } from '../e2ee/DummyPlaintextPlugin'
import { setLogSink } from '../logger'
import vm from 'node:vm'
import type {
  BareJID,
  ConversationHandle,
  ConversationTarget,
  DecryptResult,
  E2EEPlugin,
  E2EEProtocolDescriptor,
  EncryptedPayload,
  IdentityInfo,
  PeerSupport,
  PluginContext,
  TrustState,
  VerificationFlow,
  VerificationMethod,
  XMLElementData,
} from '../e2ee/types'

const OX_NS = 'urn:xmpp:openpgp:0'

/**
 * Minimal plugin that claims <openpgp xmlns='urn:xmpp:openpgp:0'> elements
 * and decrypts them to a fixed plaintext. Used to exercise the re-entry path
 * after successful OpenPGP decryption without pulling in real crypto.
 */
class FakeOpenPGPPlugin implements E2EEPlugin {
  readonly descriptor: E2EEProtocolDescriptor = {
    id: 'openpgp',
    displayName: 'OpenPGP (fake)',
    securityLevel: 30,
    features: {
      forwardSecrecy: false,
      postCompromiseSecurity: false,
      multiDevice: true,
      groupChat: false,
      asynchronous: true,
      deniability: false,
    },
  }

  async init(_ctx: PluginContext): Promise<void> {}
  async shutdown(): Promise<void> {}
  async ensureIdentity(): Promise<IdentityInfo> { return { fingerprint: 'fake:fp' } }
  async probePeer(_peer: BareJID): Promise<PeerSupport> { return { supported: true, ttl: 60 } }
  async openConversation(_target: ConversationTarget): Promise<ConversationHandle> {
    return { protocolId: this.descriptor.id, state: {} }
  }
  async closeConversation(_handle: ConversationHandle): Promise<void> {}
  async encrypt(_handle: ConversationHandle, plaintext: Uint8Array): Promise<EncryptedPayload> {
    return {
      protocolId: this.descriptor.id,
      stanzaElement: { name: 'openpgp', attrs: { xmlns: OX_NS }, children: [Buffer.from(plaintext).toString('base64')] },
      fallbackBody: '[OpenPGP-encrypted message]',
    }
  }
  async decrypt(_handle: ConversationHandle, payload: EncryptedPayload): Promise<DecryptResult> {
    const encoded = payload.stanzaElement.children[0] as string
    return {
      plaintext: Buffer.from(encoded, 'base64'),
      senderDevice: { jid: 'peer@example.com', deviceId: 'fake:fp' },
      securityContext: { protocolId: this.descriptor.id, trust: 'verified' },
    }
  }
  tryClaimInbound(child: XMLElementData): EncryptedPayload | null {
    if (child.name !== 'openpgp') return null
    if (child.attrs?.xmlns !== OX_NS) return null
    return { protocolId: this.descriptor.id, stanzaElement: child }
  }
  getVerificationMethods(): VerificationMethod[] { return [] }
  async startVerification(_peer: BareJID, _method: VerificationMethod): Promise<VerificationFlow> {
    throw new Error('not supported')
  }
  async getPeerTrust(_peer: BareJID): Promise<TrustState> { return 'verified' }
  async getDeviceTrust(_peer: BareJID, _deviceId: string): Promise<TrustState> { return 'verified' }
}

/**
 * Dummy plugin variant whose decrypt always rejects the signature. Used to
 * exercise the rejected-signature inbound path: decryptStanzaInPlace maps a
 * thrown `signature-failed` error to `trust: 'rejected'`.
 */
class RejectingDummyPlugin extends DummyPlaintextPlugin {
  override async decrypt(
    _handle: ConversationHandle,
    _payload: EncryptedPayload,
  ): Promise<DecryptResult> {
    throw new E2EEPluginError('permanent', 'signature-failed', 'forged signature')
  }
}

function stubXmppPrimitives(sendStanza: (el: Element) => Promise<void>): XMPPPrimitives {
  return {
    sendStanza: async (data) => {
      // Not used by the dummy plugin, but we keep a working impl for safety.
      void data
      void sendStanza
    },
    queryDisco: async () => ({ features: [], identities: [] }),
    publishPEP: async () => {},
    retractPEP: async () => {},
    deletePEP: async () => {},
    queryPEP: async () => [],
    subscribePEP: () => ({ unsubscribe: () => {} }),
  }
}

/** Build a minimal ModuleDependencies wired to capture sendStanza calls. */
function makeDeps(options: {
  jid: string
  manager: E2EEManager
  captureStanza: (el: Element) => void
  /**
   * Rooms the client is in. Chat asks the room store whether a target JID is a
   * room, so a test exercising groupchat has to declare it here.
   */
  rooms?: string[]
}): { deps: ModuleDependencies; emitted: unknown[]; sdkEmitted: unknown[] } {
  const emitted: unknown[] = []
  const sdkEmitted: unknown[] = []
  const rooms = new Set(options.rooms ?? [])
  const deps: ModuleDependencies = {
    stores: rooms.size
      ? ({
          room: {
            getRoom: (jid: string) => (rooms.has(jid) ? { jid } : undefined),
            // Reaction, correction and retraction all check whether the target
            // message was a whisper before addressing the room.
            getMessage: () => undefined,
          },
        } as unknown as ModuleDependencies['stores'])
      : null,
    presence: createPresenceReader(),
    sendStanza: async (stanza) => {
      options.captureStanza(stanza)
    },
    sendIQ: async () => xml('iq', {}) as Element,
    getCurrentJid: () => options.jid,
    emit: (event, ...args) => {
      emitted.push({ event, args })
    },
    emitSDK: (event, payload) => {
      sdkEmitted.push({ event, payload })
    },
    getXmpp: () => null,
    getE2EEManager: () => options.manager,
  }
  return { deps, emitted, sdkEmitted }
}

async function makeManagerWithDummyPlugin(selfJid: string): Promise<E2EEManager> {
  const manager = new E2EEManager({
    storage: new InMemoryStorageBackend(),
    xmpp: stubXmppPrimitives(async () => {}),
    account: { jid: selfJid },
  })
  await manager.register(new DummyPlaintextPlugin())
  return manager
}

/** Decrypt as if the sender's signature had been checked; the test plugin alone cannot prove an author. */
function verifySignatures(manager: E2EEManager): void {
  const decrypt = manager.decryptInbound.bind(manager)
  vi.spyOn(manager, 'decryptInbound').mockImplementation(async (...args) => {
    const result = await decrypt(...args)
    return result && { ...result, securityContext: { ...result.securityContext, trust: 'verified' } }
  })
}

describe('Chat E2EE wiring', () => {
  let captured: Element[]
  let manager: E2EEManager
  let chat: Chat
  let sdkEmitted: unknown[]

  beforeEach(async () => {
    captured = []
    manager = await makeManagerWithDummyPlugin('me@example.com')
    const built = makeDeps({
      jid: 'me@example.com',
      manager,
      captureStanza: (el) => captured.push(el),
    })
    sdkEmitted = built.sdkEmitted
    chat = new Chat(built.deps, new MAM(built.deps))
  })

  describe('outbound encryption', () => {
    it('cancels the encrypted write if transport preflight switches accounts', async () => {
      const { deps } = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      deps.sendStanza = async (stanza, beforeWrite) => {
        deps.getCurrentJid = () => 'other@example.com'
        beforeWrite?.()
        captured.push(stanza)
      }
      const sender = new Chat(deps, new MAM(deps))
      await expect(sender.sendMessage('bob@example.com', 'secret')).rejects.toMatchObject({ name: 'AbortError' })
      expect(captured).toHaveLength(0)
    })

    it('rechecks recipient authorization after transport preflight before writing', async () => {
      const plugin = manager.getPlugin('dummy-plaintext')!
      const encrypt = plugin.encrypt.bind(plugin)
      let permitted = true
      vi.spyOn(plugin, 'encrypt').mockImplementation(async (handle, plaintext) => ({
        ...await encrypt(handle, plaintext),
        assertCurrent: () => { if (!permitted) throw new Error('recipient changed') },
      }))
      const { deps } = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      deps.sendStanza = async (stanza, beforeWrite) => {
        permitted = false
        beforeWrite?.()
        captured.push(stanza)
      }
      const sender = new Chat(deps, new MAM(deps))
      await expect(sender.sendMessage('bob@example.com', 'secret')).rejects.toThrow('recipient changed')
      expect(captured).toHaveLength(0)
    })

    it.each([false, true])('orders same-millisecond file and caption on receipt (sent carbon: %s)', async isOutgoing => {
      const plugin = manager.getPlugin('dummy-plaintext')!
      const encrypt = plugin.encrypt.bind(plugin)
      vi.spyOn(plugin, 'encrypt').mockImplementation(async (handle, plaintext) => ({
        ...await encrypt(handle, plaintext),
        separateCaption: await encrypt(handle, new TextEncoder().encode('protected caption')),
      }))
      const ids = vi.spyOn(uuid, 'generateUUID')
        .mockReturnValueOnce('ffffffff-ffff-4fff-8fff-ffffffffffff')
        .mockReturnValueOnce('00000000-0000-4000-8000-000000000000')
      try {
        const fileId = await chat.sendMessage('bob@example.com', 'caption', { attachment: {
          url: 'https://files.example.org/doc.bin', encryption: {
            cipher: 'aes-256-gcm', key: new Uint8Array(32), iv: new Uint8Array(12),
          },
        } })
        expect(captured).toHaveLength(2)
        const jid = isOutgoing ? 'me@example.com' : 'bob@example.com'
        const rx = makeDeps({ jid, manager: await makeManagerWithDummyPlugin(jid), captureStanza: () => {} })
        const receiver = new Chat(rx.deps, new MAM(rx.deps))
        vi.useFakeTimers({ toFake: ['Date'] })
        for (const stanza of captured) {
          expect(stanza.getChild('origin-id')?.attrs.id).toBe(stanza.attrs.id)
          stanza.attrs.from = 'me@example.com/desktop'
          receiver.handle(isOutgoing ? xml('message', { from: jid, to: jid + '/phone', type: 'chat' },
            xml('sent', { xmlns: 'urn:xmpp:carbons:2' }, xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, stanza)),
          ) : stanza)
        }
        await receiver.whenLiveDecryptsSettled()
        const rows = (rx.sdkEmitted as { event: string; payload: { message: import('../types').Message } }[])
          .filter(row => row.event === 'chat:message').map(row => row.payload.message)
        expect(rows).toHaveLength(2)
        expect(rows[0].timestamp).toEqual(rows[1].timestamp)
        expect(sortMessagesByTimestamp(rows, 'chat')).toMatchObject([
          { id: fileId, isOutgoing }, { id: captured[1].attrs.id, isOutgoing },
        ])
      } finally {
        vi.useRealTimers()
        ids.mockRestore()
      }
    })

    it.each(['success', 'file fails', 'caption fails', 'recipient refused', 'account changes'])('sends an encrypted caption under its own ID: %s', async scenario => {
      const plugin = manager.getPlugin('dummy-plaintext')!
      const encrypt = plugin.encrypt.bind(plugin)
      vi.spyOn(plugin, 'encrypt').mockImplementation(async (handle, plaintext, options) => {
        const file = await encrypt(handle, plaintext)
        if (!options?.attachmentCaption) return file
        return {
          ...file,
          separateCaption: {
            ...await encrypt(handle, new TextEncoder().encode('protected caption')),
            assertCurrent: () => {
              if (scenario === 'recipient refused' && captured.length) throw new Error('recipient refused')
            },
          },
        }
      })
      const built = makeDeps({ jid: 'me@example.com', manager, captureStanza: stanza => {
        if (scenario === 'file fails' || (scenario === 'caption fails' && captured.length)) throw new Error('offline')
        captured.push(stanza)
        if (scenario === 'account changes') built.deps.getCurrentJid = () => 'other@example.com'
      } })
      const sender = new Chat(built.deps, new MAM(built.deps))
      vi.useFakeTimers({ toFake: ['Date'] })
      const sending = sender.sendMessage('bob@example.com', 'caption', { attachment: {
        url: 'https://files.example.org/doc.bin', encryption: {
          cipher: 'aes-256-gcm', key: new Uint8Array(32), iv: new Uint8Array(12),
        },
      } }).finally(() => vi.useRealTimers())
      if (scenario === 'file fails') {
        await expect(sending).rejects.toThrow('offline')
        expect(captured).toHaveLength(0)
        expect(built.sdkEmitted).toHaveLength(0)
        return
      }
      const id = await sending
      const rows = (built.sdkEmitted as { event: string; payload: { message: import('../types').Message } }[])
        .filter(row => row.event === 'chat:message').map(row => row.payload.message)
      if (scenario === 'account changes') {
        expect(captured).toHaveLength(1)
        expect(rows).toHaveLength(0)
        return
      }
      const fail = scenario === 'caption fails' || scenario === 'recipient refused'
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({ id, body: '', attachment: { url: 'https://files.example.org/doc.bin' } })
      expect(rows[1]).toMatchObject({ body: 'caption', securityContext: { protocolId: plugin.descriptor.id } })
      expect(rows[1].timestamp.getTime()).toBeGreaterThan(rows[0].timestamp.getTime())
      expect(rows[1].attachment).toBeUndefined()
      expect(rows[1].id).not.toBe(id)
      expect(Boolean(rows[1].deliveryError)).toBe(fail)
      expect(captured).toHaveLength(fail ? 1 : 2)
      if (!fail) {
        expect(captured[1].attrs.id).toBe(rows[1].id)
        expect(captured[1].getChild('origin-id')?.attrs.id).toBe(rows[1].id)
        expect(captured[1].getChild('encryption')).toBeDefined()
        expect(captured[1].getChild('store')).toBeDefined()
        expect(captured[1].getChild('body')?.text()).toBe('[dummy-plaintext payload]')
      }
    })

    it('never retries a protected caption as plaintext', async () => {
      manager.setForcedPlaintext({ kind: 'direct', peer: 'bob@example.com' }, true)
      await expect(chat.resendMessage('bob@example.com', 'caption', 'caption-id', undefined, undefined, undefined, true))
        .rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(captured).toHaveLength(0)
    })

    it('replaces <body> with fallback and appends the plugin element, EME, and store hint', async () => {
      await chat.sendMessage('bob@example.com', 'Hello, Bob!')

      expect(captured).toHaveLength(1)
      const sent = captured[0]

      // Body is now the plugin-supplied fallback, not the plaintext.
      const body = sent.getChild('body')
      expect(body?.text()).not.toContain('Hello, Bob!')
      expect(body?.text()).toBe('[dummy-plaintext payload]')

      // Encrypted element from the dummy plugin.
      const enc = sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')
      expect(enc).toBeDefined()
      expect(enc?.text().length).toBeGreaterThan(0)

      // XEP-0380 EME.
      const eme = sent.getChild('encryption', 'urn:xmpp:eme:0')
      expect(eme?.attrs.namespace).toBe('urn:fluux:e2ee-dummy:0')

      // XEP-0334 store hint.
      const store = sent.getChild('store', 'urn:xmpp:hints')
      expect(store).toBeDefined()
    })

    it('sends plaintext when no plugin is registered', async () => {
      // Fresh manager with no plugins.
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendMessage('bob@example.com', 'Hello plaintext')

      const sent = captured[0]
      expect(sent.getChild('body')?.text()).toBe('Hello plaintext')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeUndefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')).toBeUndefined()
    })

    it('sends plaintext for rooms without an OMEMO pin', async () => {
      // Chat reads the room store to know it is addressing a room.
      const roomBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: (el) => captured.push(el),
        rooms: ['room@muc.example.com'],
      })
      await new Chat(roomBuilt.deps, new MAM(roomBuilt.deps)).sendMessage('room@muc.example.com', 'hi room')

      const sent = captured[0]
      expect(sent.getChild('body')?.text()).toBe('hi room')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeUndefined()
    })

    it('removes <fallback for="jabber:x:oob"> from outer stanza when E2EE is active', async () => {
      // Regression: <fallback for="jabber:x:oob"> in the unencrypted stanza root
      // reveals to the XMPP server that an attachment was sent and its URL length.
      // It must be stripped after the OOB element is moved inside the encrypted payload.
      await chat.sendMessage('bob@example.com', 'Check this file', { attachment: {
        url: 'https://upload.example.com/file.bin',
        name: 'photo.jpg',
        mediaType: 'image/jpeg',
        encryption: {
          cipher: 'aes-256-gcm',
          key: new Uint8Array(32).fill(1),
          iv: new Uint8Array(12).fill(2),
        },
      } })

      expect(captured).toHaveLength(1)
      const sent = captured[0]

      // OOB fallback must not leak attachment presence to the server
      const oobFallback = sent.getChildren('fallback', 'urn:xmpp:fallback:0').find(
        (el) => el.attrs?.for === 'jabber:x:oob',
      )
      expect(oobFallback).toBeUndefined()

      // The OOB element must also be absent from the outer stanza (encrypted inside payload)
      expect(sent.getChild('x', 'jabber:x:oob')).toBeUndefined()
    })

    it('preserves <fallback for="urn:xmpp:reply:0"> when OOB fallback is removed', async () => {
      // Removing the OOB fallback must be surgical — unrelated fallbacks (e.g. reply
      // quote for legacy clients) must not be collateral damage.
      await chat.sendMessage('bob@example.com', 'Nice photo!', { replyTo: { message: { type: 'chat', id: 'orig-msg-id', stanzaId: undefined, originId: undefined, conversationId: 'bob@example.com', timestamp: new Date(0), from: 'bob@example.com', body: 'seen this?', isOutgoing: false } }, attachment: {
          url: 'https://upload.example.com/reply.bin',
          name: 'reply.jpg',
          mediaType: 'image/jpeg',
          encryption: {
            cipher: 'aes-256-gcm',
            key: new Uint8Array(32).fill(3),
            iv: new Uint8Array(12).fill(4),
          },
        } })

      const sent = captured[0]

      // OOB fallback stripped — attachment presence hidden
      const oobFallback = sent.getChildren('fallback', 'urn:xmpp:fallback:0').find(
        (el) => el.attrs?.for === 'jabber:x:oob',
      )
      expect(oobFallback).toBeUndefined()

      // Reply fallback preserved — legacy clients still need it for reply display
      const replyFallback = sent.getChildren('fallback', 'urn:xmpp:fallback:0').find(
        (el) => el.attrs?.for === 'urn:xmpp:reply:0',
      )
      expect(replyFallback).toBeDefined()
    })

    it('preserves <fallback for="jabber:x:oob"> when no E2EE plugin is registered', async () => {
      // Without E2EE the OOB fallback is the legitimate interop mechanism for
      // legacy clients. It must stay untouched.
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendMessage('bob@example.com', 'Check this', { attachment: {
        url: 'https://upload.example.com/plain.jpg',
        name: 'plain.jpg',
        mediaType: 'image/jpeg',
      } })

      const sent = captured[0]

      // Fallback present — interop for non-OOB clients
      const oobFallback = sent.getChildren('fallback', 'urn:xmpp:fallback:0').find(
        (el) => el.attrs?.for === 'jabber:x:oob',
      )
      expect(oobFallback).toBeDefined()

      // OOB element also present on the outer stanza
      expect(sent.getChild('x', 'jabber:x:oob')).toBeDefined()
    })

    it('does not send plaintext when the last trusted key is no longer active', async () => {
      const plugin = manager.getPlugin('dummy-plaintext')!
      vi.spyOn(plugin, 'probePeer').mockResolvedValue({ supported: false, ttl: 0 })
      vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('unknown')
      plugin.hasPriorTrust = () => true
      await expect(chat.sendMessage('bob@example.com', 'secret')).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(captured).toHaveLength(0)
    })

    it('does not send plaintext when the trust check fails', async () => {
      const plugin = manager.getPlugin('dummy-plaintext')!
      vi.spyOn(plugin, 'probePeer').mockResolvedValue({ supported: false, ttl: 0 })
      vi.spyOn(plugin, 'getPeerTrust').mockRejectedValue(new Error('storage unavailable'))
      await expect(chat.sendMessage('bob@example.com', 'secret')).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(captured).toHaveLength(0)
    })

    it('strict policy throws E2EEEncryptionRequiredError instead of silent plaintext', async () => {
      // Empty manager — no plugin will claim the recipient, so
      // encryptOutbound returns null. Strict policy must surface that.
      const strictManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      strictManager.setSendPolicy('strict')
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: strictManager,
        captureStanza: (el) => captured.push(el),
      })
      const strictChat = new Chat(deps, new MAM(deps))

      await expect(
        strictChat.sendMessage('bob@example.com', 'secret'),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)

      // Critically: nothing was sent to the wire.
      expect(captured).toHaveLength(0)
    })

    it('blocks the send (no plaintext) when the contact\'s only key waits for a decision', async () => {
      // A plugin is registered (dummy), so encryptOutbound reaches encrypt().
      // Simulate OpenPGP refusing a verified contact's new key until the user
      // approves it: encryption was expected for this peer, so the message
      // must NOT fall back to cleartext.
      vi.spyOn(manager, 'encryptOutbound').mockRejectedValue(
        new E2EEPluginError('permanent', 'peer-keys-awaiting-decision', 'every key of bob@example.com waits for a decision'),
      )

      await expect(chat.sendMessage('bob@example.com', 'secret')).rejects.toBeInstanceOf(
        E2EEPluginError,
      )
      expect(captured).toHaveLength(0)
    })

    it('blocks the send when a selected plugin throws key-locked (transient)', async () => {
      // Transient failure (e.g. key requires passphrase): same no-plaintext guarantee applies.
      vi.spyOn(manager, 'encryptOutbound').mockRejectedValue(
        new E2EEPluginError('transient', 'key-locked', 'key is locked'),
      )

      await expect(chat.sendMessage('bob@example.com', 'secret')).rejects.toBeInstanceOf(
        E2EEPluginError,
      )
      expect(captured).toHaveLength(0)
    })

    it('throws when E2EE fails and attachment carries an aesgcm key (permissive mode)', async () => {
      // Permissive mode + no plugin registered → encryptOutbound returns null.
      // The attachment has an AES-GCM key embedded in its aesgcm:// URL, so
      // sending plaintext would expose that key to the server. The guard must
      // abort even though the policy is permissive.
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const guardedChat = new Chat(deps, new MAM(deps))

      await expect(
        guardedChat.sendMessage('bob@example.com', 'secret photo', { attachment: {
          url: 'https://upload.example.com/photo.bin',
          name: 'photo.jpg',
          mediaType: 'image/jpeg',
          encryption: {
            cipher: 'aes-256-gcm',
            key: new Uint8Array(32).fill(1),
            iv: new Uint8Array(12).fill(2),
          },
        } }),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)

      expect(captured).toHaveLength(0)
    })

    it('sends normally when attachment has no encryption metadata and E2EE is absent', async () => {
      // Plain attachment without encryption: aesgcm guard must not fire.
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendMessage('bob@example.com', 'here is the file', { attachment: {
        url: 'https://upload.example.com/plain.jpg',
        name: 'plain.jpg',
        mediaType: 'image/jpeg',
      } })

      expect(captured).toHaveLength(1)
      expect(captured[0].getChild('x', 'jabber:x:oob')).toBeDefined()
    })
  })

  describe('inbound decryption', () => {
    it('decrypts an incoming encrypted message and emits the plaintext', async () => {
      // First, produce a real encrypted stanza by sending one.
      await chat.sendMessage('bob@example.com', 'Hello back')
      const outgoing = captured[0]

      // Now fabricate the inbound stanza as if it came from Bob.
      const inbound = xml(
        'message',
        { from: 'bob@example.com/resource', to: 'me@example.com', type: 'chat', id: 'm-1' },
        ...outgoing.children.filter((c) => {
          if (typeof c === 'string') return true
          // Keep everything except chatstate active (not relevant) so this looks
          // like a natural received message.
          return c.name !== 'active'
        }),
      )

      // Capture the emitted message.
      const emittedMessages: Array<{ body: string }> = []
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      deps.emit = (event, ...args) => {
        if (event === 'message') emittedMessages.push(args[0] as { body: string })
      }
      const rxChat = new Chat(deps, new MAM(deps))

      const handled = rxChat.handle(inbound)
      expect(handled).toBe(true)

      // handleMessageInternal fires the async decrypt; give the microtask queue
      // a tick to drain.
      await new Promise((r) => setTimeout(r, 0))

      expect(emittedMessages).toHaveLength(1)
      expect(emittedMessages[0].body).toBe('Hello back')
    })

    it.each([
      { sender: 'a mutual contact', subscription: 'both', presenceHidden: undefined },
      { sender: 'a contact who sees our presence', subscription: 'from', presenceHidden: undefined },
      { sender: 'a contact who may not see our presence', subscription: 'to', presenceHidden: true },
      { sender: 'a contact without a subscription', subscription: 'none', presenceHidden: true },
      { sender: 'a stranger', presenceHidden: true },
      { sender: 'a stranger claiming to be a room', type: 'groupchat', presenceHidden: true },
      { sender: 'an occupant of a joined room', from: 'room@example.com/bob', room: 'room@example.com', presenceHidden: true },
      { sender: 'our other device, to a stranger', from: 'me@example.com/phone', to: 'bob@example.com', presenceHidden: undefined },
      { sender: 'our other device, to our own address', from: 'me@example.com/phone', presenceHidden: undefined },
    ])('tells the plugin whether the sender may see our presence: $sender', async ({
      from = 'bob@example.com/r', to = 'me@example.com', type = 'chat', subscription, room, presenceHidden,
    }: { from?: string; to?: string; type?: string; subscription?: string; room?: string; presenceHidden?: boolean }) => {
      const spy = vi.spyOn(manager, 'decryptInbound')
      await chat.sendMessage('bob@example.com', 'hello')
      const encrypted = captured[0].children.filter((c) => typeof c === 'string' || c.name !== 'active')
      const { deps } = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const stores = createMockStores()
      stores.roster.hasContact = vi.fn((jid: string) => !!subscription && jid === 'bob@example.com')
      stores.roster.getContact = vi.fn((jid: string) =>
        subscription && jid === 'bob@example.com' ? { jid, subscription } as never : undefined)
      if (room) stores.room.getRoom = vi.fn((jid: string) => jid === room ? { jid, joined: true } as never : undefined)
      deps.stores = stores
      new Chat(deps, new MAM(deps)).handle(xml('message', { from, to, type, id: 'm-presence' }, ...encrypted))
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
      expect(spy.mock.calls[0][2]?.presenceHidden).toBe(presenceHidden)
    })

    it.each([
      { sender: 'a contact who may see our presence', subscription: 'from' },
      { sender: 'a contact who may not', subscription: 'to' },
      { sender: 'a stranger', subscription: undefined },
    ])('never repairs a missing session before consent: $sender', async ({ subscription }) => {
      const decrypt = vi.spyOn(manager, 'decryptInbound').mockResolvedValue({
        status: 'broken-session', senderDevice: { jid: 'bob@example.com', deviceId: '1' },
        securityContext: { protocolId: 'dummy', trust: 'untrusted' },
      })
      const repair = vi.spyOn(manager, 'repairSession').mockResolvedValue(true)
      await chat.sendMessage('bob@example.com', 'hello')
      const { deps } = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const stores = createMockStores()
      stores.roster.getContact = vi.fn((jid: string) => subscription ? { jid, subscription } as never : undefined)
      deps.stores = stores
      new Chat(deps, new MAM(deps)).handle(xml('message', { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-repair' },
        ...captured[0].children.filter((c) => typeof c === 'string' || c.name !== 'active')))
      await vi.waitFor(() => expect(decrypt).toHaveBeenCalledTimes(1))
      await new Promise((r) => setTimeout(r, 0))
      expect(repair).not.toHaveBeenCalled()
    })

    it('hides our presence while there is no roster to ask', async () => {
      const spy = vi.spyOn(manager, 'decryptInbound')
      await chat.sendMessage('bob@example.com', 'hello')
      chat.handle(xml('message', { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-no-roster' },
        ...captured[0].children.filter((c) => typeof c === 'string' || c.name !== 'active')))
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
      expect(spy.mock.calls[0][2]?.presenceHidden).toBe(true)
    })

    it('falls through to plaintext processing when no plugin claims the element', async () => {
      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-2' },
        xml('body', {}, 'plain body'),
      )

      const emittedMessages: Array<{ body: string }> = []
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      deps.emit = (event, ...args) => {
        if (event === 'message') emittedMessages.push(args[0] as { body: string })
      }
      const rxChat = new Chat(deps, new MAM(deps))

      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      expect(emittedMessages).toHaveLength(1)
      expect(emittedMessages[0].body).toBe('plain body')
    })

    it('does not re-enter the decrypt path on the synthetic second pass', async () => {
      const spy = vi.spyOn(manager, 'decryptInbound')
      await chat.sendMessage('bob@example.com', 'round trip test')
      const outgoing = captured[0]

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-3' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )

      chat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      // Manager.decryptInbound should be called exactly once — not on the
      // re-dispatched synthetic pass.
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('does NOT set isSelfOutgoing for a received encrypted message (regression guard)', async () => {
      // The isSelfOutgoing flag must be tightly scoped — flipping it on a
      // received message would invert the reflection check on Bob's
      // incoming traffic and tell the plugin to verify signatures with
      // OUR own key (which Bob didn't sign with). Both would be silent
      // security holes. This guards against accidentally flipping the
      // flag for normal inbound stanzas.
      const spy = vi.spyOn(manager, 'decryptInbound')

      // Produce a real encrypted stanza by sending one, then re-cast it
      // as an inbound message from Bob.
      await chat.sendMessage('bob@example.com', 'hello back')
      const outgoing = captured[0]
      captured.length = 0

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-inbound' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )

      const rxChat = chat
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      expect(spy).toHaveBeenCalledTimes(1)
      const [, senderTarget, context] = spy.mock.calls[0]
      expect(senderTarget).toEqual({ kind: 'direct', peer: 'bob@example.com' })
      // Critical: undefined OR explicitly false — never true.
      expect(context?.isSelfOutgoing).not.toBe(true)
    })

    it('does NOT set isSelfOutgoing for a received <received> carbon (Bob → us via our other device)', async () => {
      // A `<received>` carbon is a copy of an INCOMING message from a
      // peer, delivered to a sibling device. The original sender is the
      // peer (not us) — so the inverted reflection check would be wrong
      // and the signature verification key must be the peer's, not ours.
      const spy = vi.spyOn(manager, 'decryptInbound')

      await chat.sendMessage('bob@example.com', 'pretend Bob sent this')
      const outgoing = captured[0]
      captured.length = 0

      // Wrap the encrypted payload as if Bob's send arrived as a
      // `<received>` carbon on our device-B.
      const inner = xml(
        'message',
        {
          from: 'bob@example.com/laptop',
          to: 'me@example.com',
          type: 'chat',
          id: 'm-recv-carbon',
        },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )
      const carbon = xml(
        'message',
        { from: 'me@example.com', to: 'me@example.com/device-B', type: 'chat' },
        xml(
          'received',
          { xmlns: 'urn:xmpp:carbons:2' },
          xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, inner),
        ),
      )

      chat.handle(carbon)
      await new Promise((r) => setTimeout(r, 0))

      expect(spy).toHaveBeenCalledTimes(1)
      const [, senderTarget, context] = spy.mock.calls[0]
      // Conversation peer is Bob (the sender), not us.
      expect(senderTarget).toEqual({ kind: 'direct', peer: 'bob@example.com' })
      // Critical: <received> carbons are inbound — must NOT flip the flag.
      expect(context?.isSelfOutgoing).not.toBe(true)
    })

    it('decrypts a sent carbon (XEP-0280) — own outgoing encrypted message replayed on another device', async () => {
      // Multi-device bug: when our other device sends an encrypted message,
      // the server fans out a `<sent xmlns='urn:xmpp:carbons:2'>` carbon to
      // every other resource of our account. The carbon's inner stanza is
      // OUR message (from=us, to=peer) with the ciphertext as encoded by the
      // sending device. The receiving device must decrypt it and surface the
      // plaintext in the conversation with the peer.
      //
      // Without proper handling, two things go wrong:
      //   1. The plugin is asked to open a conversation with our own JID (a
      //      reflection-like context) and signature verification looks up
      //      the wrong key.
      //   2. The plugin's XEP-0373 reflection defence rejects the envelope
      //      because the signcrypt `<to/>` names the conversation peer, not
      //      us — so the legitimate carbon is treated as a reflected attack.
      //
      // The SDK contract: for sent carbons, decryptInbound is called with
      //   - senderTarget.peer === the recipient (bareTo), so the plugin
      //     opens conversation with the right counterparty, and
      //   - context.isSelfOutgoing === true, so the plugin can branch its
      //     verification / addressees logic.
      const spy = vi.spyOn(manager, 'decryptInbound')

      // Produce a real encrypted stanza by sending one from the sender device.
      await chat.sendMessage('bob@example.com', 'hello from device-A')
      const outgoing = captured[0]
      captured.length = 0

      // Fabricate the carbon as it would arrive on device-B: outer message
      // addressed to us, wrapping a `<sent>` carbon with the original.
      const inner = xml(
        'message',
        {
          from: 'me@example.com/device-A',
          to: 'bob@example.com',
          type: 'chat',
          id: 'm-carbon-sent',
        },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )
      const carbon = xml(
        'message',
        { from: 'me@example.com', to: 'me@example.com/device-B', type: 'chat' },
        xml(
          'sent',
          { xmlns: 'urn:xmpp:carbons:2' },
          xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, inner),
        ),
      )

      // Receive the carbon on device-B (uses the same manager, but a fresh
      // Chat instance bound to a fresh event sink so we observe only this
      // delivery).
      const sdkEvents: Array<{ event: string; payload: unknown }> = []
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      deps.emitSDK = (event, payload) => {
        sdkEvents.push({ event, payload })
      }
      const rxChat = new Chat(deps, new MAM(deps))

      const handled = rxChat.handle(carbon)
      expect(handled).toBe(true)
      await new Promise((r) => setTimeout(r, 0))

      // The plugin must be invoked with the conversation peer (the recipient)
      // and the isSelfOutgoing flag — without these, the OpenPGP plugin's
      // reflection check rejects the legitimate carbon.
      expect(spy).toHaveBeenCalledTimes(1)
      const [, senderTarget, context] = spy.mock.calls[0]
      expect(senderTarget).toEqual({ kind: 'direct', peer: 'bob@example.com' })
      expect(context?.isSelfOutgoing).toBe(true)

      // The decrypted carbon must surface as an outgoing message in the
      // conversation with bob (the recipient), not with us.
      const chatMessageEvents = sdkEvents.filter((e) => e.event === 'chat:message')
      expect(chatMessageEvents).toHaveLength(1)
      const msg = (chatMessageEvents[0].payload as { message: { conversationId: string; isOutgoing: boolean; body: string } }).message
      expect(msg.conversationId).toBe('bob@example.com')
      expect(msg.isOutgoing).toBe(true)
      expect(msg.body).toBe('hello from device-A')
    })
  })

  // FLM-120 review R8: a resumed session holds "Updating..." until the
  // replayed messages are in the store; an encrypted one gets there only when
  // its asynchronous decrypt ends, which can be after the server's ping reply.
  describe('pending live decrypts', () => {
    it('settles only after slow decrypts of a direct message and of received and sent carbons have emitted', async () => {
      await chat.sendMessage('bob@example.com', 'missed while offline')
      const payload = captured[0].children.filter((c) => typeof c === 'string' || c.name !== 'active')
      const inner = (attrs: Record<string, string>) => xml('message', { type: 'chat', ...attrs }, ...payload)
      const carbon = (kind: 'received' | 'sent', attrs: Record<string, string>) => xml(
        'message',
        { from: 'me@example.com', to: 'me@example.com/device-B', type: 'chat' },
        xml(kind, { xmlns: 'urn:xmpp:carbons:2' }, xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, inner(attrs))),
      )

      let openGate!: () => void
      const gate = new Promise<void>((r) => { openGate = r })
      const decrypt = manager.decryptInbound.bind(manager)
      vi.spyOn(manager, 'decryptInbound').mockImplementation(async (...args) => {
        await gate
        return decrypt(...args)
      })
      const sdkEvents: string[] = []
      const { deps } = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      deps.emitSDK = (event) => { sdkEvents.push(event) }
      const rxChat = new Chat(deps, new MAM(deps))

      rxChat.handle(inner({ from: 'bob@example.com/r', to: 'me@example.com', id: 'r-direct' }))
      rxChat.handle(carbon('received', { from: 'bob@example.com/laptop', to: 'me@example.com', id: 'r-received' }))
      rxChat.handle(carbon('sent', { from: 'me@example.com/device-A', to: 'bob@example.com', id: 'r-sent' }))

      let settled = false
      const done = rxChat.whenLiveDecryptsSettled().then(() => { settled = true })
      await new Promise((r) => setTimeout(r, 10))
      expect(settled).toBe(false)
      expect(sdkEvents.filter((e) => e === 'chat:message')).toHaveLength(0)

      openGate()
      await done
      expect(sdkEvents.filter((e) => e === 'chat:message')).toHaveLength(3)
    })

    it('settles at once when nothing is being decrypted', async () => {
      await expect(chat.whenLiveDecryptsSettled()).resolves.toBeUndefined()
    })
  })

  describe('securityContext threading', () => {
    it('sets securityContext on outbound encrypted messages', async () => {
      await chat.sendMessage('bob@example.com', 'Hello, Bob!')

      const chatMessageEvent = sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as { payload: { message: { securityContext?: { protocolId: string; trust: string } } } } | undefined

      expect(chatMessageEvent).toBeDefined()
      expect(chatMessageEvent!.payload.message.securityContext).toEqual({
        protocolId: 'dummy-plaintext',
        trust: 'verified',
      })
    })

    it('does not set securityContext on outbound plaintext messages', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const built = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: () => {},
      })
      const plainChat = new Chat(built.deps, new MAM(built.deps))
      await plainChat.sendMessage('bob@example.com', 'Hi')

      const chatMessageEvent = built.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as { payload: { message: { securityContext?: unknown } } } | undefined
      expect(chatMessageEvent).toBeDefined()
      expect(chatMessageEvent!.payload.message.securityContext).toBeUndefined()
    })

    it('reports through onSent whether the SDK encrypted the stanza it wrote', async () => {
      const onSent = vi.fn()
      await chat.sendMessage('bob@example.com', 'https://example.org/page', { onSent })
      expect(onSent).toHaveBeenCalledExactlyOnceWith({ encrypted: true })
      expect(captured).toHaveLength(1)

      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const built = makeDeps({ jid: 'me@example.com', manager: emptyManager, captureStanza: () => {} })
      const plainOnSent = vi.fn()
      await new Chat(built.deps, new MAM(built.deps)).sendMessage('bob@example.com', 'https://example.org/page', { onSent: plainOnSent })
      expect(plainOnSent).toHaveBeenCalledExactlyOnceWith({ encrypted: false })
    })

    it('reports no outcome while the write is pending or when it fails', async () => {
      let finishWrite!: () => void
      let writeEntered!: () => void
      const entered = new Promise<void>(resolve => { writeEntered = resolve })
      const onSent = vi.fn()
      const first = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      first.deps.sendStanza = () => new Promise<void>(resolve => { finishWrite = resolve; writeEntered() })
      const sending = new Chat(first.deps, new MAM(first.deps)).sendMessage('bob@example.com', 'hi', { onSent })
      await entered
      expect(onSent).not.toHaveBeenCalled()
      finishWrite()
      await sending
      expect(onSent).toHaveBeenCalledOnce()

      const failing = vi.fn()
      const second = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      second.deps.sendStanza = async () => { throw new Error('socket closed') }
      await expect(new Chat(second.deps, new MAM(second.deps)).sendMessage('bob@example.com', 'hi', { onSent: failing }))
        .rejects.toThrow('socket closed')
      expect(failing).not.toHaveBeenCalled()
    })

    it('does not fail a written send when the onSent observer throws', async () => {
      const result = await chat.sendMessage('bob@example.com', 'hi', { onSent: () => { throw new Error('observer bug') } })
      expect(typeof result).toBe('string')
      expect(sdkEmitted.some(e => (e as { event: string }).event === 'chat:message')).toBe(true)
    })

    it('keeps a written send successful when the observer is async and rejects, or the log sink throws', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        const asyncResult = await chat.sendMessage('bob@example.com', 'hi', { onSent: (async () => { throw new Error('async observer bug') }) as () => void })
        expect(typeof asyncResult).toBe('string')

        // A promise from another realm is not an instance of this realm's Promise.
        const foreign = vm.runInNewContext('Promise.reject(new Error("foreign observer bug"))') as Promise<void>
        const foreignResult = await chat.sendMessage('bob@example.com', 'hi', { onSent: (() => foreign) as () => void })
        expect(typeof foreignResult).toBe('string')

        setLogSink(() => { throw new Error('sink bug') })
        const sinkResult = await chat.sendMessage('bob@example.com', 'hi', { onSent: () => { throw new Error('observer bug') } })
        expect(typeof sinkResult).toBe('string')
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        setLogSink(null)
        process.off('unhandledRejection', unhandled)
      }
    })

    it('sets securityContext on inbound decrypted messages', async () => {
      // Produce a real encrypted stanza.
      await chat.sendMessage('bob@example.com', 'Encrypted hello')
      const outgoing = captured[0]

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-sc' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )

      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      // Need a conversation so processChatMessage emits (stranger path would bail).
      // In this test setup deps.stores is null, so hasConversation/hasContact aren't
      // hit — the message goes straight through.
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const chatMessageEvent = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as { payload: { message: { body: string; securityContext?: { protocolId: string; trust: string } } } } | undefined

      expect(chatMessageEvent).toBeDefined()
      expect(chatMessageEvent!.payload.message.body).toBe('Encrypted hello')
      expect(chatMessageEvent!.payload.message.securityContext).toEqual({
        protocolId: 'dummy-plaintext',
        trust: 'untrusted',
        notes: ['dummy plugin — plaintext transport'],
      })
    })

    it('does not set securityContext on inbound plaintext messages', async () => {
      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-pt' },
        xml('body', {}, 'plain body'),
      )

      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const chatMessageEvent = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as { payload: { message: { securityContext?: unknown } } } | undefined
      expect(chatMessageEvent).toBeDefined()
      expect(chatMessageEvent!.payload.message.securityContext).toBeUndefined()
    })
  })

  describe('decrypt failure fallback', () => {
    /**
     * Build an inbound stanza carrying an encrypted element the dummy plugin
     * would claim. We craft it by hand (instead of round-tripping through
     * sendMessage) so the test doesn't depend on a successful encrypt.
     */
    function buildEncryptedInbound(options: {
      from: string
      to: string
      id: string
      fallbackBody?: string | null
    }): Element {
      const children: Array<string | Element> = [
        xml('plain', { xmlns: 'urn:fluux:e2ee-dummy:0' }, 'aGVsbG8='),
      ]
      if (options.fallbackBody !== null) {
        children.unshift(
          xml('body', {}, options.fallbackBody ?? '[OpenPGP-encrypted message]'),
        )
      }
      return xml(
        'message',
        { from: options.from, to: options.to, type: 'chat', id: options.id },
        ...children,
      )
    }

    function emittedChatMessage(
      sdkEmittedList: unknown[],
    ):
      | {
          body: string
          securityContext?: { protocolId: string; trust: string; notes?: string[] }
        }
      | undefined {
      const evt = sdkEmittedList.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as
        | { payload: { message: { body: string; securityContext?: { protocolId: string; trust: string; notes?: string[] } } } }
        | undefined
      return evt?.payload.message
    }

    it('emits the fallback body with a "Could not decrypt" note when the plugin throws', async () => {
      const decryptSpy = vi
        .spyOn(manager, 'decryptInbound')
        .mockRejectedValue(new Error('bad block'))

      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = buildEncryptedInbound({
        from: 'bob@example.com/r',
        to: 'me@example.com',
        id: 'm-fail-throw',
        fallbackBody: '[OpenPGP-encrypted message]',
      })
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      expect(decryptSpy).toHaveBeenCalledTimes(1)
      const message = emittedChatMessage(rxBuilt.sdkEmitted)
      expect(message).toBeDefined()
      // Body is the sender-provided fallback, not silently dropped.
      expect(message!.body).toBe('[OpenPGP-encrypted message]')
      expect(message!.securityContext).toBeDefined()
      expect(message!.securityContext!.protocolId).toBe('dummy-plaintext')
      expect(message!.securityContext!.trust).toBe('untrusted')
      expect(message!.securityContext!.notes).toContain('Could not decrypt')
    })

    it('emits the fallback body with a "Could not decrypt" note when the manager returns null', async () => {
      vi.spyOn(manager, 'decryptInbound').mockResolvedValue(null)

      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = buildEncryptedInbound({
        from: 'bob@example.com/r',
        to: 'me@example.com',
        id: 'm-fail-null',
        fallbackBody: '[OpenPGP-encrypted message]',
      })
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const message = emittedChatMessage(rxBuilt.sdkEmitted)
      expect(message).toBeDefined()
      expect(message!.body).toBe('[OpenPGP-encrypted message]')
      expect(message!.securityContext?.notes).toContain('Could not decrypt')
    })

    it('synthesizes a placeholder body when the sender omitted the fallback', async () => {
      vi.spyOn(manager, 'decryptInbound').mockRejectedValue(new Error('bad'))

      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = buildEncryptedInbound({
        from: 'bob@example.com/r',
        to: 'me@example.com',
        id: 'm-fail-no-body',
        // Explicit null → skip the fallback <body>, simulating a
        // non-spec-compliant sender.
        fallbackBody: null,
      })
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const message = emittedChatMessage(rxBuilt.sdkEmitted)
      expect(message).toBeDefined()
      expect(message!.body).toContain('could not decrypt')
      expect(message!.securityContext?.trust).toBe('untrusted')
    })

    it('strips the encrypted element on failure so re-entry does not loop', async () => {
      const spy = vi
        .spyOn(manager, 'decryptInbound')
        .mockRejectedValue(new Error('boom'))

      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = buildEncryptedInbound({
        from: 'bob@example.com/r',
        to: 'me@example.com',
        id: 'm-loop-guard',
      })
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      // Failure path must not re-claim the (now-stripped) encrypted element
      // during the synthetic re-enter. One call only.
      expect(spy).toHaveBeenCalledTimes(1)
    })
  })

  describe('plugin context plumbing', () => {
    it('forwards the inbound messageId to plugin.decrypt via decryptInbound', async () => {
      // Race-window upgrade hinges on this: the plugin needs the messageId
      // at decrypt time so the eventual security-context update can target
      // the right rendered message. We assert the SDK-managed plumbing
      // hands it through end-to-end.
      const spy = vi.spyOn(manager, 'decryptInbound')

      await chat.sendMessage('bob@example.com', 'plumbing check')
      const outgoing = captured[0]
      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-pid' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )
      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      // Third arg to decryptInbound is the InboundDecryptContext.
      const lastCall = spy.mock.calls[spy.mock.calls.length - 1]
      // This client has no roster, so the sender counts as one who may not see our presence.
      expect(lastCall[2]).toEqual({ messageId: 'm-pid', presenceHidden: true })
    })

    it('emits message:security-updated when the manager reports an upgrade', async () => {
      // Simulate the plugin reporting an upgrade after a sender key
      // arrived: dispatch via the manager's listener mechanism and assert
      // the SDK event is emitted with the right shape.
      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      // Wire a listener on manager → emit SDK event the same way
      // XMPPClient.ensureE2EEManager does in production. We mirror that
      // wire here so the Chat-level test stays self-contained.
      manager.onSecurityContextUpdated(({ peer, messageId, securityContext }) => {
        rxBuilt.deps.emitSDK('message:security-updated', {
          conversationId: peer,
          messageId,
          securityContext,
        })
      })

      // The dummy plugin doesn't expose its captured ctx — we register a
      // tiny side plugin solely so the test can reach its
      // reportSecurityContextUpdate (the production channel a real
      // plugin would use to report a successful re-verify).
      const captureCtx = await capturePluginCtx(manager)
      captureCtx.reportSecurityContextUpdate({
        peer: 'bob@example.com',
        messageId: 'm-up',
        securityContext: { protocolId: 'capture', trust: 'tofu' },
      })

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'message:security-updated',
      ) as
        | {
            payload: {
              conversationId: string
              messageId: string
              securityContext: { protocolId: string; trust: string }
            }
          }
        | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload).toEqual({
        conversationId: 'bob@example.com',
        messageId: 'm-up',
        securityContext: { protocolId: 'capture', trust: 'tofu' },
      })
    })
  })

  describe('deferred decrypt — EME without plugin', () => {
    /**
     * Helper: build deps with no E2EE manager at all (getE2EEManager returns null).
     */
    function makeDepsNoManager(jid: string, extra: Partial<ModuleDependencies> = {}) {
      const emitted: unknown[] = []
      const sdkEmitted: unknown[] = []
      const deps: ModuleDependencies = {
        stores: null,
        presence: createPresenceReader(),
        sendStanza: async () => {},
        sendIQ: async () => xml('iq', {}) as Element,
        getCurrentJid: () => jid,
        emit: (event, ...args) => {
          emitted.push({ event, args })
        },
        emitSDK: (event, payload) => {
          sdkEmitted.push({ event, payload })
        },
        getXmpp: () => null,
        getE2EEManager: () => null,
        ...extra,
      }
      return { deps, emitted, sdkEmitted }
    }

    it('sets encryptedPayload when EME hint is present but no plugin claims', async () => {
      const built = makeDepsNoManager('me@example.com')
      const noManagerChat = new Chat(built.deps, new MAM(built.deps))

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-deferred-1' },
        xml('body', {}, '[OpenPGP-encrypted message]'),
        xml('openpgp', { xmlns: 'urn:xmpp:openpgp:0' }, 'base64ciphertext'),
        xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'urn:xmpp:openpgp:0', name: 'OpenPGP' }),
      )

      noManagerChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const chatMessageEvent = built.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as { payload: { message: { body: string; encryptedPayload?: string } } } | undefined

      expect(chatMessageEvent).toBeDefined()
      expect(chatMessageEvent!.payload.message.encryptedPayload).toBeDefined()
      expect(chatMessageEvent!.payload.message.encryptedPayload).toContain('urn:xmpp:openpgp:0')
      expect(chatMessageEvent!.payload.message.body).toBe('[OpenPGP-encrypted message]')
    })

    // Private room OMEMO is desktop-only: where rooms are never protected, room ciphertext keeps its fallback like a direct chat.
    it.each([
      { host: 'offers room OMEMO', extra: { requiresRoomOmemo: () => false }, fallback: false },
      { host: 'does not offer room OMEMO', extra: {}, fallback: true },
    ])('stashes live room ciphertext for retry where the host $host', async ({ extra, fallback }) => {
      const stores = createMockStores()
      stores.room.getRoom.mockReturnValue(createMockRoom('team@conference.example.com', { joined: true }))
      const built = makeDepsNoManager('me@example.com', { ...extra, stores })
      const noManagerChat = new Chat(built.deps, new MAM(built.deps))
      noManagerChat.handle(xml(
        'message',
        { from: 'team@conference.example.com/alice', to: 'me@example.com', type: 'groupchat', id: 'm-deferred-room' },
        xml('body', {}, 'This message is OMEMO encrypted.'),
        xml('encrypted', { xmlns: 'urn:xmpp:omemo:2' }, xml('header', { sid: '777' }), xml('payload', {}, 'AAAA')),
        xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'urn:xmpp:omemo:2', name: 'OMEMO' }),
      ))
      await new Promise((r) => setTimeout(r, 0))

      const roomMessageEvent = built.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'room:message',
      ) as { payload: { message: { body: string; encryptedPayload?: string } } } | undefined
      expect(roomMessageEvent!.payload.message.encryptedPayload).toContain('urn:xmpp:omemo:2')
      expect(roomMessageEvent!.payload.message.body === 'This message is OMEMO encrypted.').toBe(fallback)
    })

    it('does not set encryptedPayload on a plain message without EME', async () => {
      const built = makeDepsNoManager('me@example.com')
      const noManagerChat = new Chat(built.deps, new MAM(built.deps))

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-deferred-2' },
        xml('body', {}, 'Hello'),
      )

      noManagerChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const chatMessageEvent = built.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as { payload: { message: { body: string; encryptedPayload?: string } } } | undefined

      expect(chatMessageEvent).toBeDefined()
      expect(chatMessageEvent!.payload.message.encryptedPayload).toBeUndefined()
      expect(chatMessageEvent!.payload.message.body).toBe('Hello')
    })
  })

  describe('unsupported encryption — OMEMO with OpenPGP plugin registered', () => {
    it('emits fallback body + unsupportedEncryption tag and no encryptedPayload when a plugin is registered but cannot claim OMEMO', async () => {
      // manager has DummyPlaintextPlugin registered (hasPlugins() === true)
      // but that plugin only claims its own namespace — it won't touch OMEMO.
      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = xml(
        'message',
        { from: 'peer@example.com/r', to: 'me@example.com/x', id: 'omemo-1', type: 'chat' },
        xml('encrypted', { xmlns: 'eu.siacs.conversations.axolotl' }, 'cipher'),
        xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' }),
        xml('body', {}, 'I sent you an OMEMO encrypted message.'),
      )

      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const chatMessageEvent = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as
        | {
            payload: {
              message: {
                body: string
                encryptedPayload?: string
                unsupportedEncryption?: { namespace: string; name: string }
              }
            }
          }
        | undefined

      expect(chatMessageEvent).toBeDefined()
      expect(chatMessageEvent!.payload.message.body).toBe('I sent you an OMEMO encrypted message.')
      expect(chatMessageEvent!.payload.message.encryptedPayload).toBeUndefined()
      expect(chatMessageEvent!.payload.message.unsupportedEncryption).toEqual({
        namespace: 'eu.siacs.conversations.axolotl',
        name: 'OMEMO',
      })
    })

    it('emits room:message with unsupportedEncryption tag and fallback body for a groupchat OMEMO stanza', async () => {
      // Live room message path: processRoomMessage must mirror processChatMessage
      // and carry the unsupportedEncryption tag through to the RoomMessage.
      const roomJid = 'team@conference.example.com'
      const rxBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: () => {},
      })
      // processRoomMessage bails early if stores.room.getRoom returns undefined.
      // Provide a minimal stub so the path continues.
      rxBuilt.deps.stores = {
        room: {
          getRoom: () => ({
            jid: roomJid,
            name: 'team',
            nickname: 'me',
            joined: true,
            occupants: new Map(),
            unreadCount: 0,
            mentionsCount: 0,
            typingUsers: new Set(),
            isBookmarked: false,
          }),
        },
      } as unknown as import('../types').StoreBindings

      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = xml(
        'message',
        { from: `${roomJid}/peer`, to: 'me@example.com', id: 'room-omemo-1', type: 'groupchat' },
        xml('encrypted', { xmlns: 'eu.siacs.conversations.axolotl' }, 'cipher'),
        xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' }),
        xml('body', {}, 'I sent you an OMEMO encrypted message.'),
      )

      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const roomMessageEvent = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'room:message',
      ) as
        | {
            payload: {
              roomJid: string
              message: {
                body: string
                encryptedPayload?: string
                unsupportedEncryption?: { namespace: string; name: string }
              }
            }
          }
        | undefined

      expect(roomMessageEvent).toBeDefined()
      expect(roomMessageEvent!.payload.roomJid).toBe(roomJid)
      expect(roomMessageEvent!.payload.message.body).toBe('I sent you an OMEMO encrypted message.')
      expect(roomMessageEvent!.payload.message.encryptedPayload).toBeUndefined()
      expect(roomMessageEvent!.payload.message.unsupportedEncryption).toEqual({
        namespace: 'eu.siacs.conversations.axolotl',
        name: 'OMEMO',
      })
    })
  })

  // -------------------------------------------------------------------
  // Regression: a successfully-decrypted OpenPGP message must NOT be
  // tagged with unsupportedEncryption on the re-entry pass that follows
  // async decryption. The EME hint remains in the stanza after the
  // <openpgp> element is stripped; the old recordUnclaimedEME logic
  // treated "any plugin registered + unclaimed" as "unsupported", which
  // fired on re-entry even though the plugin HAD just decrypted the
  // message.
  // -------------------------------------------------------------------
  describe('re-entry after successful OpenPGP decryption', () => {
    it('does NOT tag the message as unsupportedEncryption after successful decrypt', async () => {
      const openpgpManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      await openpgpManager.register(new FakeOpenPGPPlugin())

      const built = makeDeps({
        jid: 'me@example.com',
        manager: openpgpManager,
        captureStanza: () => {},
      })
      const rxChat = new Chat(built.deps, new MAM(built.deps))

      const plaintext = 'Hello from OpenPGP'
      const encoded = Buffer.from(plaintext).toString('base64')
      const inbound = xml(
        'message',
        { from: 'peer@example.com/r', to: 'me@example.com', type: 'chat', id: 'ox-1' },
        xml('openpgp', { xmlns: OX_NS }, encoded),
        xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: OX_NS, name: 'OpenPGP' }),
        xml('body', {}, '[OpenPGP-encrypted message]'),
      )

      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const chatEvent = built.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message',
      ) as { payload: { message: { body: string; unsupportedEncryption?: unknown; encryptedPayload?: string } } } | undefined

      expect(chatEvent).toBeDefined()
      expect(chatEvent!.payload.message.body).toBe(plaintext)
      expect(chatEvent!.payload.message.unsupportedEncryption).toBeUndefined()
      expect(chatEvent!.payload.message.encryptedPayload).toBeUndefined()
    })
  })

  // -------------------------------------------------------------------
  // Regression: every chat-like outbound primitive must route through the
  // E2EE wrap. A leak in any of these paths (resend a failed encrypted
  // message, edit it, react to it) would publish the original plaintext
  // to the server even though the user opted into E2EE.
  // -------------------------------------------------------------------
  describe('outbound encryption — resendMessage', () => {
    it('replaces <body> with fallback and appends the encrypted element on resend', async () => {
      await chat.resendMessage('bob@example.com', 'second try', 'msg-retry-1')

      expect(captured).toHaveLength(1)
      const sent = captured[0]
      const body = sent.getChild('body')
      // The plaintext retry body must NOT reach the wire.
      expect(body?.text()).not.toContain('second try')
      expect(body?.text()).toBe('[dummy-plaintext payload]')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeDefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')).toBeDefined()
      expect(sent.getChild('store', 'urn:xmpp:hints')).toBeDefined()
    })

    it('strict mode throws E2EEEncryptionRequiredError instead of resending plaintext', async () => {
      const strictManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      strictManager.setSendPolicy('strict')
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: strictManager,
        captureStanza: (el) => captured.push(el),
      })
      const strictChat = new Chat(deps, new MAM(deps))

      await expect(
        strictChat.resendMessage('bob@example.com', 'leaky retry', 'msg-retry-2'),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(captured).toHaveLength(0)
    })

    it('blocks the resend (no plaintext) when a selected plugin throws mid-encrypt', async () => {
      // resendMessage shares applyE2EEToOutboundChat with sendMessage: a
      // selected plugin failing mid-encrypt must block the retry, never fall
      // back to resending the body in cleartext.
      vi.spyOn(manager, 'encryptOutbound').mockRejectedValue(
        new E2EEPluginError('permanent', 'peer-keys-awaiting-decision', 'every key waits for a decision'),
      )

      await expect(
        chat.resendMessage('bob@example.com', 'leaky retry', 'msg-retry-fail'),
      ).rejects.toBeInstanceOf(E2EEPluginError)
      expect(captured).toHaveLength(0)
    })

    it('throws when retrying a message whose attachment carries an aesgcm key', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const guardedChat = new Chat(deps, new MAM(deps))

      await expect(
        guardedChat.resendMessage('bob@example.com', 'retry photo', 'msg-retry-3', {
          url: 'https://upload.example.com/retry.bin',
          name: 'retry.jpg',
          mediaType: 'image/jpeg',
          encryption: {
            cipher: 'aes-256-gcm',
            key: new Uint8Array(32).fill(5),
            iv: new Uint8Array(12).fill(6),
          },
        }),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)

      expect(captured).toHaveLength(0)
    })
  })

  describe('outbound encryption — sendCorrection', () => {
    const sealedChildren = (sent: Element) => (parsePayloadEnvelope(
      Buffer.from(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')!.text(), 'base64').toString()) ?? []) as Element[]

    it('encrypts the corrected body for 1:1 chats', async () => {
      await chat.sendCorrection('bob@example.com', 'orig-id', 'fixed text')

      expect(captured).toHaveLength(1)
      const sent = captured[0]
      const body = sent.getChild('body')
      expect(body?.text()).not.toContain('fixed text')
      expect(body?.text()).not.toContain('[Corrected]')
      expect(body?.text()).toBe('[dummy-plaintext payload]')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeDefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')).toBeDefined()
      expect(sent.getChild('replace', 'urn:xmpp:message-correct:0')).toBeUndefined()
      expect(sealedChildren(sent).find(child => child.is('replace', 'urn:xmpp:message-correct:0'))?.attrs.id).toBe('orig-id')

      // No XEP-0428 fallback is attached to a correction (neither the old
      // "[Corrected] " prefix nor a <fallback for="NS_CORRECTION">), so the
      // encrypted stanza carries no fallback elements.
      const fallbacks = sent.children.filter(
        (c): c is Element =>
          typeof c !== 'string' && c.name === 'fallback' && c.attrs?.xmlns === 'urn:xmpp:fallback:0',
      )
      expect(fallbacks).toHaveLength(0)
    })

    it('repeats the correction marker outside when an envelope can only carry text', async () => {
      const encrypt = manager.encryptOutbound.bind(manager)
      vi.spyOn(manager, 'encryptOutbound').mockImplementation(async (...args) => {
        const result = await encrypt(...args)
        return result && { ...result, payload: { ...result.payload, needsOuterCorrection: true as const } }
      })
      await chat.sendCorrection('bob@example.com', 'orig-id', 'fixed text')

      const sent = captured[0]
      expect(sent.getChildren('replace', 'urn:xmpp:message-correct:0').map(el => el.attrs.id)).toEqual(['orig-id'])
      expect(sealedChildren(sent).find(child => child.is('replace', 'urn:xmpp:message-correct:0'))?.attrs.id).toBe('orig-id')
      expect(sent.getChild('body')?.text()).toBe('[dummy-plaintext payload]')
    })

    it('strict mode throws when correcting to an E2EE-unreachable peer', async () => {
      const strictManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      strictManager.setSendPolicy('strict')
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: strictManager,
        captureStanza: (el) => captured.push(el),
      })
      const strictChat = new Chat(deps, new MAM(deps))

      await expect(
        strictChat.sendCorrection('bob@example.com', 'orig-id', 'leaky edit'),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(captured).toHaveLength(0)
    })

    it('blocks the correction (no plaintext) when a selected plugin throws mid-encrypt', async () => {
      // sendCorrection shares applyE2EEToOutboundChat: a selected plugin
      // failing mid-encrypt must block the edit, never push the corrected
      // body to the server in cleartext.
      vi.spyOn(manager, 'encryptOutbound').mockRejectedValue(
        new E2EEPluginError('permanent', 'peer-keys-awaiting-decision', 'every key waits for a decision'),
      )

      await expect(
        chat.sendCorrection('bob@example.com', 'orig-id', 'leaky edit'),
      ).rejects.toBeInstanceOf(E2EEPluginError)
      expect(captured).toHaveLength(0)
    })

    it('throws when correcting a message whose attachment carries an aesgcm key', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const guardedChat = new Chat(deps, new MAM(deps))

      await expect(
        guardedChat.sendCorrection('bob@example.com', 'orig-id', 'updated caption', {
          url: 'https://upload.example.com/edit.bin',
          name: 'edit.jpg',
          mediaType: 'image/jpeg',
          encryption: {
            cipher: 'aes-256-gcm',
            key: new Uint8Array(32).fill(7),
            iv: new Uint8Array(12).fill(8),
          },
        }),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)

      expect(captured).toHaveLength(0)
    })

    it('strips the OOB fallback when encrypting a correction with attachment', async () => {
      await chat.sendCorrection('bob@example.com', 'orig-id', 'new caption', {
        url: 'https://upload.example.com/photo.bin',
        name: 'photo.jpg',
        mediaType: 'image/jpeg',
        encryption: {
          cipher: 'aes-256-gcm',
          key: new Uint8Array(32).fill(9),
          iv: new Uint8Array(12).fill(10),
        },
      })

      expect(captured).toHaveLength(1)
      const sent = captured[0]

      expect(sent.getChild('replace', 'urn:xmpp:message-correct:0')).toBeUndefined()
      expect(sealedChildren(sent).find(child => child.is('replace', 'urn:xmpp:message-correct:0'))?.attrs.id).toBe('orig-id')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeDefined()

      const fallbacks = sent.children.filter(
        (c): c is Element =>
          typeof c !== 'string' && c.name === 'fallback' && c.attrs?.xmlns === 'urn:xmpp:fallback:0',
      )
      expect(fallbacks).toHaveLength(0)
    })

    it('corrects a confirmed plaintext room message in plaintext', async () => {
      const roomBuilt = makeDeps({
        jid: 'me@example.com',
        manager,
        captureStanza: (el) => captured.push(el),
        rooms: ['room@conf.example.com'],
      })
      // The store holds our original as a plaintext row, and no other row of ours under its id.
      const original = { id: 'orig-id', from: 'room@conf.example.com/me', body: 'fixd text', isOutgoing: true }
      Object.assign(roomBuilt.deps.stores!.room, {
        getRoom: (jid: string) => ({ jid, nickname: 'me' }),
        getMessageByReference: async () => original,
        getMessagesBySenderId: async () => [original],
      })
      await new Chat(roomBuilt.deps, new MAM(roomBuilt.deps)).sendCorrection('room@conf.example.com', 'orig-id', 'fixed text')

      expect(captured).toHaveLength(1)
      const sent = captured[0]
      const body = sent.getChild('body')
      expect(body?.text()).toBe('fixed text')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeUndefined()
    })
  })

  describe('outbound encryption — sendReaction', () => {
    /**
     * Build a deps object with a `chat.getMessage` stub that hands out a
     * fixed "original" message. Reactions no longer quote that body, so the
     * `originalBody` is only here to prove — via these tests — that no
     * cleartext copy of it ever reaches the wire.
     */
    function makeDepsWithOriginal(options: {
      manager: E2EEManager
      originalBody: string,
    }): {
      deps: ModuleDependencies
      capturedStanzas: Element[]
      sdkEmitted: unknown[]
    } {
      const capturedStanzas: Element[] = []
      const built = makeDeps({
        jid: 'me@example.com',
        manager: options.manager,
        captureStanza: (el) => capturedStanzas.push(el),
      })
      // Cast through unknown — we only stub the methods sendReaction
      // touches (chat.getMessage). The full StoreBindings surface is
      // huge and irrelevant to this test.
      built.deps.stores = {
        chat: {
          getMessage: () => ({
            id: 'orig-id',
            from: 'bob@example.com',
            body: options.originalBody,
          } as unknown as import('../types').Message),
        },
        // Chat asks the room store whether the target is a room. Here it is a
        // person, so the lookup finds nothing.
        room: { getRoom: () => undefined },
      } as unknown as import('../types').StoreBindings
      return { deps: built.deps, capturedStanzas, sdkEmitted: built.sdkEmitted }
    }

    it('moves the <reactions> element inside the encrypted payload when the peer can be encrypted to', async () => {
      const built = makeDepsWithOriginal({
        manager,
        originalBody: 'super secret original message',
      })
      const reactingChat = new Chat(built.deps, new MAM(built.deps))

      await reactingChat.sendReaction('bob@example.com', 'orig-id', ['👍'])

      expect(built.capturedStanzas).toHaveLength(1)
      const sent = built.capturedStanzas[0]

      // No cleartext reaction, no body, no legacy reply machinery on the wire.
      expect(sent.getChild('reactions', 'urn:xmpp:reactions:0')).toBeUndefined()
      expect(sent.getChild('body')).toBeUndefined()
      expect(sent.getChild('reply', 'urn:xmpp:reply:0')).toBeUndefined()

      // Encrypted payload + EME + store hint instead.
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeDefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')?.attrs.namespace).toBe(
        'urn:fluux:e2ee-dummy:0',
      )
      expect(sent.getChild('store', 'urn:xmpp:hints')).toBeDefined()
    })

    it('round-trips an encrypted reaction back to a chat:reactions event', async () => {
      verifySignatures(manager)
      // Send encrypted, then replay the captured stanza as if Bob sent it.
      await chat.sendReaction('bob@example.com', 'orig-id', ['👍'])
      const outgoing = captured[0]
      expect(outgoing.getChild('reactions', 'urn:xmpp:reactions:0')).toBeUndefined()

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-react-rt' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )

      const rxBuilt = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:reactions',
      ) as { payload: { conversationId: string; messageId: string; emojis: string[] } } | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload.conversationId).toBe('bob@example.com')
      expect(evt!.payload.messageId).toBe('orig-id')
      expect(evt!.payload.emojis).toEqual(['👍'])
    })

    it('strict mode throws when reacting to an E2EE-unreachable peer', async () => {
      const strictManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      strictManager.setSendPolicy('strict')
      const built = makeDepsWithOriginal({
        manager: strictManager,
        originalBody: 'must stay encrypted',
      })
      const strictChat = new Chat(built.deps, new MAM(built.deps))

      await expect(
        strictChat.sendReaction('bob@example.com', 'orig-id', ['🔥']),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(built.capturedStanzas).toHaveLength(0)
    })

    it('sends a clean bodiless reaction even when no E2EE manager is wired', async () => {
      // We no longer attach a reply-quote fallback to reactions — modern
      // clients render <reactions/> natively, and the fallback surfaced
      // reactions as quoted replies in other clients. This holds with or
      // without E2EE; an unencrypted account simply sends the bare reaction.
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const built = makeDepsWithOriginal({
        manager: emptyManager,
        originalBody: 'legacy chat — already plaintext anyway',
      })
      const plainChat = new Chat(built.deps, new MAM(built.deps))

      await plainChat.sendReaction('bob@example.com', 'orig-id', ['🎉'])

      const sent = built.capturedStanzas[0]
      expect(sent.getChild('reactions', 'urn:xmpp:reactions:0')).toBeDefined()
      expect(sent.getChild('body')).toBeUndefined()
      expect(sent.getChild('reply', 'urn:xmpp:reply:0')).toBeUndefined()
      expect(sent.getChildren('fallback', 'urn:xmpp:fallback:0')).toHaveLength(0)
      // Bodiless reaction still gets a store hint for MAM archival.
      expect(sent.getChild('store', 'urn:xmpp:hints')).toBeDefined()
    })
  })

  describe('inbound encrypted reaction — rejected signature', () => {
    /** Replay an outgoing encrypted stanza as if it arrived from Bob. */
    function asInbound(outgoing: Element, id: string): Element {
      return xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )
    }

    async function rejectingChat(): Promise<{ chat: Chat; sdkEmitted: unknown[] }> {
      const rejectingManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      await rejectingManager.register(new RejectingDummyPlugin())
      const built = makeDeps({
        jid: 'me@example.com',
        manager: rejectingManager,
        captureStanza: () => {},
      })
      return { chat: new Chat(built.deps, new MAM(built.deps)), sdkEmitted: built.sdkEmitted }
    }

    it('drops a forged (rejected-signature) bodiless reaction instead of showing a ghost message', async () => {
      // Build the on-wire encrypted reaction with the working dummy plugin.
      await chat.sendReaction('bob@example.com', 'orig-id', ['👍'])
      const inbound = asInbound(captured[0], 'm-react-rejected')

      const { chat: rxChat, sdkEmitted: rxEmitted } = await rejectingChat()
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      // A forged reaction must NOT be applied and must NOT surface as a bubble.
      expect(rxEmitted.find((e) => (e as { event: string }).event === 'chat:reactions')).toBeUndefined()
      expect(rxEmitted.find((e) => (e as { event: string }).event === 'chat:message')).toBeUndefined()
    })

    it('still surfaces a rejected-signature *message* (which has a body) as [Message rejected]', async () => {
      // Regression guard: a real message carries a fallback <body>, so a rejected
      // signature must still warn the user — only bodiless signals are dropped.
      await chat.sendMessage('bob@example.com', 'hello bob')
      const inbound = asInbound(captured[0], 'm-msg-rejected')

      const { chat: rxChat, sdkEmitted: rxEmitted } = await rejectingChat()
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const msgEvt = rxEmitted.find((e) => (e as { event: string }).event === 'chat:message') as
        | { payload: { message: { body: string } } }
        | undefined
      expect(msgEvt).toBeDefined()
      expect(msgEvt!.payload.message.body).toBe('[Message rejected: invalid signature]')
    })
  })

  describe('outbound encryption — sendRetraction', () => {
    it('encrypts the retract element and hides the retraction notice for E2EE peers', async () => {
      await chat.sendRetraction('bob@example.com', 'orig-id')

      expect(captured).toHaveLength(1)
      const sent = captured[0]

      // The retract element and its target id are inside the encrypted payload.
      expect(sent.getChild('retract', 'urn:xmpp:message-retract:1')).toBeUndefined()
      // The retraction-revealing English body is replaced by the generic fallback.
      expect(sent.getChild('body')?.text()).toBe('[dummy-plaintext payload]')
      // The now-stale <fallback for=NS_RETRACT> is gone.
      const retractFallback = sent
        .getChildren('fallback', 'urn:xmpp:fallback:0')
        .find((el) => el.attrs?.for === 'urn:xmpp:message-retract:1')
      expect(retractFallback).toBeUndefined()
      // Encrypted payload + EME present.
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeDefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')).toBeDefined()
    })

    it('round-trips an encrypted retraction back to a chat:message-updated event', async () => {
      verifySignatures(manager)
      await chat.sendRetraction('bob@example.com', 'orig-id')
      const outgoing = captured[0]

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-retract-rt' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )

      const rxBuilt = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      // handleIncomingRetraction needs the original message to confirm the sender.
      rxBuilt.deps.stores = {
        chat: {
          getMessage: () => ({
            id: 'orig-id',
            from: 'bob@example.com',
            body: 'will be retracted',
          } as unknown as import('../types').Message),
        },
        // Chat asks the room store whether the target is a room. Here it is a
        // person, so the lookup finds nothing.
        room: { getRoom: () => undefined },
      } as unknown as import('../types').StoreBindings
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message-updated',
      ) as { payload: { messageId: string; updates: { isRetracted?: boolean } } } | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload.messageId).toBe('orig-id')
      expect(evt!.payload.updates.isRetracted).toBe(true)
    })

    it('strict mode throws instead of retracting in plaintext to an unreachable peer', async () => {
      const strictManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      strictManager.setSendPolicy('strict')
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: strictManager,
        captureStanza: (el) => captured.push(el),
      })
      const strictChat = new Chat(deps, new MAM(deps))

      await expect(
        strictChat.sendRetraction('bob@example.com', 'orig-id'),
      ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(captured).toHaveLength(0)
    })

    it('keeps the cleartext retraction notice when no E2EE plugin is registered', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendRetraction('bob@example.com', 'orig-id')

      const sent = captured[0]
      expect(sent.getChild('retract', 'urn:xmpp:message-retract:1')).toBeDefined()
      expect(sent.getChild('body')?.text()).toContain('attempted to retract')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeUndefined()
    })
  })

  describe('outbound encryption — sendLinkPreview', () => {
    const preview = {
      url: 'https://secret.example.com/article',
      title: 'Confidential Title',
      description: 'A description the server must not see',
      image: 'https://secret.example.com/preview.jpg',
      siteName: 'Secret Site',
    }

    it('moves the OGP fastening inside the encrypted payload and keeps no-store', async () => {
      await chat.sendLinkPreview('bob@example.com', 'orig-id', preview)

      expect(captured).toHaveLength(1)
      const sent = captured[0]

      // The apply-to fastening (carrying url/title/description/image) is encrypted.
      expect(sent.getChild('apply-to', 'urn:xmpp:fasten:0')).toBeUndefined()
      expect(sent.toString()).not.toContain('Confidential Title')
      expect(sent.toString()).not.toContain('secret.example.com')
      // Encrypted payload + EME, and the no-store hint preserved (not <store>).
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeDefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')).toBeDefined()
      expect(sent.getChild('no-store', 'urn:xmpp:hints')).toBeDefined()
      expect(sent.getChild('store', 'urn:xmpp:hints')).toBeUndefined()
    })

    it('round-trips an encrypted link preview back to a chat:message-updated event', async () => {
      verifySignatures(manager)
      await chat.sendLinkPreview('bob@example.com', 'orig-id', preview)
      const outgoing = captured[0]

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-ogp-rt' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )

      const rxBuilt = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message-updated',
      ) as { payload: { messageId: string; unauthenticated?: true; updates: { linkPreview?: { title?: string } } } } | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload.messageId).toBe('orig-id')
      expect(evt!.payload.unauthenticated).toBeUndefined()
      expect(evt!.payload.updates.linkPreview?.title).toBe('Confidential Title')
    })

    it('sends the preview in cleartext (no-store) when no E2EE plugin is registered', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendLinkPreview('bob@example.com', 'orig-id', preview)

      const sent = captured[0]
      const applyTo = sent.getChild('apply-to', 'urn:xmpp:fasten:0')
      expect(applyTo).toBeDefined()
      // Interop wire format: OGP <meta> are direct children of <apply-to>, with
      // no invalid <external> wrapper (mod_ogp / Gajim / Movim convention).
      expect(applyTo!.getChild('external', 'urn:xmpp:fasten:0')).toBeUndefined()
      const metas = applyTo!.getChildren('meta', 'http://www.w3.org/1999/xhtml')
      expect(metas.map((m) => m.attrs.property)).toContain('og:title')
      expect(sent.getChild('no-store', 'urn:xmpp:hints')).toBeDefined()
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeUndefined()
    })

    // Build a Chat with no E2EE plugin so the fastening goes out in cleartext and
    // its wire format is directly inspectable.
    const makePlainChat = (rooms?: string[]) => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const localCaptured: Element[] = []
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => localCaptured.push(el),
        rooms,
      })
      return { chat: new Chat(deps, new MAM(deps)), captured: localCaptured }
    }

    // Collapse the OGP <meta> children of <apply-to> into a { property: content } map.
    const ogMapOf = (sent: Element): Record<string, string> => {
      const applyTo = sent.getChild('apply-to', 'urn:xmpp:fasten:0')!
      const map: Record<string, string> = {}
      for (const m of applyTo.getChildren('meta', 'http://www.w3.org/1999/xhtml')) {
        map[m.attrs.property] = m.attrs.content
      }
      return map
    }

    it('emits every OGP field as a direct <meta> child with the XHTML namespace', async () => {
      const { chat: plainChat, captured: local } = makePlainChat()

      await plainChat.sendLinkPreview('bob@example.com', 'orig-id', preview)

      const applyTo = local[0].getChild('apply-to', 'urn:xmpp:fasten:0')!
      expect(applyTo.attrs.id).toBe('orig-id')
      // Every <meta> uses the XHTML namespace.
      const metas = applyTo.getChildren('meta', 'http://www.w3.org/1999/xhtml')
      expect(metas).toHaveLength(5)
      for (const m of metas) expect(m.attrs.xmlns).toBe('http://www.w3.org/1999/xhtml')
      expect(ogMapOf(local[0])).toEqual({
        'og:url': 'https://secret.example.com/article',
        'og:title': 'Confidential Title',
        'og:description': 'A description the server must not see',
        'og:image': 'https://secret.example.com/preview.jpg',
        'og:site_name': 'Secret Site',
      })
    })

    it('omits optional OGP fields that are absent from the preview (only og:url is mandatory)', async () => {
      const { chat: plainChat, captured: local } = makePlainChat()

      await plainChat.sendLinkPreview('bob@example.com', 'orig-id', { url: 'https://example.com/a' })

      expect(ogMapOf(local[0])).toEqual({ 'og:url': 'https://example.com/a' })
    })

    it('sends a groupchat preview in cleartext with the interop wire format (no encryption)', async () => {
      const { chat: plainChat, captured: local } = makePlainChat(['room@muc.example.com'])

      await plainChat.sendLinkPreview('room@muc.example.com', 'muc-orig', preview)

      const sent = local[0]
      expect(sent.attrs.to).toBe('room@muc.example.com')
      expect(sent.attrs.type).toBe('groupchat')
      // groupchat is never encrypted (only 1:1 chat fastenings are).
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeUndefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')).toBeUndefined()
      const applyTo = sent.getChild('apply-to', 'urn:xmpp:fasten:0')
      expect(applyTo).toBeDefined()
      expect(applyTo!.getChild('external', 'urn:xmpp:fasten:0')).toBeUndefined()
      expect(ogMapOf(sent)['og:title']).toBe('Confidential Title')
      expect(sent.getChild('no-store', 'urn:xmpp:hints')).toBeDefined()
    })

    it('renders a foreign (mod_ogp / Gajim) preview: meta direct under apply-to, no <external>', () => {
      const rxBuilt = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      // Shape emitted by Prosody mod_ogp: OGP <meta> as direct children of
      // <apply-to>, from the room, applying to the message's id/origin-id.
      const inbound = xml(
        'message',
        { from: 'room@muc.example.com/alice', to: 'me@example.com', type: 'groupchat', id: 'muc-msg-1' },
        xml(
          'apply-to',
          { xmlns: 'urn:xmpp:fasten:0', id: 'muc-msg-1' },
          xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:url', content: 'https://example.com/a' }),
          xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:title', content: 'Foreign Title' }),
          xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:image', content: 'https://example.com/i.jpg' }),
        ),
      )

      rxChat.handle(inbound)

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'room:message-updated',
      ) as { payload: { roomJid: string; messageId: string; updates: { linkPreview?: { title?: string; image?: string } } } } | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload.roomJid).toBe('room@muc.example.com')
      expect(evt!.payload.messageId).toBe('muc-msg-1')
      expect(evt!.payload.updates.linkPreview?.title).toBe('Foreign Title')
      expect(evt!.payload.updates.linkPreview?.image).toBe('https://example.com/i.jpg')
    })

    it('renders a foreign 1:1 preview (direct-meta apply-to on a chat stanza)', () => {
      const rxBuilt = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'chat-msg-1' },
        xml(
          'apply-to',
          { xmlns: 'urn:xmpp:fasten:0', id: 'chat-msg-1' },
          xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:url', content: 'https://example.com/a' }),
          xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:title', content: 'Foreign 1:1' }),
        ),
      )

      rxChat.handle(inbound)

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:message-updated',
      ) as { payload: { conversationId: string; messageId: string; updates: { linkPreview?: { title?: string } } } } | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload.conversationId).toBe('bob@example.com')
      expect(evt!.payload.messageId).toBe('chat-msg-1')
      expect(evt!.payload.updates.linkPreview?.title).toBe('Foreign 1:1')
    })

    it('still renders an inbound legacy <external>-wrapped preview (older Fluux builds)', () => {
      const rxBuilt = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))

      const inbound = xml(
        'message',
        { from: 'room@muc.example.com/alice', to: 'me@example.com', type: 'groupchat', id: 'muc-legacy-1' },
        xml(
          'apply-to',
          { xmlns: 'urn:xmpp:fasten:0', id: 'muc-legacy-1' },
          xml(
            'external',
            { xmlns: 'urn:xmpp:fasten:0', name: 'ogp' },
            xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:url', content: 'https://example.com/a' }),
            xml('meta', { xmlns: 'http://www.w3.org/1999/xhtml', property: 'og:title', content: 'Legacy Wrapped' }),
          ),
        ),
      )

      rxChat.handle(inbound)

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'room:message-updated',
      ) as { payload: { updates: { linkPreview?: { title?: string } } } } | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload.updates.linkPreview?.title).toBe('Legacy Wrapped')
    })
  })

  describe('reply-quote leak protection (cleartext reply to an encrypted message)', () => {
    const encryptedReply = {
      message: { type: 'chat' as const, id: 'orig', stanzaId: undefined, originId: undefined, conversationId: 'bob@example.com', timestamp: new Date(0), from: 'bob@example.com', body: 'the code is 4471', isOutgoing: false,
        securityContext: { protocolId: 'openpgp', trust: 'verified' as const } },
    }

    it('strips the quote from the outer body when the reply is sent in CLEARTEXT', async () => {
      // Fresh manager with no plugins → the send goes out unencrypted.
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendMessage('bob@example.com', 'sure thing', { replyTo: encryptedReply })

      const sent = captured[0]
      const body = sent.getChild('body')?.text() ?? ''
      // The decrypted quote must NOT appear in the cleartext body.
      expect(body).not.toContain('4471')
      expect(body).not.toContain('> bob@example.com wrote:')
      expect(body).toBe('sure thing')

      // The reply fallback marker is dropped (its [0, end) region no longer exists)…
      const replyFallback = sent
        .getChildren('fallback', 'urn:xmpp:fallback:0')
        .find((el) => el.attrs?.for === 'urn:xmpp:reply:0')
      expect(replyFallback).toBeUndefined()

      // …but the reply reference itself survives so threading / jump-to still works.
      const reply = sent.getChild('reply', 'urn:xmpp:reply:0')
      expect(reply).toBeDefined()
      expect(reply?.attrs.id).toBe('orig')
    })

    it('keeps the quote INSIDE the encrypted payload when the reply is encrypted', async () => {
      // `chat` uses the DummyPlaintextPlugin (registered in beforeEach) → encrypts.
      await chat.sendMessage('bob@example.com', 'sure thing', { replyTo: encryptedReply })

      const sent = captured[0]
      // Outer body is the generic fallback, never the quote.
      expect(sent.getChild('body')?.text()).toBe('[dummy-plaintext payload]')
      expect(sent.getChild('body')?.text()).not.toContain('4471')

      // The reply fallback marker is preserved on the encrypted path.
      const replyFallback = sent
        .getChildren('fallback', 'urn:xmpp:fallback:0')
        .find((el) => el.attrs?.for === 'urn:xmpp:reply:0')
      expect(replyFallback).toBeDefined()

      // The quote still reaches the recipient — it is inside the encrypted payload.
      const enc = sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')
      expect(enc).toBeDefined()
      const decoded = Buffer.from(enc!.text(), 'base64').toString('utf8')
      expect(decoded).toContain('4471')
    })

    it('does NOT strip a cleartext reply to a cleartext message (no regression)', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendMessage('bob@example.com', 'sure thing', {
        // No securityContext: the quoted message arrived in the clear.
        replyTo: { message: { type: 'chat', id: 'orig', stanzaId: undefined, originId: undefined, conversationId: 'bob@example.com', timestamp: new Date(0), from: 'bob@example.com', body: 'hello there', isOutgoing: false } },
      })

      const sent = captured[0]
      const body = sent.getChild('body')?.text() ?? ''
      // The quote is preserved exactly as today.
      expect(body).toContain('> bob@example.com wrote:')
      expect(body).toContain('hello there')
      const replyFallback = sent
        .getChildren('fallback', 'urn:xmpp:fallback:0')
        .find((el) => el.attrs?.for === 'urn:xmpp:reply:0')
      expect(replyFallback).toBeDefined()
    })

    it('refuses to retry a file that first went out encrypted when encryption no longer applies', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({ jid: 'me@example.com', manager: emptyManager, captureStanza: (el) => captured.push(el) })
      const plainChat = new Chat(deps, new MAM(deps))
      const attachment = { url: 'https://upload.example.com/file.bin', name: 'file.bin', mediaType: 'application/octet-stream' }
      await expect(plainChat.resendMessage('bob@example.com', '', 'm1', attachment, undefined, undefined, true))
        .rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
      expect(captured).toHaveLength(0)
      await plainChat.resendMessage('bob@example.com', '', 'm2', attachment)
      expect(captured).toHaveLength(1)
    })

    it('shifts OOB fallback offsets when a cleartext reply to an encrypted message carries an attachment', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      const attachmentUrl = 'https://upload.example.com/file.bin'
      await plainChat.sendMessage('bob@example.com', 'sure thing', { replyTo: { message: { type: 'chat', id: 'orig', stanzaId: undefined, originId: undefined, conversationId: 'bob@example.com', timestamp: new Date(0), from: 'bob@example.com', body: 'the code is 4471', isOutgoing: false, securityContext: { protocolId: 'openpgp', trust: 'verified' } } }, attachment: { url: attachmentUrl, name: 'file.bin', mediaType: 'application/octet-stream' } })

      const sent = captured[0]
      const body = sent.getChild('body')?.text() ?? ''
      // Quote stripped, but caption and URL preserved.
      expect(body).not.toContain('4471')
      expect(body).not.toContain('> bob@example.com wrote:')
      expect(body).toContain('sure thing')
      expect(body).toContain(attachmentUrl)

      // Reply fallback dropped, reply reference kept.
      expect(
        sent.getChildren('fallback', 'urn:xmpp:fallback:0').find((el) => el.attrs?.for === 'urn:xmpp:reply:0'),
      ).toBeUndefined()
      expect(sent.getChild('reply', 'urn:xmpp:reply:0')).toBeDefined()

      // OOB fallback offsets must still point exactly at the URL region of the
      // (now quote-stripped) body — proves the offset shift is correct.
      const oobFallback = sent
        .getChildren('fallback', 'urn:xmpp:fallback:0')
        .find((el) => el.attrs?.for === 'jabber:x:oob')
      expect(oobFallback).toBeDefined()
      const start = Number(oobFallback!.getChild('body')?.attrs.start)
      const end = Number(oobFallback!.getChild('body')?.attrs.end)
      expect(body.slice(start, end)).toBe(attachmentUrl)
    })
  })

  describe('outbound encryption — sendEasterEgg', () => {
    it('moves the easter-egg element inside the encrypted payload and keeps no-store', async () => {
      await chat.sendEasterEgg('bob@example.com', 'confetti')

      expect(captured).toHaveLength(1)
      const sent = captured[0]

      expect(sent.getChild('easter-egg', 'urn:fluux:easter-egg:0')).toBeUndefined()
      expect(sent.toString()).not.toContain('confetti')
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeDefined()
      expect(sent.getChild('encryption', 'urn:xmpp:eme:0')).toBeDefined()
      expect(sent.getChild('no-store', 'urn:xmpp:hints')).toBeDefined()
      expect(sent.getChild('store', 'urn:xmpp:hints')).toBeUndefined()
    })

    it('round-trips an encrypted easter egg back to a chat:animation event', async () => {
      await chat.sendEasterEgg('bob@example.com', 'confetti')
      const outgoing = captured[0]

      const inbound = xml(
        'message',
        { from: 'bob@example.com/r', to: 'me@example.com', type: 'chat', id: 'm-egg-rt' },
        ...outgoing.children.filter((c) => typeof c === 'string' || c.name !== 'active'),
      )

      const rxBuilt = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
      const rxChat = new Chat(rxBuilt.deps, new MAM(rxBuilt.deps))
      rxChat.handle(inbound)
      await new Promise((r) => setTimeout(r, 0))

      const evt = rxBuilt.sdkEmitted.find(
        (e) => (e as { event: string }).event === 'chat:animation',
      ) as { payload: { conversationId: string; animation: string } } | undefined
      expect(evt).toBeDefined()
      expect(evt!.payload.conversationId).toBe('bob@example.com')
      expect(evt!.payload.animation).toBe('confetti')
    })

    it('sends the easter egg in cleartext (no-store) when no E2EE plugin is registered', async () => {
      const emptyManager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: stubXmppPrimitives(async () => {}),
        account: { jid: 'me@example.com' },
      })
      const { deps } = makeDeps({
        jid: 'me@example.com',
        manager: emptyManager,
        captureStanza: (el) => captured.push(el),
      })
      const plainChat = new Chat(deps, new MAM(deps))

      await plainChat.sendEasterEgg('bob@example.com', 'confetti')

      const sent = captured[0]
      expect(sent.getChild('easter-egg', 'urn:fluux:easter-egg:0')).toBeDefined()
      expect(sent.getChild('no-store', 'urn:xmpp:hints')).toBeDefined()
      expect(sent.getChild('plain', 'urn:fluux:e2ee-dummy:0')).toBeUndefined()
    })
  })
})

/**
 * Register a throwaway plugin solely to capture the {@link PluginContext}
 * the manager builds. The `reportSecurityContextUpdate` method on the
 * captured ctx is the production-side channel a real plugin uses to report
 * a re-verification result.
 */
async function capturePluginCtx(
  manager: import('../e2ee').E2EEManager,
): Promise<import('../e2ee').PluginContext> {
  let captured: import('../e2ee').PluginContext | null = null
  const probe: import('../e2ee').E2EEPlugin = {
    descriptor: {
      id: 'capture',
      displayName: 'Capture probe',
      securityLevel: 1,
      features: {
        forwardSecrecy: false,
        postCompromiseSecurity: false,
        multiDevice: false,
        groupChat: false,
        asynchronous: false,
        deniability: false,
      },
    },
    init: async (ctx) => {
      captured = ctx
    },
    shutdown: async () => {},
    ensureIdentity: async () => ({ fingerprint: 'capture' }),
    probePeer: async () => ({ supported: false, ttl: 0 }),
    openConversation: async () => ({ protocolId: 'capture', state: {} }),
    closeConversation: async () => {},
    encrypt: async () => ({ protocolId: 'capture', stanzaElement: { name: 'x', attrs: {}, children: [] } }),
    decrypt: async () => ({
      plaintext: new Uint8Array(),
      senderDevice: { jid: '', deviceId: '' },
      securityContext: { protocolId: 'capture', trust: 'untrusted' },
    }),
    getVerificationMethods: () => [],
    startVerification: async () => {
      throw new Error('unused')
    },
    getPeerTrust: async () => 'unknown',
    getDeviceTrust: async () => 'unknown',
    tryClaimInbound: () => null,
  }
  await manager.register(probe)
  if (!captured) throw new Error('capturePluginCtx: ctx was not captured')
  return captured
}

// FLM-168: slow replay integration belongs only to its actual targets. A ping
// deadline and a new live message are not evidence of targeted completion.
describe('scoped replay decryption ownership', () => {
  it.each(['stream', 'delayed', 'live'] as const)('tracks %s traffic through decrypt and carbon re-entry', async kind => {
    connectionStore.getState().reset()
    connectionStore.getState().setStatus('online')
    const manager = await makeManagerWithDummyPlugin('me@example.com')
    const payload = await manager.encryptOutbound({ kind: 'direct', peer: 'bob@example.com' }, new TextEncoder().encode('Recovered after outage'))
    if (!payload) throw new Error('Missing encrypted fixture')
    let unblock!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { unblock = resolve })
    const decrypting = new Promise<void>(resolve => { entered = resolve })
    const original = manager.decryptInbound.bind(manager)
    vi.spyOn(manager, 'decryptInbound').mockImplementation(async (...args) => {
      entered()
      await gate
      return original(...args)
    })
    const h = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
    const stores = createMockStores()
    stores.connection.beginUpdate.mockImplementation(connectionStore.getState().beginUpdate)
    stores.connection.isReceivingReplay.mockImplementation(connectionStore.getState().isReceivingReplay)
    h.deps.stores = stores
    const chat = new Chat(h.deps, new MAM(h.deps))
    const endReplay = kind === 'stream' ? connectionStore.getState().beginReplay() : () => {}
    const inner = (sent: boolean) => xml('message', {
      from: sent ? 'me@example.com/other' : 'bob@example.com/phone',
      to: sent ? 'bob@example.com' : 'me@example.com', type: 'chat', id: sent ? 'replayed-sent' : 'replayed-incoming',
    }, xml(payload.payload.stanzaElement.name, payload.payload.stanzaElement.attrs,
      ...(payload.payload.stanzaElement.children as (string | Element)[])),
    ...(kind === 'delayed' ? [xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-01-26T12:00:00Z' })] : []))
    try {
      chat.handle(inner(false))
      for (const sent of [false, true]) chat.handle(xml('message', { from: 'me@example.com' },
        xml(sent ? 'sent' : 'received', { xmlns: 'urn:xmpp:carbons:2' }, xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, inner(sent)))))
      await decrypting
      endReplay()
      expect(connectionStore.getState().isReceivingReplay()).toBe(false)
      expect(connectionStore.getState().updates['chat:bob@example.com']?.owners ?? 0).toBe(kind === 'live' ? 0 : 3)
      expect(h.sdkEmitted.filter(e => (e as { event: string }).event === 'chat:message')).toHaveLength(0)
      unblock()
      await chat.whenLiveDecryptsSettled()
      expect(connectionStore.getState().updates['chat:bob@example.com']?.owners ?? 0).toBe(0)
      expect(h.sdkEmitted.filter(e => (e as { event: string }).event === 'chat:message')).toHaveLength(3)
    } finally {
      unblock()
      endReplay()
      await chat.whenLiveDecryptsSettled()
      connectionStore.getState().reset()
    }
  })
})


it.each(['groupchat', 'chat'] as const)('keeps delayed room %s retrieval active through asynchronous arrival publication (FLM-168)', async type => {
  connectionStore.getState().reset()
  connectionStore.getState().setStatus('online')
  const manager = await makeManagerWithDummyPlugin('me@example.com')
  const h = makeDeps({ jid: 'me@example.com', manager, captureStanza: () => {} })
  const stores = createMockStores()
  stores.connection.beginUpdate.mockImplementation(connectionStore.getState().beginUpdate)
  stores.room.getRoom.mockReturnValue({ jid: 'team@conference.example.com', nickname: 'Me', occupants: new Map() } as never)
  let publish!: (current: boolean) => void
  const arrival = new Promise<boolean>(resolve => { publish = resolve })
  stores.room.waitForMessageArrivals.mockReturnValue(arrival)
  h.deps.stores = stores
  const chat = new Chat(h.deps, new MAM(h.deps))
  try {
    chat.handle(xml('message', { from: 'team@conference.example.com/Emma', type, id: 'delayed-room-row' },
      xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-01-26T12:00:00Z' }),
      ...(type === 'chat' ? [xml('x', { xmlns: 'http://jabber.org/protocol/muc#user' })] : []),
      xml('body', {}, 'Waiting for cache reconciliation')))
    expect(connectionStore.getState().updates['room:team@conference.example.com']?.owners).toBe(1)
    publish(true)
    await arrival
    expect(connectionStore.getState().updates['room:team@conference.example.com']?.owners).toBe(0)
  } finally {
    publish(false)
    connectionStore.getState().reset()
  }
})
