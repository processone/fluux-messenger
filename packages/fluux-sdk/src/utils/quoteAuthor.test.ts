import { describe, expect, it } from 'vitest'
import { quoteAuthor } from './quoteAuthor'

// FLM-356 and FLM-387: a quote is sent to other people, so it names an author only by what that
// author published, never by a name from the sender's contact list.
describe('quoteAuthor', () => {
  it.each([
    ['a room message by the nickname it was sent under', { type: 'groupchat' as const, from: 'team@conference.example.org/Bobby', isOutgoing: false }, 'Alice', 'Bobby'],
    ['your own room message by the nickname it was sent under, not your published name', { type: 'groupchat' as const, from: 'team@conference.example.org/ally', isOutgoing: true }, 'Alice', 'ally'],
    ['the other person in a one-to-one chat by their address', { type: 'chat' as const, from: 'bob@example.org/phone', isOutgoing: false }, 'Alice', 'bob@example.org'],
    ['your own one-to-one message by your published nickname', { type: 'chat' as const, from: 'alice@example.org/web', isOutgoing: true }, 'Alice', 'Alice'],
    ['your own one-to-one message without a published nickname by the local part of your address', { type: 'chat' as const, from: 'alice@example.org', isOutgoing: true }, null, 'alice'],
  ])('names %s', (_, message, ownNickname, author) => {
    expect(quoteAuthor(message, ownNickname)).toBe(author)
  })
})
