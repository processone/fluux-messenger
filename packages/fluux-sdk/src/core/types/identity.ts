/** Why a device key needs review in a chat or a room. This never grants permission to send. */
export type IdentityDecisionReason = 'new-key' | 'changed-key' | 'returning-device'
