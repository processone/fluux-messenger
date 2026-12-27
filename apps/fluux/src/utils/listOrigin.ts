import { getPaneMode } from '@/hooks/usePaneMode'
import { platform } from '@/platform'

/**
 * One Back rule on a phone. Every push made from a screen records that screen as its parent in the
 * new entry's state (`back`: the parent's history index and router key, plus the list for a Search
 * or Saved open). The app's Back button and the iOS edge swipe pop when the entry just below is
 * that parent and otherwise replace with the matching list. Android system Back always runs the
 * WebView's history Back, which has no fallback: pushing the parent first (see useNavigateToTarget)
 * is what makes it land on the right list. No other history entry is rewritten. Scroll positions and focus openers are kept per history entry.
 */
export type ListName = 'search' | 'saved'
export interface BackIntent { idx: number; key: string; list?: ListName; /** Route of the parent entry. */ path?: string }
export type ListSource = BackIntent & { list: ListName }
interface Here { pathname: string; key: string; state: unknown }

/** The native phone layout, where this behavior applies; wider layouts keep their history as before. */
export function isCompactPhone(): boolean {
  return getPaneMode() === 'one' && platform().shell === 'mobile'
}

/** The router's index of the current history entry. */
export function historyIndex(): number {
  return (window.history.state as { idx?: number } | null)?.idx ?? 0
}

/** The router's key of the current history entry; unlike its index it is never reused. */
export function historyKey(): string {
  return (window.history.state as { key?: string } | null)?.key ?? ''
}

/** The state a push made from the current entry carries, or none outside the phone layout. */
export function parentState(): { back: BackIntent } | undefined {
  return isCompactPhone() ? { back: { idx: historyIndex(), key: historyKey(), path: window.location.hash.slice(1).split('?')[0] } } : undefined
}

export function sourceOf(list: ListName): ListSource | undefined {
  return isCompactPhone() ? { list, idx: historyIndex(), key: historyKey() } : undefined
}

const backIn = (state: unknown): BackIntent | undefined => (state as { back?: BackIntent } | null)?.back

/**
 * The origin a navigation to `url` may record: from the source entry itself, or the continuation
 * of an open that already recorded it (a room join, then its message). Anything else, such as a
 * notification arriving after the user left the list, records none.
 */
export function originFor(source: ListSource | undefined, here: Here, url: string): ListSource | undefined {
  if (!source || !isCompactPhone()) return undefined
  if (here.key === source.key) return source
  const recorded = backIn(here.state)
  return here.pathname === url && recorded?.key === source.key ? source : undefined
}

/** True when the entry just below the current one is the parent this entry recorded. */
export function canPopToParent(state: unknown, idx: number): boolean {
  const parent = backIn(state)
  return isCompactPhone() && !!parent && parent.idx === idx - 1
}

/** True when the entry just below is the given route, such as the Chats or Rooms list, recorded as this entry's parent. */
export function parentIs(state: unknown, idx: number, path: string): boolean {
  return canPopToParent(state, idx) && backIn(state)?.path === path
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

/**
 * Applies a saved scroll offset once the list is visible. Android history Back mounts the list
 * while the chat still hides the sidebar, and a hidden element ignores scrollTop.
 */
export function restoreScroll(el: HTMLElement, top: number): () => void {
  el.scrollTop = top
  if (el.clientHeight > 0 || typeof ResizeObserver === 'undefined') return () => {}
  const observer = new ResizeObserver(() => {
    if (el.clientHeight === 0) return
    el.scrollTop = top
    observer.disconnect()
  })
  observer.observe(el)
  return () => observer.disconnect()
}

const openers = new Map<string, string>()

/** Remembers which More row opened a page from the More entry `entryKey`. */
export function noteOpener(entryKey: string, row: string): void {
  openers.delete(entryKey)
  openers.set(entryKey, row)
  if (openers.size > MAX_ENTRIES) openers.delete(openers.keys().next().value as string)
}

/** The row that opened a page from this More visit; a new visit has a new key and none. */
export function openerFor(entryKey: string): string | undefined {
  return openers.get(entryKey)
}

/** The opener row, forgotten once taken: it applies to the return from its own page only. */
export function takeOpener(entryKey: string): string | undefined {
  const row = openers.get(entryKey)
  openers.delete(entryKey)
  return row
}

const savedScopes = new Map<string, string | null>()

/** Remembers the conversation a Saved list entry was narrowed to, null for every message. */
export function noteSavedScope(entryKey: string, scope: string | null): void {
  savedScopes.delete(entryKey)
  savedScopes.set(entryKey, scope)
  if (savedScopes.size > MAX_ENTRIES) savedScopes.delete(savedScopes.keys().next().value as string)
}

/** The narrowing recorded for a Saved entry, or undefined when none was. */
export function savedScopeFor(entryKey: string): string | null | undefined {
  return savedScopes.get(entryKey)
}
