import { xml } from '@xmpp/client'
import { generateUUID } from '../../utils/uuid'
import { NS_DATA_FORMS, NS_PUBSUB } from '../namespaces'
import type { ModuleDependencies } from './BaseModule'

/**
 * Serialize explicit recovery of one burst across account resources. XEP-0060
 * create must be exclusive (conflict if the node exists). No item is published.
 * Never take over an existing node on timeout: its owner may still be writing.
 */
export async function withBurstClaim<T>(
  deps: ModuleDependencies,
  anchor: string,
  session: { assertCurrent(): void; isCurrent(): boolean },
  recover: () => Promise<T>,
): Promise<T> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(anchor))
  const node = 'urn:fluux:recovery:0:' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  const config = xml('configure', {}, xml('x', { xmlns: NS_DATA_FORMS, type: 'submit' },
    xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS_PUBSUB + '#node_config')),
    xml('field', { var: 'pubsub#access_model' }, xml('value', {}, 'whitelist'))))
  for (let attempt = 0; ; attempt++) {
    session.assertCurrent()
    try {
      const result = await deps.sendIQ(xml('iq', { type: 'set', id: generateUUID() },
        xml('pubsub', { xmlns: NS_PUBSUB }, xml('create', { node }), config)))
      if (result.attrs.type !== 'result') throw new Error('Unconfirmed recovery claim')
      break
    } catch (error) {
      if ((error as { condition?: string } | null)?.condition !== 'conflict' || attempt >= 12) throw error
      await new Promise(resolve => setTimeout(resolve, Math.min(50 * 2 ** attempt, 500)))
    }
  }

  try {
    session.assertCurrent()
    return await recover()
  } finally {
    // Deletion follows the writes on the same stream. A lost session or
    // ambiguous acquisition can strand this batch, but must not unlock another.
    if (session.isCurrent()) {
      await deps.sendIQ(xml('iq', { type: 'set', id: generateUUID() },
        xml('pubsub', { xmlns: NS_PUBSUB + '#owner' }, xml('delete', { node }))))
    }
  }
}
