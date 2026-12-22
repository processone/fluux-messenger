// In-memory `PluginContext` test host for `@fluux/omemo-plugin`.
//
// `createMockPluginContext` wires a plugin against a shared `MockNetwork`
// so two contexts (e.g. Alice + Bob) can exchange PEP publications the way
// they would over a real server's pubsub service. This is a test utility
// only — it is never shipped as part of the plugin's runtime surface.
import type {
  PluginContext,
  PEPItem,
  PluginStorage,
  E2EESubscription as Subscription,
  SecurityContextUpdate,
  XMLElementData,
} from '@fluux/sdk'
import { bundlesNode, devicesNode } from '../namespaces'

/** The `PEPPublishOptions` shape, derived from the host primitive (not re-exported by the SDK). */
type PublishOptions = Parameters<PluginContext['xmpp']['publishPEP']>[2]

/** A single captured `publishPEP` call, so tests can assert node/itemId/options. */
export interface CapturedPublish {
  node: string
  itemId: string | undefined
  options: PublishOptions
}

/**
 * Shared in-memory PEP network. Nodes and subscriptions are keyed by
 * `"${jid} ${node}"` so a subscription registered for a peer's node fires
 * when that peer (and only that peer) publishes to it.
 */
export interface MockNetwork {
  nodes: Map<string, PEPItem[]>
  subs: Map<string, Array<(item: PEPItem) => void>>
}

export function newMockNetwork(): MockNetwork {
  return { nodes: new Map(), subs: new Map() }
}

function pepKey(jid: string, node: string): string {
  return `${jid} ${node}`
}

function memPluginStorage(): PluginStorage {
  const store = new Map<string, Uint8Array>()
  return {
    async get(key) {
      return store.get(key) ?? null
    },
    async put(key, value) {
      store.set(key, value)
    },
    async delete(key) {
      store.delete(key)
    },
    async list(prefix) {
      return [...store.keys()].filter((key) => key.startsWith(prefix))
    },
  }
}

/**
 * Creates an in-memory `PluginContext` for `jid`. Pass another context's
 * `net` as `shared` so both contexts publish/query/subscribe against the
 * same PEP network — the shape a real deployment would see over the wire.
 */
export function createMockPluginContext(
  jid: string,
  shared?: MockNetwork,
): {
  ctx: PluginContext
  net: MockNetwork
  updates: SecurityContextUpdate[]
  publishes: CapturedPublish[]
} {
  const net = shared ?? newMockNetwork()
  const updates: SecurityContextUpdate[] = []
  const publishes: CapturedPublish[] = []

  const ctx: PluginContext = {
    storage: memPluginStorage(),
    account: { jid },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    reportSecurityContextUpdate(update) {
      updates.push(update)
    },
    notifyKeyUnlocked() {},
    xmpp: {
      async sendStanza() {},
      async queryDisco() {
        return { features: [], identities: [] }
      },
      async publishPEP(node, item, options) {
        // Capture the publish so tests can assert the interop-critical options
        // (accessModel:'open', maxItems:1) and item id ('current') that let peers
        // READ our device-list/bundle nodes.
        publishes.push({ node, itemId: item.id, options })
        const key = pepKey(jid, node)
        // maxItems 1 (or unset) keeps a single current item; otherwise items are
        // kept per id, as on a multi-item node (e.g. one bundle per device id).
        const kept = options?.maxItems === 1 || options?.maxItems === undefined ? [] : (net.nodes.get(key) ?? [])
        net.nodes.set(key, [...kept.filter((i) => i.id !== item.id), item])
        for (const cb of net.subs.get(key) ?? []) cb(item)
      },
      async retractPEP(node, itemId) {
        const key = pepKey(jid, node)
        net.nodes.set(key, (net.nodes.get(key) ?? []).filter((item) => item.id !== itemId))
      },
      async deletePEP(node) {
        net.nodes.delete(pepKey(jid, node))
      },
      async queryPEP(peer, node) {
        return net.nodes.get(pepKey(peer, node)) ?? []
      },
      subscribePEP(peer, node, cb): Subscription {
        const key = pepKey(peer, node)
        const listeners = net.subs.get(key) ?? []
        listeners.push(cb)
        net.subs.set(key, listeners)
        return {
          unsubscribe() {
            const current = net.subs.get(key)
            if (!current) return
            const idx = current.indexOf(cb)
            if (idx >= 0) current.splice(idx, 1)
          },
        }
      },
    },
  }

  return { ctx, net, updates, publishes }
}

/** Make this device behave like an app without OMEMO 2: it neither publishes nor reads that version's nodes. */
export function withoutOmemo2(ctx: PluginContext): PluginContext {
  const { publishPEP, queryPEP } = ctx.xmpp
  const unsupported = (node: string) => node === devicesNode() || node === bundlesNode()
  ctx.xmpp.publishPEP = async (node, ...rest) => { if (!unsupported(node)) await publishPEP(node, ...rest) }
  ctx.xmpp.queryPEP = async (peer, node, ...rest) => unsupported(node) ? [] : queryPEP(peer, node, ...rest)
  return ctx
}

/**
 * Injects a foreign jid's PEP item directly into `net`, bypassing
 * `publishPEP`. Used by interop tests that need to seed a peer's bundle or
 * device list without standing up a full `createMockPluginContext` for
 * them (e.g. fixture data captured from a reference implementation).
 */
export function seedPeer(
  net: MockNetwork,
  jid: string,
  node: string,
  payload: XMLElementData,
  itemId = 'current',
): void {
  const key = pepKey(jid, node)
  net.nodes.set(key, [...(net.nodes.get(key) ?? []).filter((i) => i.id !== itemId), { id: itemId, payload }])
}
