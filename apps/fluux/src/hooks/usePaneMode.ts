import { useSyncExternalStore } from 'react'
import { platform } from '@/platform'

/**
 * How the conversation list and the conversation share the window. This module is the only owner of
 * that decision; the style sheet reads it from <html data-panes> through the `one-pane:`,
 * `two-pane:` and `multi-pane:` (two or slide-over) Tailwind variants, and code reads it here.
 *
 * - `one`: the list and the conversation take the window one at a time (a back arrow returns).
 * - `two`: the list stands beside the conversation.
 * - `slide-over`: the icon rail stays beside the conversation and the list slides over it on demand.
 *
 * A touch screen held in landscape (under 500 px tall, never the desktop shell) is decided by the
 * width left between the notch margins and the current text size (FLM-1179, answer D). Everything
 * else keeps the 768 px rule: narrower than that is one pane.
 */
export type PaneMode = 'one' | 'two' | 'slide-over'

/** Tailwind's `md` breakpoint, the width where a window without the landscape rule gets two panes. */
export const TWO_PANE_MIN_WIDTH = 768
/** A touch screen shorter than this, held in landscape, follows the landscape rule. */
export const COMPACT_MAX_HEIGHT = 500
/** The icon rail's width, in CSS px. */
export const RAIL_WIDTH_PX = 56
/** The conversation list's width beside the rail, in rem so it grows with the text size. */
export const LIST_WIDTH_REM = 13.65
/** The least conversation width, in rem, that is worth keeping the list beside it. */
export const MIN_CHAT_REM = 26

export interface PaneInputs {
  /** The layout viewport, in CSS px. */
  width: number
  height: number
  /** The left and right safe-area insets (notch, rounded corners), in CSS px. */
  insetLeft: number
  insetRight: number
  /** The root font size, in px: one rem. */
  rem: number
  /** True when the screen has no hover (a finger, not a mouse). */
  touch: boolean
  desktopShell: boolean
  /** True while a foldable iPhone is half open and the hinge splits the window. */
  folded: boolean
}

/** The landscape rule applies: a short, landscape touch screen outside the desktop shell and the fold layout. */
export function isCompactLandscape(i: PaneInputs): boolean {
  return i.touch && !i.desktopShell && !i.folded && i.width > i.height && i.height < COMPACT_MAX_HEIGHT
}

export function resolvePaneMode(i: PaneInputs): PaneMode {
  if (!isCompactLandscape(i)) return i.width < TWO_PANE_MIN_WIDTH ? 'one' : 'two'
  const usable = i.width - i.insetLeft - i.insetRight
  const listColumn = RAIL_WIDTH_PX + LIST_WIDTH_REM * i.rem
  return usable >= listColumn + MIN_CHAT_REM * i.rem ? 'two' : 'slide-over'
}

const ATTRIBUTE_VALUE: Record<PaneMode, string> = { one: 'one', two: 'two', 'slide-over': 'slide' }

let probe: HTMLElement | null = null

/** An element whose padding is the side insets and whose width is one rem, so the browser
 *  resolves env() and the root font size, and a ResizeObserver sees either change. */
function ensureProbe(): HTMLElement | null {
  if (typeof document === 'undefined' || !document.body) return null
  if (probe?.isConnected) return probe
  probe = document.createElement('div')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText =
    'position:fixed;top:0;left:0;height:0;width:1rem;box-sizing:content-box;visibility:hidden;pointer-events:none;' +
    'padding-left:env(safe-area-inset-left,0px);padding-right:env(safe-area-inset-right,0px)'
  document.body.appendChild(probe)
  return probe
}

function hasQuery(query: string): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(query).matches
}

function read(): PaneInputs {
  const root = document.documentElement
  const el = ensureProbe()
  const style = el ? getComputedStyle(el) : null
  const rem = parseFloat(getComputedStyle(root).fontSize)
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    insetLeft: (style && parseFloat(style.paddingLeft)) || 0,
    insetRight: (style && parseFloat(style.paddingRight)) || 0,
    rem: Number.isFinite(rem) && rem > 0 ? rem : 16,
    touch: hasQuery('(hover: none)'),
    desktopShell: platform().shell === 'desktop',
    folded: root.style.getPropertyValue('--fluux-device-posture').trim() === 'folded',
  }
}

