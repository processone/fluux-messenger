// @vitest-environment node
/**
 * Live check of the short-code key verification exchange against a real XMPP server (FLM-2145, GitHub #611).
 *
 * Alice runs the real SDK client (stanza routing, SasCheck module, E2EEManager). Bob runs two plain
 * xmpp.js devices, each behind its own E2EEManager and SasCheck module, so the request to Bob's bare
 * address is seen by both. A stand-in plugin lists each side's announced key; no real OpenPGP key is used.
 *
 * It answers what the plan left open: does the server deliver the headline to every device of the
 * contact, and does it archive it or keep it for an offline contact? A chat message sent beside it
 * is the control that shows the archive and the offline store work.
 *
 * Skipped unless FLUUX_LIVE_ACCOUNTS names a JSON file:
 *   { "ws": "ws://127.0.0.1:5280/ws",
 *     "alice": { "jid": "...", "password": "..." },
 *     "bob": { "jid": "...", "password": "..." } }
 * for a server with WebSocket, MAM (archive on), offline storage, carbons and PEP, where the two
 * throwaway accounts are on each other's roster. FLUUX_LIVE_TRANSCRIPT=path writes what happened as JSON.
 *
 *   FLUUX_LIVE_ACCOUNTS=/path/accounts.json npx vitest run src/core/sasCheck.live.test.ts
 */
import 'fake-indexeddb/auto'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import type { Element } from '@xmpp/client'
import { E2EEManager } from './e2ee/E2EEManager'
import { InMemoryStorageBackend } from './e2ee/PluginStorage'
import { dataToElement } from './e2ee/stanzaAdapter'
import { FP_ALICE, FP_BOB, KeyPlugin } from './e2ee/SasCheck.testHelpers'
import type { SasSession } from './e2ee/SasExchange'
import { SasCheck } from './modules/SasCheck'
import type { ModuleDependencies } from './modules/BaseModule'

const accountsPath = process.env.FLUUX_LIVE_ACCOUNTS
const NS_SAS = 'urn:xmpp:fluux:sas-mca:0'

interface Account { jid: string; password: string }
interface Accounts { ws: string; alice: Account; bob: Account }

