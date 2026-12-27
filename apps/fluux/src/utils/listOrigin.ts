import { getPaneMode } from '@/hooks/usePaneMode'
import { platform } from '@/platform'

/**
 * Where a phone user came from when a chat or room opened out of a Search result or a Saved
 * message. The origin belongs to that target: Back from the same target returns to the list, and
 * a different thread (a notification arriving meanwhile) or any other entry finds none and falls
 * back to the Chats or Rooms list. The list that mounts consumes the scroll position, so a
 * history Back restores it as well as the in-app Back.
 */
export type OriginView = 'search' | 'saved'

const tops: Record<OriginView, number> = { search: 0, saved: 0 }
let origin: { view: OriginView; top: number; jid: string } | null = null

export function noteListScroll(view: string, top: number): void {
  if (view === 'search' || view === 'saved') tops[view] = top
}

export function captureListOrigin(view: OriginView, jid: string): void {
  if (getPaneMode() !== 'one' || platform().shell !== 'mobile') return
  origin = { view, top: tops[view], jid }
}

export function clearListOrigin(): void {
  origin = null
}

/** The list that the given target opened from, or null for any other entry. */
export function peekListOrigin(jid: string | null | undefined): OriginView | null {
  return origin && origin.jid === jid ? origin.view : null
}

/** The scroll position the given list should start at; consumes the origin. */
export function takeListRestore(view: string): number | null {
  if (!origin || origin.view !== view) return null
  const { top } = origin
  origin = null
  return top
}
