import { useCallback, useRef, useState } from 'react'
import { useRemeasureOnWidthChange } from './messageWidthContext'
import {
  CAPPED_PREDICTION_PREFIX_CHARS, predictMessageTextHeight, type FontSpec,
} from '@/utils/messageHeight/predictMessageTextHeight'
import { estimateDebugLog } from '@/utils/scrollDebug'
import type { RowEstimatorContext, RowChrome } from './rowHeightEstimator'
import { MAX_COLLAPSED_HEIGHT } from './collapsedContentHeight'

const FALLBACK_FONT: FontSpec = {
  fontFamily: 'Inter, sans-serif',
  fontSizePx: 16,
  fontWeight: 400,
  fontStyle: 'normal',
  lineHeightPx: 22,
  letterSpacingPx: 0,
  whiteSpace: 'pre-wrap',
}

const FALLBACK_CHROME: RowChrome = {
  header: 40,
  continuation: 6,
  reactionsRow: 28,
  newMarker: 48,
  date: 48,
  loadEarlierHeader: 52,
  footer: 40,
}

export const ROW_METRICS_FALLBACK: RowEstimatorContext = {
  fontSpec: FALLBACK_FONT,
  contentWidthPx: 560,
  lineBoxPx: 22,
  chrome: FALLBACK_CHROME,
}

/**
 * Pick the text element whose clientWidth is the conversation's real CONTENT width: the first
 * one outside a whisper card or Saved action slot. Their local insets must not change the
 * conversation-wide width tag or calibrate ordinary rows.
 */
export function pickWidthSampleEl(root: HTMLElement): HTMLElement | null {
  for (const el of root.querySelectorAll<HTMLElement>('[data-msg-text]')) {
    if (!el.closest('[data-msg-whisper], [data-msg-saved-slot]')) return el
  }
  return null
}

/**
 * The conversation's REAL content width for a picked width sample: the width of the content
 * column (`[data-msg-column]`) its row sits in, which changes only when the layout really does
 * (such as the window or reading width). Outside a marked column the text box spans the
 * content width itself.
 */
export function realContentWidthPx(textEl: HTMLElement): number | undefined {
  const column = textEl.closest<HTMLElement>('[data-msg-column]')
  if (column) return column.clientWidth > 0 ? column.clientWidth : undefined
  return textEl.clientWidth
}

/**
 * Pick a row for chrome sampling (chrome = outer height − predicted text height): it must be
 * a PLAIN-TEXT row. Any other content makes the prediction meaningless (observed: a
 * continuation "chrome" of 369px vs the real ~6px). Whisper cards and Saved action slots are
 * skipped because local insets also change text wrapping. Returns the first clean row of the shape, or null;
 * useRowMetrics still checks its size bounds.
 */
export function pickChromeSampleEl(
  root: HTMLElement,
  shape: 'header' | 'cont',
): HTMLElement | null {
  const rows = root.querySelectorAll<HTMLElement>(`[data-msg-chrome="${shape}"]`)
  for (const row of rows) {
    if (row.closest('[data-msg-whisper], [data-msg-saved-slot]')) continue
    if (isPlainTextRow(row, shape)) return row
  }
  return null
}

/**
 * A plain-text row holds the sender header (header rows only) followed by a body whose only
 * element is the text. Whatever else a message shows (reply quote card, attachment, link
 * preview, poll, reactions, delivery error, collapsed long body) adds height the text predictor
 * cannot see. Re-windowing changes which row is mounted first, so admitting such a row makes
 * the sampled chrome alternate between row shapes.
 * Breaks rendered with <br> are absent from textContent and would inflate the sampled chrome.
 */
function isPlainTextRow(row: HTMLElement, shape: 'header' | 'cont'): boolean {
  const text = row.querySelector('[data-msg-text]')
  if (!text || text.querySelector('[data-msg-large-emoji], blockquote, pre, img, video, audio, br')) return false
  let body: Element = text
  while (body.parentElement !== row) {
    const parent = body.parentElement
    if (!parent || parent.childElementCount !== 1) return false
    body = parent
  }
  if (body === text || body !== row.lastElementChild) return false
  const header = body.previousElementSibling
  if (shape === 'cont') return header === null
  return header !== null && header.hasAttribute('data-msg-sender') && header.previousElementSibling === null
}

