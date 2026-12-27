/**
 * Where a phone user came from when a chat or room opened out of Search or Saved. Back returns
 * to that list at the same scroll position; any other entry (a notification, a link) has no
 * origin and falls back to the Chats or Rooms list.
 */
export type OriginView = 'search' | 'saved'

const tops: Record<OriginView, number> = { search: 0, saved: 0 }
let origin: { view: OriginView; top: number } | null = null
let restore: { view: OriginView; top: number } | null = null

export function noteListScroll(view: string, top: number): void {
  if (view === 'search' || view === 'saved') tops[view] = top
}

export function captureListOrigin(view: OriginView): void {
  origin = { view, top: tops[view] }
}

export function clearListOrigin(): void {
  origin = null
}

/** Returns the origin once and arms its scroll restore for the list that mounts next. */
export function takeListOrigin(): OriginView | null {
  const taken = origin
  origin = null
  restore = taken
  return taken?.view ?? null
}

/** The scroll position the given list should start at, consumed once. */
export function takeListRestore(view: string): number | null {
  if (!restore || restore.view !== view) return null
  const { top } = restore
  restore = null
  return top
}
