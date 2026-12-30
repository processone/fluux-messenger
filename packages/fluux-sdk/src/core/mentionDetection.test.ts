import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { checkForMention, mentionsAll, findMentionRanges, findIrcPrefixRange } from './mentionDetection'

describe('checkForMention', () => {
  describe('@nick pattern (anywhere in message)', () => {
    it('detects @nick at start of message', () => {
      expect(checkForMention('@alice check this', 'alice')).toBe(true)
    })

    it('detects @nick in middle of message', () => {
      expect(checkForMention('hey @alice check this', 'alice')).toBe(true)
    })

    it('detects @nick at end of message', () => {
      expect(checkForMention('hey @alice', 'alice')).toBe(true)
    })

    it('detects @nick followed by punctuation', () => {
      expect(checkForMention('hey @alice!', 'alice')).toBe(true)
      expect(checkForMention('hey @alice, check', 'alice')).toBe(true)
    })

    it('is case insensitive', () => {
      expect(checkForMention('hey @Alice', 'alice')).toBe(true)
      expect(checkForMention('hey @ALICE', 'alice')).toBe(true)
      expect(checkForMention('hey @alice', 'Alice')).toBe(true)
    })
  })

  describe('nick: pattern (start of message)', () => {
    it('detects nick: at start', () => {
      expect(checkForMention('alice: can you check this?', 'alice')).toBe(true)
    })

    it('detects nick: with no content after', () => {
      expect(checkForMention('alice:', 'alice')).toBe(true)
    })

    it('is case insensitive', () => {
      expect(checkForMention('Alice: check this', 'alice')).toBe(true)
      expect(checkForMention('ALICE: check this', 'alice')).toBe(true)
    })

    it('does NOT detect nick: mid-sentence', () => {
      expect(checkForMention('I told alice: do this', 'alice')).toBe(false)
    })
  })

  describe('nick, pattern (start of message)', () => {
    it('detects nick, at start', () => {
      expect(checkForMention('alice, look at this', 'alice')).toBe(true)
    })

    it('detects nick, with no content after', () => {
      expect(checkForMention('alice,', 'alice')).toBe(true)
    })

    it('is case insensitive', () => {
      expect(checkForMention('Alice, check this', 'alice')).toBe(true)
    })

    it('does NOT detect nick, mid-sentence', () => {
      expect(checkForMention('I saw alice, she left', 'alice')).toBe(false)
    })
  })

  describe('bare nick pattern (start of message, 5+ chars)', () => {
    it('detects bare nick at start when 5+ chars', () => {
      expect(checkForMention('alice look at this', 'alice')).toBe(true)
    })

    it('does NOT detect bare nick when shorter than 5 chars', () => {
      expect(checkForMention('bob look at this', 'bob')).toBe(false)
      expect(checkForMention('alex look at this', 'alex')).toBe(false)
    })

    it('detects bare nick exactly 5 chars', () => {
      expect(checkForMention('bruce check this', 'bruce')).toBe(true)
    })

    it('is case insensitive', () => {
      expect(checkForMention('Alice look at this', 'alice')).toBe(true)
    })

    it('does NOT detect bare nick mid-sentence', () => {
      expect(checkForMention('I saw alice today', 'alice')).toBe(false)
    })
  })

  describe('edge cases', () => {
    it('returns false for empty body', () => {
      expect(checkForMention('', 'alice')).toBe(false)
    })

    it('returns false for empty nickname', () => {
      expect(checkForMention('hello', '')).toBe(false)
    })

    it('returns false for no match', () => {
      expect(checkForMention('hello world', 'alice')).toBe(false)
    })

    it('handles nickname with regex special characters', () => {
      expect(checkForMention('@user.name check', 'user.name')).toBe(true)
      expect(checkForMention('user.name: check', 'user.name')).toBe(true)
    })

    it('handles nickname with brackets', () => {
      expect(checkForMention('@nick[1] hey', 'nick[1]')).toBe(true)
    })

    it('does not match nick as substring of another word', () => {
      expect(checkForMention('malice aforethought', 'alice')).toBe(false)
    })

    it('handles unicode nicknames', () => {
      expect(checkForMention('@München hello', 'München')).toBe(true)
      expect(checkForMention('München: hello', 'München')).toBe(true)
    })
  })
})

