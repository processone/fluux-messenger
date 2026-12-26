/**
 * E2EE plugin architecture — public SDK surface.
 *
 * Consumers register {@link E2EEPlugin} implementations with an
 * {@link E2EEManager}; the manager handles strategy selection and dispatch.
 * See `private/E2EE_PLUGIN_ARCHITECTURE.md` (internal) for the full design.
 */

export type {
  AccountInfo,
  ArchiveDecryptItem,
  AttachmentEligibility,
  AttachmentPeerProbe,
  BareJID,
  ConversationHandle,
  ConversationTarget,
  DecryptFailureReason,
  DecryptResult,
  DecryptStatus,
  DeviceIdentifier,
  DiscoFeature,
  DiscoResult,
  E2EEPlugin,
  E2EEProtocolDescriptor,
  E2EEReconnectInfo,
  EncryptedAttachmentEligibility,
  EncryptedPayload,
  OutboundEncryptionOptions,
  IdentityInfo,
  InboundDecryptContext,
  InboundSource,
  Logger,
  PEPItem,
  PEPPublishOptions,
  PeerIdentity,
  PeerIdentityGroup,
  PeerIdentityListing,
  IdentityTrustDecision,
  IdentityNotUsedReason,
  ConversationSecurity,
  PeerSupport,
  PluginConfiguration,
  PluginContext,
  PluginStorage,
  ProtocolFeatures,
  SecurityContext,
  SecurityContextUpdate,
  Subscription,
  TrustState,
  VerificationFlow,
  VerificationMethod,
  XMLElementData,
  XMPPPrimitives,
} from './types'

export { E2EEPluginError, isE2EEPluginError, type E2EEErrorKind } from './errors'

export { CapabilityCache, type CapabilityCacheOptions } from './CapabilityCache'
export {
  InMemoryStorageBackend,
  createPluginStorage,
  type StorageBackend,
} from './PluginStorage'
export {
  E2EEManager,
  E2EEEncryptionRequiredError,
  type E2EEManagerOptions,
  type E2EESendPolicy,
  type PinnedStrategy,
  type SecurityContextUpdateListener,
} from './E2EEManager'
// Payload envelope helpers are part of the plugin-authoring surface: the
// SDK wraps outgoing children in a `<payload/>` and XEP-0373-capable
// plugins wrap that again in a `<signcrypt/>` with `<to>`/`<time>`/`<rpad>`
// affixes for reflection + replay + length-hiding defence.
export {
  serialize as serializePayloadEnvelope,
  parse as parsePayloadEnvelope,
  isPayloadEnvelope,
  wrapForSigncrypt,
  unwrapSigncrypt,
  SigncryptEnvelopeError,
  type SigncryptEnvelope,
} from './payloadEnvelope'
export { deriveSas, splitSas } from './sas'
export {
  SasExchangeError,
  SAS_REQUEST_TTL_MS,
  SAS_OPENING_TTL_MS,
  type SasSession,
  type SasSessionState,
  type SasEndReason,
} from './SasExchange'
// DummyPlaintextPlugin is intentionally not re-exported here — see its file
// for the rationale. Tests import it via relative path.