function fontSpecFrom(el: HTMLElement): FontSpec {
  const cs = getComputedStyle(el)
  const fontSizePx = parseFloat(cs.fontSize) || 16
  const lh =
    cs.lineHeight === 'normal'
      ? fontSizePx * 1.375
      : parseFloat(cs.lineHeight) || fontSizePx * 1.375
  const ls = cs.letterSpacing === 'normal' ? 0 : parseFloat(cs.letterSpacing) || 0
  return {
    fontFamily: cs.fontFamily || 'Inter, sans-serif',
    fontSizePx,
    fontWeight: Number(cs.fontWeight) || 400,
    fontStyle: cs.fontStyle || 'normal',
    lineHeightPx: lh,
    letterSpacingPx: ls,
    whiteSpace: 'pre-wrap',
  }
}

/**
 * Accepted samples that notify per content width, line box and font. The first sample sets the
 * geometry and the next ones correct the chrome; a row shape the sampler fails to exclude would
 * otherwise recalibrate on every re-window.
 */
export const MAX_CALIBRATIONS_PER_GEOMETRY = 3

interface CalibrationKey {
  key: string
  layout: string
}

interface Calibration {
  layout: string
  viewport: number
  pixelRatio: number
  scroller: number
  column: number
  metrics: RowEstimatorContext
}

// Only scalar geometry and font properties survive unmount. Never retain rows or their DOM.
const MAX_CALIBRATED_ROOMS = 8
const calibrations = new Map<string, Calibration>()

function readCalibration(room?: CalibrationKey) {
  if (!room || typeof window === 'undefined') return
  const seed = calibrations.get(room.key)
  if (seed?.layout === room.layout && seed.viewport === window.innerWidth &&
    seed.pixelRatio === window.devicePixelRatio) return seed
}

function saveCalibration(room: CalibrationKey, metrics: RowEstimatorContext, scroller: number, column: number) {
  calibrations.delete(room.key)
  calibrations.set(room.key, {
    layout: room.layout, viewport: window.innerWidth, pixelRatio: window.devicePixelRatio,
    scroller, column, metrics,
  })
  if (calibrations.size > MAX_CALIBRATED_ROOMS) {
    const oldest = calibrations.keys().next().value
    if (oldest !== undefined) calibrations.delete(oldest)
  }
}

export interface RowMetrics {
  /** The latest sample; estimates read it without requiring hook state updates. */
  metricsRef: React.RefObject<RowEstimatorContext>
  /** Scroller width at the latest valid content-width sample, even if the sampled row later leaves. */
  sampledScrollerWidthRef: React.RefObject<number | undefined>
  sample: () => void
}

/**
 * Samples the live row metrics needed to estimate unmounted rows: the body FontSpec, the text
 * content width (the first ordinary text box's width),
 * the rendered line box (WebKit floors line boxes; we read the real box), and the
 * per-shape chrome deltas (chrome = a mounted row's outer height minus its predicted text height).
 * Chrome sampling requires the full text to fit both CAPPED_PREDICTION_PREFIX_CHARS and
 * MAX_COLLAPSED_HEIGHT, so an uncapped prediction stays bounded and collapse or extrapolation
 * cannot inflate the chrome delta. An unusable candidate preserves that shape's previous chrome
 * value (or its fallback); see useRowMetrics.test.tsx for collapsed and expanded cases.
 * Returns the metrics ref, the scroller width at the latest valid content-width sample, and the
 * sampler called by mounted-row measurement and the width signal. A change to the real content
 * width calls onRealWidthChange independently of any estimator geometry change.
 * A warm seed is provisional until the first positive-width text sample. The first successful sample
 * and subsequent metric changes notify onCalibrated after updating the ref; identical samples do not,
 * and neither do chrome-only changes past MAX_CALIBRATIONS_PER_GEOMETRY. `first` marks the first
 * calibration of the mount.
 */
