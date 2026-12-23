import type { Message } from '../core/types/chat'
import type { MessageSecurityContext } from '../core/types/message-base'
import type { MessageImplState } from '../core/types/message-internal'
import { refusesUnauthenticatedPreview, refusesUnauthenticatedSignal, signalAuthentication, type SignalActor } from './signalAuthentication'

export type ArchiveAction = 'reaction' | 'correction' | 'retraction' | 'link-preview'

/** Archive metadata, kept outside the readable message timeline. Only a trusted `securityContext` proves its author. */
export interface ArchiveSignal {
  conversationId: string
  archiveId: string
  from: string
  id: string
  stanza: string
  timestamp: number
  authoredAt?: number
  securityContext?: MessageSecurityContext
  effect:
    | { type: 'reactions'; targetId: string; emojis: string[] }
    | { type: 'retract'; targetId: string }
    | { type: 'update'; targetId: string; updates: Partial<Message> & MessageImplState; authorOnly: boolean }
}

export interface StoredArchiveSignal extends ArchiveSignal {
  key: string
  /** Zero until a target is present; target write and completion commit together. */
  applied: number
  sequence: number
}

/** Edits are left out: whether one may replace text depends on the text's own encryption (`refusesCleartextEdit`). */
export function archiveSignalActor(signal: Pick<ArchiveSignal, 'from' | 'effect' | 'securityContext'>): SignalActor {
  return { actorJid: signal.from, ...(signal.effect.type !== 'update' && signalAuthentication(signal.securityContext)) }
}

/** Whether the message this signal names must ignore it, because nothing proves who sent it. */
export function refusesArchiveSignal(target: Pick<Message, 'securityContext' | 'encryptedPayload' | 'unsupportedEncryption'>, signal: Pick<ArchiveSignal, 'from' | 'effect' | 'securityContext'>): boolean {
  return signal.effect.type === 'update' && signal.effect.updates.linkPreview
    ? refusesUnauthenticatedPreview(target, signalAuthentication(signal.securityContext))
    : refusesUnauthenticatedSignal(target, archiveSignalActor(signal))
}

export function archiveSignalKey(conversationId: string, archiveId: string): string {
  return JSON.stringify([conversationId, archiveId])
}
