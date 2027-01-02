/**
 * What an outgoing message is built from. It sits apart from the chat types because it names both
 * chat and room rows, and the room types already depend on the chat ones.
 *
 * @packageDocumentation
 * @module Types/Chat
 */

import type { ForwardedCopyInput, Message, MessageReference } from './chat'
import type { RoomMessage } from './room'
import type { FileAttachment } from './upload'

/**
 * A message the SDK quotes in a reply or a forward: a chat or room message row.
 *
 * A room row also says whether it is a whisper, and one that does not is refused: a projection
 * that dropped the mark would otherwise pass as public. Rows the SDK returns set
 * `isPrivate: true` on a whisper and leave it unset otherwise, so pass
 * `{ ...row, isPrivate: row.isPrivate === true }`.
 *
 * @category Chat
 */
export type QuotedMessage = Message | (RoomMessage & { isPrivate: boolean })

/**
 * The message an outgoing one replies to (XEP-0461).
 *
 * Distinct from {@link ReplyInfo}, which records a reply that already exists:
 * this is what the SDK needs in order to build one.
 *
 * @category Chat
 */
export type ReplyTarget =
  | {
    /**
     * The message being replied to. For clients that cannot render a reply, the
     * SDK quotes it above the body, under the name its author published, and
     * marks the range per XEP-0428 so that clients that can render the reply
     * strip the quote instead of showing it twice.
     */
    message: QuotedMessage
  }
  | {
    message?: never
    /** Selected room row's archive ID; overrides ID lookup for groupchat replies only. */
    stanzaId?: string
    /** Client ID of the message being replied to, even when `stanzaId` is supplied. */
    id: string
    /** Author of that message, when the reply has to address them (MUC). */
    to?: string
  }

/**
 * Everything optional about an outgoing message.
 *
 * @category Chat
 */
export interface SendMessageOptions {
  /** Require an explicit OMEMO room pin even if the manager was replaced. */
  requireOmemoRoom?: boolean
  /** Reply to an earlier message (XEP-0461). */
  replyTo?: ReplyTarget
  /** Mention or resource references (XEP-0372); pasted room links are added automatically. */
  references?: MessageReference[]
  /** File to attach (XEP-0066, XEP-0363). */
  attachment?: FileAttachment
  /**
   * Send a structured forwarded copy (XEP-0297) of one message beside the body. Only for a
   * 1:1 chat; a room gets the quoted body alone. No device is asked: a reader that cannot show
   * the copy shows the body, and `fallback` marks the part of it a copy-reader may hide.
   */
  forwarded?: ForwardedCopyInput
  /**
   * Called once the stanza has been written, before the returned promise resolves, with
   * whether the SDK end-to-end encrypted it. Unlike the stored row, it does not depend on the
   * message having been admitted to the visible message window.
   */
  onSent?: (outcome: { encrypted: boolean }) => void
}
