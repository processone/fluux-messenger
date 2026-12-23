import { parse } from 'ltx'
import type { Element } from '@xmpp/client'
import type { Message } from '../core/types/chat'
import type { MessageSecurityContext } from '../core/types/message-base'
import type { MessageImplState } from '../core/types/message-internal'
import { isEncryptedSource } from './encryptedSource'

const LEGACY_OMEMO_NAMESPACE = 'eu.siacs.conversations.axolotl'

/** What decides whether a reaction or retraction may change a message. */
export interface SignalTarget {
  securityContext?: Pick<MessageSecurityContext, 'cleartextSignalsFrom'>
  encryptedPayload?: string
}

/** Who a reaction or retraction claims to come from. */
export interface SignalActor {
  actorJid: string
  /** Encryption did not prove the author: a server can forge the signal in anyone's name. */
  unauthenticated?: true
}

/** The mark for a signal received with this security context, to spread into the record that carries it. */
export function signalAuthentication(
  context: Pick<MessageSecurityContext, 'trust'> | null | undefined,
): Pick<SignalActor, 'unauthenticated'> {
  return !context || context.trust === 'untrusted' || context.trust === 'rejected' ? { unauthenticated: true } : {}
}

type Content = Pick<Message, 'body' | 'attachment' | 'forwarded' | 'linkPreview' | 'poll' | 'pollClosed'>

/** ltx resolves namespace prefixes through these; the published types omit them. */
type ResolvedElement = Element & { getName(): string; getNS(): string | undefined }

/** Whether legacy OMEMO is the only encryption of a stanza stashed for a later decrypt. */
function holdsOnlyLegacyEnvelopes(payload: string): boolean {
  if (!payload.includes(LEGACY_OMEMO_NAMESPACE)) return false
  try {
    const root = parse(payload) as unknown as ResolvedElement
    const elements = root.getName() === 'message' ? root.children.filter(child => typeof child !== 'string') as ResolvedElement[] : [root]
    const envelopes = elements.filter(element => ['encrypted', 'openpgp'].includes(element.getName()))
    return envelopes.length > 0 && envelopes.every(element => element.getNS() === LEGACY_OMEMO_NAMESPACE)
  } catch {
    return false
  }
}

/** What shows whether a copy of a message accepts signals that nothing authenticates. */
export type SignalRow = Pick<Message, 'securityContext' | 'encryptedPayload' | 'unsupportedEncryption'>
  & Partial<Content> & Pick<MessageImplState, 'retractionUnproven'>

/**
 * The mark for a reaction or retraction by `actorJid` that was accepted on this copy of a message.
 * Ids do not tie an encrypted message to another copy that repeats them, so the signal proves nothing
 * about the encrypted one when this copy would have taken it from anyone. Encryption markers that
 * hold no authenticated content are no proof: a server can add them. An erased row that does not say
 * gets no mark.
 */
export function rowSignalAuthentication(row: SignalRow, actorJid: string): Pick<SignalActor, 'unauthenticated'> {
  if (row.securityContext) {
    return row.securityContext.cleartextSignalsFrom?.includes(actorJid.toLowerCase()) ? { unauthenticated: true } : {}
  }
  if (row.encryptedPayload && !holdsOnlyLegacyEnvelopes(row.encryptedPayload)) return {}
  const readable = row.body || row.attachment || row.forwarded || row.linkPreview || row.poll || row.pollClosed
  return readable || row.encryptedPayload || row.unsupportedEncryption || row.retractionUnproven ? { unauthenticated: true } : {}
}

/**
 * Whether a reaction or retraction must leave an encrypted message alone because
 * nothing proves who sent it.
 *
 * Legacy OMEMO encrypts text only, so its users can only react and retract in
 * cleartext. Refusing those would silently lose them, so an author known to have
 * such a device keeps the weaker guarantee.
 */
export function refusesUnauthenticatedSignal(target: SignalTarget, actor: SignalActor): boolean {
  if (!actor.unauthenticated) return false
  if (target.encryptedPayload && holdsOnlyLegacyEnvelopes(target.encryptedPayload)) return false
  if (target.securityContext) return !target.securityContext.cleartextSignalsFrom?.includes(actor.actorJid.toLowerCase())
  return !!target.encryptedPayload
}

type PreviewTarget = Parameters<typeof isEncryptedSource>[0]

/**
 * Whether a link preview must leave an encrypted message alone because nothing proves who sent it.
 * A server could otherwise put its own link, and an image that can load without a click, under that message.
 *
 * Unlike {@link refusesUnauthenticatedSignal} this makes no exception for legacy OMEMO: a preview
 * describes a link that the encryption keeps secret, so no client has reason to send it in cleartext.
 */
export function refusesUnauthenticatedPreview(target: PreviewTarget, sender: Pick<SignalActor, 'unauthenticated'>): boolean {
  return !!sender.unauthenticated && isEncryptedSource(target)
}

/** Whether a link preview held by one copy of a message proves nothing about `kept`: a cleartext copy takes one from anyone. */
export function refusesPreviewOfCopy(kept: PreviewTarget, copy: PreviewTarget): boolean {
  return isEncryptedSource(kept) && !isEncryptedSource(copy)
}