describe('findMentionRanges', () => {
  it('returns empty array for no match', () => {
    expect(findMentionRanges('hello world', 'alice')).toEqual([])
  })

  it('returns empty array for empty inputs', () => {
    expect(findMentionRanges('', 'alice')).toEqual([])
    expect(findMentionRanges('hello', '')).toEqual([])
  })

  it('finds @nick range including the @', () => {
    const ranges = findMentionRanges('hey @alice check', 'alice')
    expect(ranges).toEqual([{ begin: 4, end: 10 }])
  })

  it('finds nick: range (just the nick, not the colon)', () => {
    const ranges = findMentionRanges('alice: check this', 'alice')
    expect(ranges).toEqual([{ begin: 0, end: 5 }])
  })

  it('finds nick, range (just the nick, not the comma)', () => {
    const ranges = findMentionRanges('alice, check this', 'alice')
    expect(ranges).toEqual([{ begin: 0, end: 5 }])
  })

  it('finds bare nick range at start (5+ chars)', () => {
    const ranges = findMentionRanges('alice check this', 'alice')
    expect(ranges).toEqual([{ begin: 0, end: 5 }])
  })

  it('finds multiple ranges (nick: at start + @nick later)', () => {
    const ranges = findMentionRanges('alice: hey @alice check', 'alice')
    expect(ranges).toEqual([
      { begin: 0, end: 5 },
      { begin: 11, end: 17 },
    ])
  })

  it('does not return bare nick range for short nicknames', () => {
    const ranges = findMentionRanges('bob check this', 'bob')
    expect(ranges).toEqual([])
  })

  it('does not duplicate range when nick: and bare nick both match', () => {
    // nick: takes priority, bare nick should not also match
    const ranges = findMentionRanges('alice: check', 'alice')
    expect(ranges).toEqual([{ begin: 0, end: 5 }])
  })
})

describe('findIrcPrefixRange', () => {
  const knownNicks = new Set(['Holger', 'raver', 'MR', 'user.name'])

  it('detects nick: at start of message when nick is known', () => {
    expect(findIrcPrefixRange('Holger: check this', knownNicks)).toEqual({ begin: 0, end: 6 })
  })

  it('detects nick, at start of message when nick is known', () => {
    expect(findIrcPrefixRange('raver, look at this', knownNicks)).toEqual({ begin: 0, end: 5 })
  })

  it('returns null when nick is not in known set', () => {
    expect(findIrcPrefixRange('stranger: hello', knownNicks)).toBeNull()
  })

  it('returns null for no IRC prefix', () => {
    expect(findIrcPrefixRange('hello world', knownNicks)).toBeNull()
  })

  it('returns null for empty body', () => {
    expect(findIrcPrefixRange('', knownNicks)).toBeNull()
  })

  it('does not match colon mid-sentence', () => {
    expect(findIrcPrefixRange('I told Holger: do this', knownNicks)).toBeNull()
  })

  it('handles short nicknames', () => {
    expect(findIrcPrefixRange('MR: yes', knownNicks)).toEqual({ begin: 0, end: 2 })
  })

  it('handles nicknames with special characters', () => {
    expect(findIrcPrefixRange('user.name: check', knownNicks)).toEqual({ begin: 0, end: 9 })
  })

  it('matches case-insensitively', () => {
    expect(findIrcPrefixRange('holger: hey', knownNicks)).toEqual({ begin: 0, end: 6 })
    expect(findIrcPrefixRange('HOLGER: hey', knownNicks)).toEqual({ begin: 0, end: 6 })
  })

  it('does not match formatting markers like **bold:**', () => {
    expect(findIrcPrefixRange('**Important:** read this', knownNicks)).toBeNull()
  })

  it('accepts array of nicks', () => {
    expect(findIrcPrefixRange('Holger: hey', ['Holger', 'raver'])).toEqual({ begin: 0, end: 6 })
  })

  it('returns null for empty known nicks', () => {
    expect(findIrcPrefixRange('Holger: hey', new Set())).toBeNull()
  })
})

// Intent: the iPhone notification extension drops a Mentions-only room push by this exact rule.
// The Swift tests (scripts/native-tests/NotificationServiceTests.swift) read the same file.
describe('shared mention fixture', () => {
  const fixture = JSON.parse(
    readFileSync(resolve(process.cwd(), '../../tests/fixtures/mention-detection.json'), 'utf8'),
  ) as { cases: { id: string; nick: string; body: string; mention: boolean; all: boolean }[] }

  it.each(fixture.cases.map(c => [c.id, c] as const))('%s', (_id, c) => {
    expect(checkForMention(c.body, c.nick)).toBe(c.mention)
    expect(mentionsAll(c.body)).toBe(c.all)
  })
})