describe.skipIf(!accountsPath)('live key check against a live server', () => {
  it('delivers the request to every device of the contact, the opening only to the answering one, and leaves no move in the archive or the offline store', async () => {
    const accounts = JSON.parse(readFileSync(accountsPath!, 'utf8')) as Accounts
    const t0 = Date.now()
    const timeline: Array<Record<string, unknown>> = []
    const note = (event: string, detail: Record<string, unknown> = {}) => timeline.push({ ms: Date.now() - t0, event, ...detail })
    const waitFor = async (predicate: () => boolean, timeoutMs: number, label: string) => {
      const until = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() > until) throw new Error(`Timed out waiting for ${label}`)
        await new Promise((r) => setTimeout(r, 20))
      }
    }

    if (!globalThis.localStorage) {
      const data = new Map<string, string>()
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
          getItem: (k: string) => data.get(k) ?? null,
          setItem: (k: string, v: string) => { data.set(k, String(v)) },
          removeItem: (k: string) => { data.delete(k) },
          clear: () => data.clear(),
          key: (i: number) => [...data.keys()][i] ?? null,
          get length() { return data.size },
        },
      })
    }

    const { client: xmppClient, xml } = await import('@xmpp/client')
    const [bobLocal, bobDomain] = accounts.bob.jid.split('@')
    // Every connection is registered here the moment it exists, so the final cleanup stops all of them.
    const opened: Array<{ stop: () => Promise<unknown> }> = []
    const plain = (local: string, domain: string, password: string, resource: string) => {
      const c = xmppClient({ service: accounts.ws, username: local, domain, password, resource })
      c.on('error', () => {})
      opened.push(c)
      return c
    }
    // Ordinary chat sent straight on an authenticated stream of Alice's account, so the control
    // proves archive and offline storage work without going through the stand-in encryption plugin.
    const [aliceLocal, aliceDomain] = accounts.alice.jid.split('@')
    let aliceControl: ReturnType<typeof plain> | undefined
    const sendControl = async (text: string) => {
      if (!aliceControl) {
        aliceControl = plain(aliceLocal, aliceDomain, accounts.alice.password, 'control')
        await aliceControl.start()
      }
      await aliceControl.send(xml('message', { type: 'chat', to: accounts.bob.jid, id: `control-${Date.now()}` }, xml('body', {}, text)))
    }

    // One Bob device: a plain client behind a manager and the SasCheck module, like the SDK client.
    const seenOnWire: Array<{ device: string; stanza: string }> = []
    async function bobDevice(resource: string) {
      const c = plain(bobLocal, bobDomain, accounts.bob.password, resource)
      const plugin = new KeyPlugin(FP_BOB, { [accounts.alice.jid]: { id: 'alice-key', fingerprint: FP_ALICE } })
      const manager = new E2EEManager({
        storage: new InMemoryStorageBackend(),
        xmpp: {
          sendStanza: async (data) => { await c.send(dataToElement(data) as Element) },
          queryDisco: async () => ({ features: [], identities: [] }),
          publishPEP: async () => {},
          retractPEP: async () => {},
          deletePEP: async () => {},
          queryPEP: async () => [],
          subscribePEP: () => ({ unsubscribe: () => {} }),
        },
        account: { jid: accounts.bob.jid },
        getFullJid: () => c.jid?.toString() ?? null,
        isContact: () => true,
      })
      await manager.register(plugin)
      const module = new SasCheck({ getE2EEManager: () => manager } as unknown as ModuleDependencies)
      const requests: SasSession[] = []
      const sessions: SasSession[] = []
      manager.onSasRequest((s) => requests.push(s))
      manager.onSasSession((s) => sessions.push(s))
      c.on('stanza', (stanza: Element) => {
        if (stanza.is('message')) {
          seenOnWire.push({ device: resource, stanza: stanza.toString() })
          module.handle(stanza)
        }
      })
      await c.start()
      await c.send(xml('presence', {}))
      return { c, manager, plugin, requests, sessions }
    }

    // A probe: asks the account's archive for everything and returns what the server stored.
    async function archiveOf(account: Account): Promise<string[]> {
      const [local, domain] = account.jid.split('@')
      const probe = plain(local, domain, account.password, 'probe')
      const collected: string[] = []
      probe.on('stanza', (s: Element) => { if (s.is('message') && s.getChild('result', 'urn:xmpp:mam:2')) collected.push(s.toString()) })
      await probe.start()
      await probe.iqCaller.request(xml('iq', { type: 'set' }, xml('query', { xmlns: 'urn:xmpp:mam:2' })), 20_000)
      await probe.stop().catch(() => {})
      return collected
    }

    const sdkClients: Array<{ disconnect: () => Promise<unknown> }> = []
    try {
    const laptop = await bobDevice('laptop')
    const tablet = await bobDevice('tablet')

    const { XMPPClient } = await import('./XMPPClient')
    const { connectionStore } = await import('../stores/connectionStore')
    const { rosterStore } = await import('../stores/rosterStore')
    const alice = new XMPPClient({ debug: false })
    sdkClients.push(alice)
    alice.subscribe('e2ee:manager-ready', () => {
      const manager = alice.e2ee
      if (manager && !manager.getPlugin('openpgp')) {
        void manager.register(new KeyPlugin(FP_ALICE, { [accounts.bob.jid]: { id: 'bob-key', fingerprint: FP_BOB } }))
      }
    })

      await alice.connect({ jid: accounts.alice.jid, password: accounts.alice.password, server: accounts.ws, resource: 'live-check' })
      await waitFor(() => connectionStore.getState().status === 'online', 20_000, 'Alice online')
      await waitFor(() => rosterStore.getState().hasContact(accounts.bob.jid), 20_000, 'Bob on Alice\'s roster')
      await waitFor(() => !!alice.e2ee?.getPlugin('openpgp'), 10_000, 'Alice plugin registered')
      const aliceSessions: SasSession[] = []
      alice.e2ee!.onSasSession((s) => aliceSessions.push(s))

      // 1. The request goes to Bob's bare address and reaches both of his devices.
      const started = await alice.e2ee!.startSasCheck('openpgp', accounts.bob.jid)
      note('started', { id: started.id })
      await waitFor(() => laptop.requests.length === 1 && tablet.requests.length === 1, 10_000, 'the request on both Bob devices')
      note('both-devices-got-request')
      expect(laptop.requests[0]).toMatchObject({ id: started.id, peerIdentityId: 'alice-key', state: 'incoming' })

      // 2. One device answers; both people get the same code.
      await laptop.manager.acceptSasCheck(accounts.alice.jid, started.id)
      await waitFor(() => aliceSessions.at(-1)?.state === 'code' && laptop.sessions.at(-1)?.state === 'code', 15_000, 'the code on both sides')
      const a = aliceSessions.at(-1)!
      const b = laptop.sessions.at(-1)!
      note('codes', { aliceMine: a.code!.mine, aliceTheirs: a.code!.theirs, bobMine: b.code!.mine, bobTheirs: b.code!.theirs })
      expect(a.code!.mine).toBe(b.code!.theirs)
      expect(a.code!.theirs).toBe(b.code!.mine)
      expect(tablet.sessions.at(-1)?.state).toBe('incoming')
      // Delivery fence: the stream that sent the opening then sends a marker to each device's full
      // address. Stanzas on one stream arrive in order, so once both markers are in, an opening for
      // the tablet would already be there.
      for (const device of ['laptop', 'tablet']) {
        await alice.sendRawXml(`<message type="chat" to="${accounts.bob.jid}/${device}" id="fence-${device}"><body>fence ${device} ${t0}</body></message>`)
      }
      await waitFor(() => ['laptop', 'tablet'].every((d) => seenOnWire.some((m) => m.device === d && m.stanza.includes(`fence ${d} ${t0}`))), 10_000, 'the fence on both devices')
      const movesAt = (device: string) => seenOnWire
        .filter((m) => m.device === device && m.stanza.includes(NS_SAS) && m.stanza.includes(`sid="${started.id}"`))
        .map((m) => /<sas-mca[^>]*\stype="(\w+)"/.exec(m.stanza)?.[1])
      note('moves-seen', { laptop: movesAt('laptop'), tablet: movesAt('tablet') })
      expect(movesAt('laptop')).toEqual(['request', 'open'])
      expect(movesAt('tablet')).toEqual(['request'])

      // 3. Nothing was recorded by the exchange.
      expect(laptop.plugin.decisions).toEqual([])
      alice.e2ee!.releaseSasCheck(accounts.bob.jid, started.id)
      laptop.manager.releaseSasCheck(accounts.alice.jid, started.id)
      await tablet.manager.cancelSasCheck(accounts.alice.jid, started.id)

      // 4. Control: a chat message from Alice to Bob is archived, so a missing headline means something.
      const controlText = `control ${t0}`
      await sendControl(controlText)
      await new Promise((r) => setTimeout(r, 1_500))

      // 5. Bob goes offline; Alice asks again and sends another control message.
      await laptop.c.stop()
      await tablet.c.stop()
      await new Promise((r) => setTimeout(r, 500))
      const offlineStart = await alice.e2ee!.startSasCheck('openpgp', accounts.bob.jid)
      note('started-offline', { id: offlineStart.id })
      const offlineControl = `offline control ${t0}`
      await sendControl(offlineControl)
      await new Promise((r) => setTimeout(r, 1_500))
      await alice.e2ee!.cancelSasCheck(accounts.bob.jid, offlineStart.id)

      // 6. Bob comes back: his offline queue holds the chat message but not the check.
      seenOnWire.length = 0
      const returning = await bobDevice('laptop-again')
      await waitFor(() => seenOnWire.some((m) => m.stanza.includes(offlineControl)), 15_000, 'the offline control message')
      await new Promise((r) => setTimeout(r, 1_500))
      note('offline-queue', {
        stanzas: seenOnWire.length,
        controlSeen: seenOnWire.some((m) => m.stanza.includes(offlineControl)),
        sasMoves: seenOnWire.filter((m) => m.stanza.includes(NS_SAS)).length,
      })
      expect(seenOnWire.filter((m) => m.stanza.includes(NS_SAS))).toEqual([])
      expect(returning.requests).toEqual([])

      // 7. Neither account's archive holds any move of the check, and both hold the control.
      const aliceArchive = await archiveOf(accounts.alice)
      const bobArchive = await archiveOf(accounts.bob)
      note('archives', {
        alice: { messages: aliceArchive.length, controlFound: aliceArchive.some((s) => s.includes(controlText)), sasMoves: aliceArchive.filter((s) => s.includes(NS_SAS)).length },
        bob: { messages: bobArchive.length, controlFound: bobArchive.some((s) => s.includes(controlText)), sasMoves: bobArchive.filter((s) => s.includes(NS_SAS)).length },
      })
      expect(aliceArchive.some((s) => s.includes(controlText))).toBe(true)
      expect(bobArchive.some((s) => s.includes(controlText))).toBe(true)
      expect(aliceArchive.filter((s) => s.includes(NS_SAS))).toEqual([])
      expect(bobArchive.filter((s) => s.includes(NS_SAS))).toEqual([])
    } finally {
      for (const c of sdkClients) await c.disconnect().catch(() => {})
      for (const c of opened) await c.stop().catch(() => {})
      if (process.env.FLUUX_LIVE_TRANSCRIPT) writeFileSync(process.env.FLUUX_LIVE_TRANSCRIPT, JSON.stringify(timeline, null, 2))
    }
  }, 120_000)
})
