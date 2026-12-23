import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

/**
 * Guards the single switch for costly rendering: data-effects="reduced".
 * A large blur painted on the CPU is redone on every repaint, so one left
 * outside the switch is enough to make scrolling slow on Linux.
 */
const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../index.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }))
const reduced = (target: string) =>
  rules.find(({ selector }) => selector.startsWith(':root[data-effects="reduced"]') && selector.endsWith(target))?.body ?? ''

describe('reduced visual effects', () => {
  it('empties the shared shadow tokens without invalidating the lists that hold focus rings', () => {
    const tokens = reduced(':root[data-effects="reduced"]')
    for (const token of ['--fluux-shadow-overlay', '--fluux-shadow-panel']) {
      expect(tokens).toContain(`${token}: 0 0 #0000;`)
    }
  })

  it('empties Tailwind shadows but leaves its rings alone', () => {
    const utilities = reduced(' *')
    expect(utilities).toContain('--tw-shadow: 0 0 #0000;')
    expect(utilities).not.toContain('ring')
  })

  it('flattens the content panel, including its Linux shadow image', () => {
    expect(reduced(' .content-panel')).toMatch(/border-radius: 0;\s*box-shadow: none;/)
    const imageRules = rules.filter(({ body }) => /border-image:/.test(body))
    expect(imageRules.length).toBeGreaterThan(0)
    for (const { selector } of imageRules) expect(selector).toContain(':not([data-effects="reduced"])')
  })

  it('draws every large soft shadow through a token the switch empties', () => {
    const literal = rules
      .flatMap(({ selector, body }) => [...body.matchAll(/box-shadow:([^;]+);/g)].map(m => ({ selector, value: m[1] })))
      .filter(({ value }) => [...value.matchAll(/-?[\d.]+(?:px)?\s+-?[\d.]+(?:px)?\s+([\d.]+)px/g)].some(m => Number(m[1]) > 8))
    expect(literal).toEqual([])
  })
})