/** The pane mode right now. Read live, so callbacks never see a stale answer. */
export function getPaneMode(): PaneMode {
  if (typeof window === 'undefined') return 'two'
  return resolvePaneMode(read())
}

/** True while the landscape rule decides the layout (and the compact vertical sizes apply). */
export function isCompactLandscapeNow(): boolean {
  return typeof window !== 'undefined' && isCompactLandscape(read())
}

/**
 * True when a room's member list covers the room instead of standing beside it: whenever the
 * list and the conversation do not both have room, and under 768 px whatever the mode.
 */
export function occupantsCoverRoom(): boolean {
  return typeof window !== 'undefined' && (getPaneMode() !== 'two' || window.innerWidth < TWO_PANE_MIN_WIDTH)
}

/** True when the list and the conversation are not both on screen at rest, so the list is the starting point. */
export function isListFirst(): boolean {
  return getPaneMode() !== 'two'
}

/** The mode the last publish resolved: components read it on every render, so it costs no style reads. */
let snapshot: PaneMode | null = null

function publish(): void {
  const inputs = read()
  const root = document.documentElement
  snapshot = resolvePaneMode(inputs)
  root.dataset.panes = ATTRIBUTE_VALUE[snapshot]
  if (isCompactLandscape(inputs)) root.dataset.compactLandscape = 'true'
  else delete root.dataset.compactLandscape
}

const listeners = new Set<() => void>()
let stopWatching: (() => void) | null = null

function notify(): void {
  if (typeof document !== 'undefined') publish()
  for (const listener of listeners) listener()
}

/**
 * Keeps <html data-panes> and <html data-compact-landscape> current until the page unloads.
 * It reruns on rotation, window resize, a change of the safe-area insets or of the text size
 * (the probe's size), and the hover capability.
 */
export function installPaneMode(): void {
  if (typeof window === 'undefined' || stopWatching) return
  const cleanups: Array<() => void> = []
  window.addEventListener('resize', notify)
  window.addEventListener('orientationchange', notify)
  cleanups.push(() => window.removeEventListener('resize', notify), () => window.removeEventListener('orientationchange', notify))
  const el = ensureProbe()
  if (el && typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(notify)
    observer.observe(el, { box: 'border-box' })
    cleanups.push(() => observer.disconnect())
  }
  if (typeof MutationObserver !== 'undefined') {
    // The text size and the hinge posture arrive as <html> style or class changes.
    const observer = new MutationObserver(notify)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
    cleanups.push(() => observer.disconnect())
  }
  if (typeof window.matchMedia === 'function') {
    // The viewport conditions the layout rule reads. Their change events fire from the engine's
    // own layout, so the mode follows a viewport resize even where the window's resize event or
    // the observers above do not run (WebKitGTK does not follow Playwright's setViewportSize).
    for (const text of ['(hover: none)', `(min-width: ${TWO_PANE_MIN_WIDTH}px)`, `(max-height: ${COMPACT_MAX_HEIGHT - 1}px)`, '(orientation: landscape)']) {
      const query = window.matchMedia(text)
      query.addEventListener('change', notify)
      cleanups.push(() => query.removeEventListener('change', notify))
    }
  }
  const viewport = window.visualViewport
  if (viewport) {
    // iOS Safari reports the zoomed visual viewport through innerWidth and fires no window resize
    // on pinch zoom, so a zoomed-in viewport must not re-run the rule: zoom keeps its layout.
    // Only zoomed in: WebKitGTK reports a scale below 1 while the window shrinks, and this
    // event is then the one that carries the new width.
    const onViewportResize = () => { if (viewport.scale <= 1.01) notify() }
    viewport.addEventListener('resize', onViewportResize)
    cleanups.push(() => viewport.removeEventListener('resize', onViewportResize))
  }
  stopWatching = () => {
    for (const cleanup of cleanups) cleanup()
    stopWatching = null
  }
  publish()
}

/** Stops watching; for tests. */
export function uninstallPaneMode(): void {
  stopWatching?.()
  probe?.remove()
  probe = null
  snapshot = null
  delete document.documentElement.dataset.panes
  delete document.documentElement.dataset.compactLandscape
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  installPaneMode()
  return () => { listeners.delete(onChange) }
}

/** The pane mode, reactive. */
export function usePaneMode(): PaneMode {
  return useSyncExternalStore(subscribe, () => snapshot ?? getPaneMode(), () => 'two')
}
