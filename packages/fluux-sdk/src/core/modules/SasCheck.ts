import type { Element } from '@xmpp/client'
import { NS_SAS_MCA } from '../namespaces'
import { elementToData } from '../e2ee/stanzaAdapter'
import type { StanzaClaim } from '../stanzaRouting'
import { BaseModule } from './BaseModule'

/** Stanza shapes this module may handle. Exported so the routing test checks the real claims. */
export const SAS_CHECK_CLAIMS: readonly StanzaClaim[] = [
  { kind: 'message', child: { name: 'sas-mca', ns: NS_SAS_MCA } },
]

/**
 * Claims the moves of the live short-code check (request, answer, opening, cancel) so they never
 * reach the chat path, and hands them to the E2EE manager that runs the exchange. The moves are
 * headlines; a stanza that carries the element but is not a well-formed move is still consumed.
 *
 * @category Modules
 * @internal
 */
export class SasCheck extends BaseModule {
  readonly claims = SAS_CHECK_CLAIMS

  handle(stanza: Element): boolean {
    if (!stanza.is('message') || !stanza.getChild('sas-mca', NS_SAS_MCA)) return false
    const from = stanza.attrs.from
    // Only a full address can be answered; the server stamps it on stanzas for this account.
    if (typeof from === 'string' && from.includes('/')) {
      this.deps.getE2EEManager?.()?.receiveSasStanza(from, elementToData(stanza))
    }
    return true
  }
}
