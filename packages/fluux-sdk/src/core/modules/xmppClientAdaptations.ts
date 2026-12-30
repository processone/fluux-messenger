/** Install the xmpp.js compatibility and server-proof checks before the client starts. */
import type { Client, Element, FastModule } from '@xmpp/client'
import { installOrderTolerantErrors } from '../../utils/xmppError'
import { installUtf8SaslPlain } from '../saslPlainUtf8'
import { installScramServerCheck, type ScramServerCheck } from '../scramServerSignature'
import { requireFastServerProof } from '../fastServerProof'
import type { AuthenticationTracker } from './authentication'
import {
  type SmPatchState,
  patchSmAckDebounce,
  patchSmAckQueue,
  patchSmEnabledBoundary,
  patchSmInboundCount,
  patchSmOutboundCount,
  patchSmResumeQueue,
  patchIncomingUnparsableAddress,
} from './smPatches'

interface XmppClientAdaptationOptions {
  authentication: Pick<AuthenticationTracker, 'sent' | 'received'>
  fastTokenHooks: Pick<FastModule, 'fetchToken' | 'saveToken' | 'deleteToken'>
  streamManagement: {
    state: SmPatchState
    requestSeconds: number
    disableKeepalive?: boolean
    recoverableInbound(): number
    checkpointInboundAck(session: string, h: number): void
    onRoomRetry?(roomJid: string, id: string): void
    onResumedQueue(session: string, h: number): void
    onFeatures(element: Element): void
    onInlineResumption(): void
  }
}

/**
 * Entry-point wrappers run in reverse installation order: FAST guards SCRAM,
 * which guards address repair and the Stream Management listeners.
 */
export function installXmppClientAdaptations(
  xmppClient: Client,
  options: XmppClientAdaptationOptions,
): ScramServerCheck {
  // xmpp.js reads an error's condition by child position; see the helper.
  installOrderTolerantErrors(xmppClient)
  xmppClient.on('send', element => options.authentication.sent(element))
  xmppClient.on('element', element => options.authentication.received(element))

  installUtf8SaslPlain(xmppClient.saslFactory)
  const fastModule = xmppClient.fast
  if (fastModule) {
    fastModule.fetchToken = options.fastTokenHooks.fetchToken
    fastModule.saveToken = options.fastTokenHooks.saveToken
    fastModule.deleteToken = options.fastTokenHooks.deleteToken
  }

  // The SDK owns reconnect scheduling and the timing of SM state hydration.
  const reconnect = xmppClient.reconnect
  if (reconnect?.stop) reconnect.stop()

  // Request the configured SM resumption timeout (XEP-0198).
  // The server may grant less, but this allows longer session survival
  // during brief disconnections (e.g., network switches, laptop sleep)
  const sm = xmppClient.streamManagement
  if (sm) {
    sm.preferredMaximum = options.streamManagement.requestSeconds

    // Optionally disable xmpp.js's built-in SM keepalive interval
    // when the app implements its own keepalive (e.g., native timer)
    if (options.streamManagement.disableKeepalive) {
      // Set to very high value to effectively disable (24 hours)
      sm.requestAckInterval = 24 * 60 * 60 * 1000
    }

    const { state, recoverableInbound, checkpointInboundAck } = options.streamManagement
    patchSmAckDebounce(state, xmppClient, recoverableInbound, checkpointInboundAck)
    patchSmAckQueue(sm)
    patchSmInboundCount(xmppClient)
    patchSmOutboundCount(xmppClient)
    patchSmResumeQueue(xmppClient, options.streamManagement.onResumedQueue, options.streamManagement.onRoomRetry)
  }
  patchIncomingUnparsableAddress(xmppClient)
  patchSmEnabledBoundary(xmppClient)
  // Outside the SM and address patches: neither may see a stanza held for server proof.
  const scramCheck = installScramServerCheck(xmppClient)
  // Last of the wrappers around xmpp.js's element entry point, so none of the
  // others reads what a FAST exchange holds back.
  if (fastModule) requireFastServerProof(xmppClient, fastModule)

  observeInlineStreamManagement(
    xmppClient,
    options.streamManagement.onFeatures,
    options.streamManagement.onInlineResumption,
  )
  return scramCheck
}

function observeInlineStreamManagement(
  xmppClient: Client,
  onFeatures: (features: Element) => void,
  onInlineResumption: () => void,
): void {
  // Intercept <stream:features> before middleware to strip <sm> when SM was
  // negotiated INLINE via SASL2 (bind2 <enabled> or inline <resumed> inside
  // <success>). ejabberd's post-auth <stream:features> still contains <sm>,
  // and xmpp.js's setupStreamFeature has no sm.enabled guard: left in place,
  // it negotiates again, the server rejects the duplicate, and the catch
  // clears sm.enabled.
  //
  // The decision must be made from what was ACTUALLY negotiated, not pre-armed
  // when SASL2 is detected: servers that advertise SASL2 without inline SM
  // negotiation (e.g. Openfire — SASL2 but no bind2 SM) rely on this features
  // element for their ONLY chance to enable SM. Pre-arming stripped it,
  // silently disabling SM and breaking the keepalive (#515).
  //
  // Detection is two-fold, both checked at features-arrival time:
  // - sm.enabled — set by xmpp.js's inline enabled()/resumed() handlers;
  // - a synchronous peek at the SASL2 <success> element for an inline SM
  //   child (directly or inside bind2 <bound>). This closes a race: the
  //   inline handlers run after `await mech.final()` (FAST's own check of
  //   the server's additional data), so sm.enabled may not be set yet if
  //   <features> is processed right behind <success>. Element events fire
  //   in stanza order, so the peek is always ahead of the features element.
  const NS_JABBER_STREAM = 'http://etherx.jabber.org/streams'
  const NS_SM = 'urn:xmpp:sm:3'
  const NS_SASL2 = 'urn:xmpp:sasl:2'
  const NS_BIND2 = 'urn:xmpp:bind:0'
  let inlineSmNegotiated = false
  if (typeof xmppClient.prependListener === 'function') {
    xmppClient.prependListener('element', (element: Element) => {
      if (element.is('success', NS_SASL2)) {
        const bound = element.getChild('bound', NS_BIND2)
        const resumed = element.getChild('resumed', NS_SM) || bound?.getChild('resumed', NS_SM)
        inlineSmNegotiated = !!(
          element.getChild('enabled', NS_SM) ||
          resumed ||
          bound?.getChild('enabled', NS_SM)
        )
        // The server resends its queue right behind this <success>, but xmpp.js
        // confirms the resumption only after checking the server's final SASL
        // data (a FAST token's signature) and resending its own queue. Hold those
        // stanzas, in receipt order, until the resumed session opens its replay
        // window: nothing from a resumption that is never confirmed reaches the stores.
        if (resumed) onInlineResumption()
        return
      }
      if (!element.is('features', NS_JABBER_STREAM)) return
      onFeatures(element)
      const sm = xmppClient.streamManagement
      const smNegotiated = inlineSmNegotiated || !!sm?.enabled
      inlineSmNegotiated = false // one-shot: consumed by the first features element
      if (!smNegotiated) return
      const smFeature = element.getChild('sm', NS_SM)
      if (smFeature) {
        element.children = element.children.filter((c: unknown) => c !== smFeature)
      }
    })
  }
}
