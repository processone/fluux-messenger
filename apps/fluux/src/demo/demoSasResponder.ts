import { E2EEManager, InMemoryStorageBackend } from '@fluux/sdk'
import { DemoOpenPGPPlugin, DEMO_AVA_FINGERPRINT, DEMO_FINGERPRINT } from './DemoOpenPGPPlugin'

class ResponderPlugin extends DemoOpenPGPPlugin {
  override getOwnFingerprint(): string { return DEMO_AVA_FINGERPRINT }

  override async readCurrentPeerKeys(peer: string): Promise<Array<{ id: string; fingerprint: string }>> {
    return peer === 'you@fluux.chat' ? [{ id: DEMO_FINGERPRINT, fingerprint: DEMO_FINGERPRINT }] : []
  }
}

/** Two in-memory managers exchange the actual SDK messages without leaving demo mode. */
export function createDemoSasResponder(plugin: DemoOpenPGPPlugin) {
  const base = {
    queryDisco: async () => ({ features: [], identities: [] }),
    publishPEP: async () => {}, retractPEP: async () => {}, deletePEP: async () => {},
    queryPEP: async () => [], subscribePEP: () => ({ unsubscribe: () => {} }),
  }
  let local: E2EEManager
  let remote: E2EEManager
  let ready: Promise<void>
  local = new E2EEManager({
    storage: new InMemoryStorageBackend(), account: { jid: 'you@fluux.chat' },
    getFullJid: () => 'you@fluux.chat/demo', isContact: (peer) => peer === 'ava@fluux.chat',
    xmpp: { ...base, sendStanza: async (stanza) => { await ready; remote.receiveSasStanza('you@fluux.chat/demo', stanza) } },
  })
  remote = new E2EEManager({
    storage: new InMemoryStorageBackend(), account: { jid: 'ava@fluux.chat' },
    getFullJid: () => 'ava@fluux.chat/demo', isContact: (peer) => peer === 'you@fluux.chat',
    xmpp: { ...base, sendStanza: async (stanza) => { await ready; local.receiveSasStanza('ava@fluux.chat/demo', stanza) } },
  })
  remote.onSasRequest((session) => {
    void remote.acceptSasCheck(session.peer, session.id).catch((error: unknown) => console.warn('Demo key check failed', error))
  })
  ready = Promise.all([local.register(plugin), remote.register(new ResponderPlugin())]).then(() => {})
  return { local, remote, ready, close: async () => { await Promise.all([local.shutdown(), remote.shutdown()]) } }
}
