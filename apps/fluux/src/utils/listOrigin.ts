/**
 * Scroll positions of the Search and Saved lists. Which list a conversation opened from lives in
 * its router history entry; Back pops to that entry and the list that mounts again (a POP)
 * restores its last scroll position here.
 */
type ListView = 'search' | 'saved'

const tops: Record<ListView, number> = { search: 0, saved: 0 }

export function noteListScroll(view: string, top: number): void {
  if (view === 'search' || view === 'saved') tops[view] = top
}

/** Where the given list starts: its last position after a history Back, the top otherwise. */
export function listRestoreTop(view: string, navigationType: string): number | null {
  if (navigationType !== 'POP' || (view !== 'search' && view !== 'saved')) return null
  return tops[view]
}
