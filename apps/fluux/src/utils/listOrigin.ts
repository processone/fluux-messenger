import { getPaneMode } from '@/hooks/usePaneMode'
import { platform } from '@/platform'

/**
 * Back from a conversation opened out of Search or Saved on a phone. The opening history entry
 * carries the list and the index of the entry it opened from; Back pops only when the entry just
 * below is that source, so a notification, deep link or late lookup never inherits the origin.
 * Scroll positions are kept per history entry, so a visit restores its own position.
 */
export type ListName = 'search' | 'saved'
export interface ListSource { list: ListName; idx: number }
interface Here { pathname: string; state: unknown }

/** The native phone layout, where this behavior applies; wider layouts keep their history as before. */
export function isCompactPhone(): boolean {
  return getPaneMode() === 'one' && platform().shell === 'mobile'
}

/** The router's index of the current history entry. */
export function historyIndex(): number {
  return (window.history.state as { idx?: number } | null)?.idx ?? 0
}

export function sourceOf(list: ListName): ListSource | undefined {
  return isCompactPhone() ? { list, idx: historyIndex() } : undefined
}

const sourceIn = (state: unknown): ListSource | undefined => (state as { fromList?: ListSource } | null)?.fromList

/**
 * The origin a navigation to `url` may record: from the source entry itself, or the continuation
 * of an open that already recorded it (a room join, then its message). Anything else, such as a
 * notification arriving after the user left the list, records none.
 */
export function originFor(source: ListSource | undefined, here: Here, url: string, idx: number): ListSource | undefined {
  if (!source || !isCompactPhone()) return undefined
  if (idx === source.idx) return source
  const recorded = sourceIn(here.state)
  return here.pathname === url && recorded?.list === source.list && recorded.idx === source.idx ? source : undefined
}

/** True when the entry below the current one is the source list this entry recorded. */
export function canPopToSource(state: unknown, idx: number): boolean {
  const source = sourceIn(state)
  return isCompactPhone() && !!source && source.idx === idx - 1
}

/** How many entries pop back to More from a page opened out of it, or null when none is known. */
export function popToMore(moreIdx: number | null, idx: number): number | null {
  return moreIdx !== null && idx > moreIdx ? moreIdx - idx : null
}

const MAX_ENTRIES = 40
const tops = new Map<string, number>()

export function noteListScroll(view: string, entryKey: string, top: number): void {
  if (view !== 'search' && view !== 'saved') return
  const key = `${view}|${entryKey}`
  tops.delete(key)
  tops.set(key, top)
  if (tops.size > MAX_ENTRIES) tops.delete(tops.keys().next().value as string)
}

/** Where the list entry starts: its own last position after a history Back, the top otherwise. */
export function listRestoreTop(view: string, entryKey: string, navigationType: string): number | null {
  if (navigationType !== 'POP' || !isCompactPhone()) return null
  return tops.get(`${view}|${entryKey}`) ?? null
}
