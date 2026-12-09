/**
 * Fold arithmetic for the pinned chips (approved plan: pins stop 160 px short of the next
 * control and the rest fold into +N; about 7 chips of 11-character names fit at 1,280 px on macOS).
 */
import { describe, it, expect } from 'vitest'
import {
  ARROWS_WIDTH, BAR_ITEM_GAP, CHIP_GAP, MIN_DRAGGABLE_PX, MORE_BUTTON_WIDTH, PALETTE_PILL_WIDTH,
  chipsAvailableWidth, estimateChipWidth, visiblePinCount,
} from './pinnedBar'

describe('estimateChipWidth', () => {
  it('grows with the name and stops at the cap that the chip truncates to in CSS', () => {
    expect(estimateChipWidth('Bo')).toBeLessThan(estimateChipWidth('Emma Wilson'))
    expect(estimateChipWidth('x'.repeat(200))).toBe(estimateChipWidth('y'.repeat(300)))
  })

  it('counts a full-width character as wider than a Latin one', () => {
    expect(estimateChipWidth('日本語日本')).toBeGreaterThan(estimateChipWidth('abcde'))
  })

  it('shrinks to the avatar alone when the name is not shown', () => {
    expect(estimateChipWidth('Emma Wilson', false)).toBeLessThan(estimateChipWidth('Emma Wilson'))
  })
})

describe('chipsAvailableWidth', () => {
  it('leaves the 160 px drag area, the arrows, the paddings, the item gaps and the palette pill', () => {
    expect(chipsAvailableWidth({ barWidth: 1280, paddingStart: 84, paddingEnd: 8, hasPalettePill: true }))
      .toBe(1280 - 84 - 8 - 58 - 16 - 160 - 60)
  })

  it('does not reserve the pill in the Windows title bar, which has none', () => {
    const withPill = chipsAvailableWidth({ barWidth: 1000, paddingStart: 8, paddingEnd: 138, hasPalettePill: true })
    const without = chipsAvailableWidth({ barWidth: 1000, paddingStart: 8, paddingEnd: 138, hasPalettePill: false })
    expect(without - withPill).toBe(PALETTE_PILL_WIDTH)
  })

  it('is zero, never negative, in a bar too narrow for anything', () => {
    expect(chipsAvailableWidth({ barWidth: 300, paddingStart: 84, paddingEnd: 8, hasPalettePill: true })).toBe(0)
  })

  it('keeps at least MIN_DRAGGABLE_PX free once the chips use all that is available', () => {
    const barWidth = 900
    const available = chipsAvailableWidth({ barWidth, paddingStart: 84, paddingEnd: 8, hasPalettePill: true })
    const free = barWidth - 84 - 8 - ARROWS_WIDTH - 2 * BAR_ITEM_GAP - PALETTE_PILL_WIDTH - available
    expect(free).toBe(MIN_DRAGGABLE_PX)
  })
})

describe('visiblePinCount', () => {
  const names = ['Emma Wilson', 'Team Chat', 'Sophia Chen', 'Design', 'James Brown', 'Board', 'Ops room', 'Alice']
  const widths = names.map((n) => estimateChipWidth(n))

  it('shows every pin while they fit as they are, with no room kept for +N', () => {
    const total = widths.reduce((a, b) => a + b, 0) + CHIP_GAP * (widths.length - 1)
    expect(visiblePinCount(widths, total)).toBe(widths.length)
    expect(visiblePinCount(widths, total - 1)).toBeLessThan(widths.length)
  })

  it('keeps the chips that fit beside the +N button and folds the rest', () => {
    const count = visiblePinCount(widths, 400)
    expect(count).toBeGreaterThan(0)
    const used = widths.slice(0, count).reduce((a, b) => a + b + CHIP_GAP, 0) + MORE_BUTTON_WIDTH
    expect(used).toBeLessThanOrEqual(400)
    const next = used + widths[count] + CHIP_GAP
    expect(next).toBeGreaterThan(400)
  })

  it('folds every pin when not even one fits beside +N', () => {
    expect(visiblePinCount(widths, MORE_BUTTON_WIDTH + 10)).toBe(0)
  })

  it('shows about seven chips of 11-character names at 1,280 px on macOS', () => {
    const elevenChars = Array.from({ length: 12 }, () => estimateChipWidth('Emma Wilson'))
    const available = chipsAvailableWidth({ barWidth: 1280, paddingStart: 84, paddingEnd: 8, hasPalettePill: true })
    expect(visiblePinCount(elevenChars, available)).toBe(7)
  })

  it('shows nothing for no pins', () => {
    expect(visiblePinCount([], 0)).toBe(0)
  })
})
