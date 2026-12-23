import { xml, type Element } from '@xmpp/client'
import { generateUUID } from '../../utils/uuid'
import { getBareJid, getResource } from '../jid'
import { NS_DATA_FORMS, NS_DISCO_ITEMS, NS_PUBSUB, NS_RSM } from '../namespaces'
import type { ModuleDependencies } from './BaseModule'

async function hash(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

type Claim = { node: string; title: string }

function create(node: string, title?: string) {
  const config = xml('configure', {}, xml('x', { xmlns: NS_DATA_FORMS, type: 'submit' },
    xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_PUBSUB + '#node_config')),
    xml('field', { var: 'pubsub#access_model' }, xml('value', {}, 'whitelist')),
    ...(title ? [xml('field', { var: 'pubsub#title' }, xml('value', {}, title))] : [])))
  return xml('iq', { type: 'set', id: generateUUID() },
    xml('pubsub', { xmlns: NS_PUBSUB }, xml('create', { node }), config))
}

// Only for servers known to list ALL bound resources, including resumable
// streams, alongside private PEP nodes. Ordinary disco does not promise this.
async function discover(deps: ModuleDependencies, jid: string) {
  const bare = getBareJid(jid)
  const reply = await deps.sendIQ(xml('iq', { type: 'get', id: generateUUID(), to: bare },
    xml('query', { xmlns: NS_DISCO_ITEMS })))
  const query = reply.getChild('query', NS_DISCO_ITEMS)
  if (reply.attrs.type !== 'result' || reply.attrs.from !== bare || !query ||
      query.attrs.node || query.getChild('set', NS_RSM)) throw new Error('Incomplete recovery discovery')
  const resources: string[] = []
  const claims = new Map<string, string>()
  for (const { attrs } of query.getChildren('item')) {
    if (attrs.jid === bare && attrs.node) {
      if (claims.has(attrs.node)) throw new Error('Ambiguous recovery discovery')
      claims.set(attrs.node, attrs.name ?? '')
    } else if (!attrs.node && attrs.jid?.startsWith(bare + '/')) {
      resources.push(attrs.jid)
    }
  }
  if (!resources.includes(jid)) throw new Error('Missing local recovery resource')
  return { resources, claims }
}

// Each acquisition has a unique name. A salted resource digest avoids putting
// a full JID, SM token, message ID or body in discoverable PEP metadata.
async function retired(title: string, resources: string[]) {
  const match = /^fluux-1:([a-f0-9-]{36}):([a-f0-9]{64})$/.exec(title)
  if (!match) return false
  const owners = await Promise.all(resources.map(jid => hash(match[1] + jid)))
  return !owners.includes(match[2])
}

/** Exclusive XEP-0060 creates serialize the original claim and each successor. */
export async function withBurstClaim<T>(
  deps: ModuleDependencies,
  anchor: string,
  session: { isCurrent(): boolean },
  recover: (beforeWrite: () => void) => Promise<T>,
  authoritativeResourceDiscovery = false,
): Promise<T> {
  const client = deps.getXmpp()
  const jid = client?.jid?.toString() ?? ''
  const stream = client?.streamManagement?.id
  if (authoritativeResourceDiscovery && (!jid || !getResource(jid) || !stream)) {
    throw new Error('Recovery requires a bound managed stream')
  }
  const current = () => session.isCurrent() && (!authoritativeResourceDiscovery ||
    (client?.jid?.toString() === jid && client?.streamManagement?.id === stream && client.streamManagement.enabled))
  const check = () => {
    if (!current()) throw new DOMException('Recovery stream changed', 'AbortError')
  }
  const send = async (iq: Element) => {
    check()
    const result = await deps.sendIQ(iq)
    if (result.attrs.type !== 'result') throw new Error('Unconfirmed recovery claim')
  }
  const nonce = authoritativeResourceDiscovery ? generateUUID() : undefined
  const title = nonce && 'fluux-1:' + nonce + ':' + await hash(nonce + jid)
  const root = 'urn:fluux:recovery:0:' + await hash(anchor)
  const parents: Claim[] = []
  let node = root
  // Each poll must walk the retired ancestors again. Bound that extra work
  // separately so it doesn't consume the wait budget for a resumable owner.
  let waits = 0
  let ancestorVisits = 0
  for (;;) {
    try {
      await send(create(node, title))
      break
    } catch (error) {
      if ((error as { condition?: string } | null)?.condition !== 'conflict' || waits >= 12) throw error
      if (title) {
        check()
        const { resources, claims } = await discover(deps, jid)
        const owner = claims.get(node)
        if (owner && await retired(owner, resources)) {
          // Never delete to compete. All contenders for this generation must
          // win the same exclusive child first, even if a successor also died.
          if (++ancestorVisits > 12) throw error
          parents.push({ node, title: owner })
          node = 'urn:fluux:recovery:1:' + await hash(node + owner)
          continue
        }
        // A live successor may finish while we wait. Start again at the
        // root so we never retry a previously observed generation blindly.
        parents.length = 0
        node = root
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(50 * 2 ** waits, 500)))
      waits++
    }
  }

  check()
  const snapshot = title ? await discover(deps, jid) : undefined
  if (snapshot && snapshot.claims.get(node) !== title) throw new Error('Unconfirmed recovery owner')
  let release = [node]
  let result: T
  try {
    if (snapshot) {
      for (const parent of parents) {
        if (snapshot.claims.get(parent.node) !== parent.title || !await retired(parent.title, snapshot.resources)) {
          throw new Error('Recovery owner changed')
        }
      }
      release = [...parents.map(parent => parent.node), node]
    }
    check()
    result = await recover(check)
  } finally {
    // Unlock root first, after writes. A delayed contender acquiring an old
    // child will fail the generation check. Never release an unverified parent.
    for (const key of release) {
      if (!current()) break
      await send(xml('iq', { type: 'set', id: generateUUID() },
        xml('pubsub', { xmlns: NS_PUBSUB + '#owner' }, xml('delete', { node: key }))))
    }
  }
  check()
  return result
}
