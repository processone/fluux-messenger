// Intent: approved OMEMO wiring, part 5. Use both pinned reference backends and the plugin's actual wire XML.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { xml } from '@xmpp/client'
import { parsePayloadEnvelope, serializePayloadEnvelope } from '@fluux/sdk'
import { OmemoPlugin } from '../OmemoPlugin'
import { NS_LEGACY_DEVICELIST, NS_LEGACY_OMEMO, NS_OMEMO, bundlesNode, devicesNode } from '../namespaces'
import { legacyBundleNode } from '../pep'
import { dataToElement, elementToData, parseXml } from '../stanzaData'
import { createMockPluginContext, seedPeer } from '../testing/MockPluginContext'

const script = fileURLToPath(new URL('../../../omemo/src/interop/venv/interop_dual_plugin.py', import.meta.url))
const aliceJid = 'alice@localhost'
const bobJid = 'bob@localhost'

it('exchanges full wire messages with Python OMEMO in dual-backend and legacy-only configurations', async () => {
  const python = process.env.OMEMO_INTEROP_PYTHON
  if (!python) throw new Error('Set OMEMO_INTEROP_PYTHON to the pinned reference environment')
  const folder = mkdtempSync(join(process.env.OMEMO_INTEROP_TMP ?? tmpdir(), 'omemo-dual-'))
  try {
    execFileSync(python, ['-B', script, 'generate', folder])
    for (const [profile, expectedNamespace] of [['dual', NS_OMEMO], ['legacy', NS_LEGACY_OMEMO]] as const) {
      const bob = JSON.parse(readFileSync(join(folder, `${profile}.json`), 'utf8')) as {
        id: number; bundles: Record<string, string>
      }
      const { ctx, net } = createMockPluginContext(aliceJid)
      const query = ctx.xmpp.queryPEP
      ctx.xmpp.queryPEP = (jid, node, ...options) => profile === 'legacy' && jid === bobJid && node === devicesNode()
        ? Promise.reject(Object.assign(new Error('No device list'), { condition: 'item-not-found' }))
        : query(jid, node, ...options)
      for (const [ns, bundle] of Object.entries(bob.bundles)) {
        const modern = ns === NS_OMEMO
        seedPeer(net, bobJid, modern ? devicesNode() : NS_LEGACY_DEVICELIST, elementToData(
          xml(modern ? 'devices' : 'list', { xmlns: ns }, xml('device', { id: String(bob.id) })),
        ))
        seedPeer(net, bobJid, modern ? bundlesNode() : legacyBundleNode(bob.id), elementToData(parseXml(bundle)),
          modern ? String(bob.id) : 'current')
      }
      const plugin = new OmemoPlugin()
      await plugin.init(ctx)
      const identity = await plugin.ensureIdentity()
      const id = Number(identity.devices?.[0]?.deviceId)
      const modern = (await ctx.xmpp.queryPEP(aliceJid, bundlesNode())).find((item) => item.id === String(id))!
      const [legacy] = await ctx.xmpp.queryPEP(aliceJid, legacyBundleNode(id))
      const handle = await plugin.openConversation({ kind: 'direct', peer: bobJid })
      const sent = 'The train is on platform four.'
      const reply = 'Thanks, I saved you a seat.'
      const outbound = await plugin.encrypt(handle, new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, sent)])))
      expect(outbound.stanzaElement.attrs.xmlns).toBe(expectedNamespace)
      expect(outbound.additionalStanzaElements).toBeUndefined()
      const roundTrip = JSON.parse(execFileSync(python, ['-B', script, 'exchange', folder], { encoding: 'utf8', input: JSON.stringify({
        profile, reply, received: dataToElement(outbound.stanzaElement).toString(),
        alice: { id, bundles: {
          ...(profile === 'dual' && { [NS_OMEMO]: dataToElement(modern.payload).toString() }),
          [NS_LEGACY_OMEMO]: dataToElement(legacy.payload).toString(),
        } },
      }) })) as { namespace: string; received: string; reply: string }
      expect(roundTrip).toMatchObject({ namespace: expectedNamespace, received: sent })
      const response = plugin.tryClaimInbound(elementToData(parseXml(roundTrip.reply)))
      if (!response) throw new Error('The plugin did not claim the reference reply')
      const decrypted = await plugin.decrypt(handle, response)
      expect(parsePayloadEnvelope(new TextDecoder().decode(decrypted.plaintext))?.[0]?.text()).toBe(reply)
      await plugin.shutdown()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}, 30_000)
