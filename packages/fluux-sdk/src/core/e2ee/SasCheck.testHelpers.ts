/**
 * A stand-in OpenPGP plugin for the live key check tests: it lists the keys it was given for each
 * contact and records the trust decisions the app hands it. It encrypts nothing.
 */
import type {
  BareJID,
  ConversationHandle,
  ConversationTarget,
  E2EEPlugin,
  PeerIdentity,
  PluginContext,
  TrustState,
  VerificationFlow,
} from './types'

export const FP_ALICE = 'AAAA1111'.repeat(5)
export const FP_BOB = 'BBBB2222'.repeat(5)

export interface ListedKey {
  id: string
  fingerprint: string
  notUsedReason?: PeerIdentity['notUsedReason']
  problem?: PeerIdentity['problem']
}

export class KeyPlugin implements E2EEPlugin {
  get descriptor() {
    return {
      id: this.protocolId,
      displayName: this.protocolId,
      securityLevel: 30,
      features: { forwardSecrecy: false, postCompromiseSecurity: false, multiDevice: true, groupChat: false, asynchronous: true, deniability: false },
    }
  }
  readonly decisions: Array<[string, string, string]> = []
  constructor(
    private readonly own: string,
    private readonly peers: Record<string, ListedKey>,
    private readonly protocolId = 'openpgp',
  ) {}
  async init(_ctx: PluginContext): Promise<void> {}
  async shutdown(): Promise<void> {}
  async ensureIdentity() { return { fingerprint: this.own } }
  async getOwnFingerprint() { return this.own }
  async probePeer() { return { supported: true, ttl: 60 } }
  async openConversation(target: ConversationTarget): Promise<ConversationHandle> { return { protocolId: this.protocolId, state: { target } } }
  async closeConversation(): Promise<void> {}
  async encrypt(): Promise<never> { throw new Error('unused') }
  async decrypt(): Promise<never> { throw new Error('unused') }
  getVerificationMethods() { return [] }
  async startVerification(): Promise<VerificationFlow> { throw new Error('unused') }
  async getPeerTrust(): Promise<TrustState> { return 'unknown' }
  async getDeviceTrust(): Promise<TrustState> { return 'unknown' }
  tryClaimInbound(): null { return null }
  async listPeerIdentities(peer: BareJID): Promise<PeerIdentity[]> {
    const key = this.peers[peer]
    return key
      ? [{
          id: key.id,
          fingerprint: key.fingerprint,
          trust: 'unknown',
          usedForEncryption: !key.notUsedReason && !key.problem,
          ...(key.notUsedReason && { notUsedReason: key.notUsedReason }),
          ...(key.problem && { problem: key.problem }),
          allowedDecisions: ['verified'],
        }]
      : []
  }
  // Stand-in for the real plugin's confirmed-current read: a key listed as retired, invalid or
  // problematic is not a current announcement. The real plugin's own rule is tested in openpgp-plugin.
  async readCurrentPeerKeys(peer: BareJID): Promise<Array<{ id: string; fingerprint: string }> | null> {
    const key = this.peers[peer]
    return key && !key.notUsedReason && !key.problem ? [{ id: key.id, fingerprint: key.fingerprint }] : []
  }
  async setIdentityTrust(peer: BareJID, id: string, decision: string): Promise<void> { this.decisions.push([peer, id, decision]) }
}

