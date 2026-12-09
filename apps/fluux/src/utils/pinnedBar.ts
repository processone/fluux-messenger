/**
 * Layout arithmetic for the pinned conversation chips in the app bar
 * (docs/APP_BAR.md). Pure, so the fold into the +N menu is testable without
 * measuring a browser.
 */

/** Bar left free between the last chip and the next control, so the window can still be dragged. */
export const MIN_DRAGGABLE_PX = 160
/** Gap between chips, and between the chip row and its neighbours. */
export const CHIP_GAP = 4
/** The back and forward arrows: two 28 px buttons and the 2 px between them. */
export const ARROWS_WIDTH = 58
/** The +N button. */
export const MORE_BUTTON_WIDTH = 40
/** The command-palette pill, which lives in the free area on macOS, Linux and the web. */
export const PALETTE_PILL_WIDTH = 60
/** Gap the bar puts between its items. */
export const BAR_ITEM_GAP = 8

const CHIP_CHROME = 6 + 6 + 24 + 6 // horizontal padding both sides, the 24 px avatar and its gap
const CHIP_NAME_MAX = 112
const AVATAR_ONLY_CHIP = 6 + 6 + 24

/** East Asian and other full-width characters take about twice the width of Latin ones. */
function nameWidth(name: string): number {
  let width = 0
  for (const ch of name) width += /[ᄀ-ᇿ⺀-꓏가-힯豈-﫿＀-￯]/.test(ch) ? 12 : 6.4
  return Math.min(Math.ceil(width), CHIP_NAME_MAX)
}

/** Estimated width of one chip. The name is truncated in CSS at the same cap, but a name wider than guessed (up to the cap) is not clipped, so the chip row measures itself after layout and folds one more chip when the estimate ran short. */
export function estimateChipWidth(name: string, showName = true): number {
  return showName ? CHIP_CHROME + nameWidth(name) : AVATAR_ONLY_CHIP
}

/**
 * Width the chips and the +N button may use: the bar minus its padding, the
 * arrows, the gaps between its items, the free drag area and whatever sits
 * in it (the palette pill, which the Windows title bar does not have).
 */
export function chipsAvailableWidth(opts: { barWidth: number; paddingStart: number; paddingEnd: number; hasPalettePill: boolean }): number {
  const reserved = opts.paddingStart + opts.paddingEnd + ARROWS_WIDTH + 2 * BAR_ITEM_GAP + MIN_DRAGGABLE_PX + (opts.hasPalettePill ? PALETTE_PILL_WIDTH : 0)
  return Math.max(0, opts.barWidth - reserved)
}

/**
 * How many of the leading chips fit. All of them when they fit as they are;
 * otherwise the +N button takes its width and the chips that still fit stay.
 */
export function visiblePinCount(chipWidths: number[], available: number): number {
  const total = chipWidths.reduce((sum, w) => sum + w, 0) + CHIP_GAP * Math.max(0, chipWidths.length - 1)
  if (total <= available) return chipWidths.length
  let used = MORE_BUTTON_WIDTH
  let count = 0
  for (const width of chipWidths) {
    used += width + CHIP_GAP
    if (used > available) break
    count++
  }
  return count
}