export function useRowMetrics(
  scrollRef: React.RefObject<HTMLElement | null>,
  onCalibrated?: (first: boolean, matchedSeed?: boolean) => void,
  onRealWidthChange?: (realWidthPx: number) => void,
  room?: CalibrationKey,
): RowMetrics {
  const [seed] = useState(() => readCalibration(room))
  const ctxRef = useRef<RowEstimatorContext>(seed?.metrics ?? ROW_METRICS_FALLBACK)
  const realWidthPxRef = useRef<number | undefined>(undefined)
  const sampledScrollerWidthRef = useRef<number | undefined>(undefined)
  const calibrationsRef = useRef(0)
  const onCalibratedRef = useRef(onCalibrated)
  onCalibratedRef.current = onCalibrated
  const onRealWidthChangeRef = useRef(onRealWidthChange)
  onRealWidthChangeRef.current = onRealWidthChange

  const sample = useCallback(() => {
    const root = scrollRef.current
    if (!root) return
    const textEl = pickWidthSampleEl(root)
    if (!textEl || textEl.clientWidth <= 0) return
    // Read before the unchanged-geometry return below, so a column change is always reported.
    const realWidthPx = realContentWidthPx(textEl)
    if (realWidthPx !== undefined) {
      sampledScrollerWidthRef.current = root.clientWidth
      if (realWidthPx !== realWidthPxRef.current) {
        realWidthPxRef.current = realWidthPx
        onRealWidthChangeRef.current?.(realWidthPx)
      }
    }
    const fontSpec = fontSpecFrom(textEl)
    const contentWidthPx = textEl.clientWidth

    // Line box height: primary = floor(lineHeightPx) — the engine-correct rendered box (WebKit
    // floors line boxes to integer px; floor(lineHeight) matches the real box for font-size
    // combinations that don't land on a pixel boundary). We refine to the measured height of a
    // single-line element only when it is in the expected single-line range (<= ceil(lineHeight))
    // — a multi-line measurement would produce an inflated value and must be ignored.
    const measuredBox = Math.round(textEl.getBoundingClientRect().height)
    const lineBoxPx =
      measuredBox > 0 && measuredBox <= Math.ceil(fontSpec.lineHeightPx)
        ? measuredBox
        : Math.floor(fontSpec.lineHeightPx)

    const previous = ctxRef.current
    const first = calibrationsRef.current === 0
    const validSeed = first && seed && seed === readCalibration(room) &&
      seed.column === realWidthPx && seed.scroller === sampledScrollerWidthRef.current
    const sameGeometry = (!first || validSeed) &&
      previous.contentWidthPx === contentWidthPx && previous.lineBoxPx === lineBoxPx &&
      Object.entries(fontSpec).every(([key, value]) => previous.fontSpec[key as keyof FontSpec] === value)
    // Never carry unobserved shapes across a layout mismatch on re-entry.
    const chrome: RowChrome = { ...(first && !sameGeometry ? FALLBACK_CHROME : previous.chrome) }

    const measureChromeFor = (shape: 'header' | 'cont'): number | null => {
      const rowEl = pickChromeSampleEl(root, shape)
      const t = rowEl?.querySelector<HTMLElement>('[data-msg-text]')
      if (!rowEl || !t) return null
      const body = t.textContent ?? ''
      if (body.length > CAPPED_PREDICTION_PREFIX_CHARS ||
        t.getBoundingClientRect().height > MAX_COLLAPSED_HEIGHT) return null
      const outer = rowEl.getBoundingClientRect().height
      const predicted = predictMessageTextHeight(body, contentWidthPx, fontSpec, lineBoxPx).heightPx
      return Math.max(0, Math.round(outer - predicted))
    }

    const h = measureChromeFor('header')
    if (h != null) chrome.header = h
    const c = measureChromeFor('cont')
    if (c != null) chrome.continuation = c

    // Structural rows tagged by kind.
    const dateEl = root.querySelector<HTMLElement>('[data-row-kind="date"]')
    if (dateEl) chrome.date = Math.round(dateEl.getBoundingClientRect().height)
    const footEl = root.querySelector<HTMLElement>('[data-row-kind="footer"]')
    if (footEl) chrome.footer = Math.round(footEl.getBoundingClientRect().height)

    const unchanged = sameGeometry &&
      Object.entries(chrome).every(([key, value]) => previous.chrome[key as keyof RowChrome] === value)
    if (unchanged && !first) return
    if (!unchanged) ctxRef.current = { fontSpec, contentWidthPx, lineBoxPx, chrome }
    calibrationsRef.current = sameGeometry ? calibrationsRef.current + 1 : 1
    estimateDebugLog('sample', {
      fontSizePx: fontSpec.fontSizePx,
      lineHeightPx: fontSpec.lineHeightPx,
      contentWidthPx,
      lineBoxPx,
      chrome,
    })
    if (calibrationsRef.current > MAX_CALIBRATIONS_PER_GEOMETRY) return
    if (room && realWidthPx && sampledScrollerWidthRef.current) {
      saveCalibration(room, ctxRef.current, sampledScrollerWidthRef.current, realWidthPx)
    }
    // A matching seed still needs the unread landing check, but no estimate refresh.
    if (unchanged) onCalibratedRef.current?.(true, true)
    else onCalibratedRef.current?.(first)
  }, [scrollRef, room, seed])

  useRemeasureOnWidthChange(sample)

  return { metricsRef: ctxRef, sampledScrollerWidthRef, sample }
}
