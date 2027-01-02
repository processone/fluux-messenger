import { describe, it, expect } from 'vitest'
import { groupContactsByRoster, normalizeRosterGroups, UNGROUPED_GROUP_KEY } from './contactRosterGroups'

const entry = (jid: string, group: 'online' | 'offline' | 'errored' = 'online') => ({ jid, group })

describe('normalizeRosterGroups', () => {
  it('trims, drops empty labels and removes duplicates', () => {
    expect(normalizeRosterGroups([' Sales ', 'Sales', '', '  ', 'Engineering'])).toEqual(['Sales', 'Engineering'])
    expect(normalizeRosterGroups(undefined)).toEqual([])
  })
})

describe('groupContactsByRoster', () => {
  const entries = [
    entry('alice@example.com', 'online'),
    entry('bob@example.com', 'online'),
    entry('carol@example.com', 'offline'),
    entry('dave@example.com', 'offline'),
  ]
  const groups = new Map<string, string[]>([
    ['alice@example.com', ['Sales']],
    ['bob@example.com', ['Sales', 'Engineering']],
    ['carol@example.com', ['Engineering']],
  ])

  it('sorts groups alphabetically, puts ungrouped last and repeats multi-group contacts', () => {
    const result = groupContactsByRoster(entries, groups)
    expect(result.map((group) => group.key)).toEqual(['roster:Engineering', 'roster:Sales', UNGROUPED_GROUP_KEY])
    expect(result[0].entries.map((item) => item.jid)).toEqual(['bob@example.com', 'carol@example.com'])
    expect(result[1].entries.map((item) => item.jid)).toEqual(['alice@example.com', 'bob@example.com'])
    expect(result[2].entries.map((item) => item.jid)).toEqual(['dave@example.com'])
    expect(result.map((group) => group.onlineCount)).toEqual([1, 2, 0])
  })

  it('matches contacts by name and shows a whole group when its label matches', () => {
    const byContact = groupContactsByRoster(entries, groups, { query: 'car', contactMatches: (jid) => jid.startsWith('carol') })
    expect(byContact.map((group) => group.key)).toEqual(['roster:Engineering'])
    expect(byContact[0].entries.map((item) => item.jid)).toEqual(['carol@example.com'])
    const byLabel = groupContactsByRoster(entries, groups, { query: 'eng', contactMatches: () => false })
    expect(byLabel.map((group) => group.key)).toEqual(['roster:Engineering'])
    expect(byLabel[0].entries.map((item) => item.jid)).toEqual(['bob@example.com', 'carol@example.com'])
  })

  it('counts nobody online while the client is forced offline', () => {
    const result = groupContactsByRoster(entries, groups, { forceOffline: true })
    expect(result.map((group) => group.onlineCount)).toEqual([0, 0, 0])
  })
})
