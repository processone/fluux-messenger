import emoji from 'emojibase-regex/emoji-loose.js'
import textPresentation from 'emojibase-regex/text.js'
import { findRoomMessageLink, forwardFallbackRange, type BaseMessage } from '@fluux/sdk'

export const LARGE_EMOJI_SCALE = 2

// Match one complete sequence, including minimally qualified forms, but not symbols
// presented as text. Both tables come from the same Unicode release on every WebView.
const emojiOnly = new RegExp(`^(?:${emoji.source})$`)
const textOnly = new RegExp(`^(?:${textPresentation.source})$`)
// Regional indicators, skin tones and hair are components, not standalone emoji.
const standaloneComponent = /^(?:[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]|[\u{1F9B0}-\u{1F9B3}])$/u

export type EmojiMessage = Pick<BaseMessage, 'body' | 'isRetracted' | 'references'> & Partial<Record<
  'attachment' | 'linkPreview' | 'poll' | 'pollClosed' | 'forwarded' | 'encryptedPayload' | 'unsupportedEncryption', unknown
>>

export function showsLargeEmoji(message: EmojiMessage): boolean {
  if (message.isRetracted || message.attachment || message.linkPreview || message.poll || message.pollClosed
    || message.forwarded || message.encryptedPayload || message.unsupportedEncryption) return false
  const body = message.body.trim()
  return emojiOnly.test(body) && !textOnly.test(body) && !standaloneComponent.test(body)
    && !forwardFallbackRange(message.references) && !findRoomMessageLink(body, message.references)
}
