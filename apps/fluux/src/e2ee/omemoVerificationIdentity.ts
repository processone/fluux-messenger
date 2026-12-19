import type { ConversationEncryptionState } from '@/hooks/useConversationEncryptionState'
import { OMEMO_ID } from './omemoProtocolPreference'

export function omemoVerificationIdentity(state: ConversationEncryptionState) {
  if (state.kind !== 'encrypted' || state.protocolId !== OMEMO_ID || !state.identityId) return undefined
  return state.groups?.find((group) => group.protocolId === OMEMO_ID && group.inUse)
    ?.identities.find((identity) => identity.id === state.identityId)
}
