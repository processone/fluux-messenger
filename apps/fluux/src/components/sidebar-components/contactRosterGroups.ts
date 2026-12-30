export type ContactPresenceGroup = 'online' | 'offline' | 'errored'

export interface RosterEntry {
  jid: string
  group: ContactPresenceGroup
}

export interface RosterContactGroup {
  /** Stable key for collapse state and row identity. */
  key: string
  /** Roster group label; empty for the ungrouped bucket. */
  name: string
  ungrouped: boolean
  /** Entries in roster-presence order, filtered by the current search. */
  entries: RosterEntry[]
  onlineCount: number
}

export const UNGROUPED_GROUP_KEY = 'ungrouped'
const ROSTER_GROUP_KEY_PREFIX = 'roster:'

/** Trim, drop empty labels and remove duplicate roster group names. */
export function normalizeRosterGroups(groups: readonly string[] | undefined): string[] {
  if (!groups || groups.length === 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of groups) {
    const label = typeof raw === 'string' ? raw.trim() : ''
    if (!label || seen.has(label)) continue
    seen.add(label)
    result.push(label)
  }
  return result
}

/**
 * Build roster-group buckets from sidebar-ordered entries. Group order is
 * alphabetical (the ungrouped bucket last); entry order (presence, then name)
 * is preserved inside every bucket.
 *
 * With a query, a contact is included when its name/JID matches, or when the
 * roster group label matches (the whole group is then shown). A contact that
 * belongs to several roles/groups appears in each of them.
 */
export function groupContactsByRoster(
  entries: readonly RosterEntry[],
  groupsByJid: ReadonlyMap<string, readonly string[] | undefined>,
  options: {
    query?: string
    contactMatches?: (jid: string) => boolean
    forceOffline?: boolean
  } = {},
): RosterContactGroup[] {
  const query = (options.query ?? '').trim().toLowerCase()
  const buckets = new Map<string, RosterContactGroup>()
  const ensureBucket = (name: string, ungrouped: boolean): RosterContactGroup => {
    const key = ungrouped ? UNGROUPED_GROUP_KEY : `${ROSTER_GROUP_KEY_PREFIX}${name}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { key, name, ungrouped, entries: [], onlineCount: 0 }
      buckets.set(key, bucket)
    }
    return bucket
  }

  for (const entry of entries) {
    const labels = normalizeRosterGroups(groupsByJid.get(entry.jid))
    const targets = labels.length > 0
      ? labels.map((name) => ({ name, ungrouped: false, nameMatches: query.length > 0 && name.toLowerCase().includes(query) }))
      : [{ name: '', ungrouped: true, nameMatches: false }]
    const matchesContact = query.length === 0 || (options.contactMatches?.(entry.jid) ?? false)
    for (const target of targets) {
      if (query.length > 0 && !matchesContact && !target.nameMatches) continue
      const bucket = ensureBucket(target.name, target.ungrouped)
      bucket.entries.push(entry)
      if (entry.group === 'online' && !options.forceOffline) bucket.onlineCount++
    }
  }

  const groups = Array.from(buckets.values()).filter((bucket) => bucket.entries.length > 0)
  groups.sort((a, b) => {
    if (a.ungrouped !== b.ungrouped) return a.ungrouped ? 1 : -1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
  })
  return groups
}
