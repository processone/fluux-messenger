import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import { builtinThemes } from './builtins'
import { DEFAULT_ACCENT_PRESETS } from './defaultAccents'
import { focusHslToRgb, guardedFocusRing, paintedFocusSurfaces } from './focusRing'
import { auroraSenderColor } from '@/utils/senderColor'
import type { ThemeDefinition } from './types'

/**
 * Aurora theme contrast guard.
 *
 * The theme is token-driven, so contrast regressions are silent — a single edit
 * to index.css can make a control's border invisible or push body text below
 * WCAG AA without any visual diff in code review. This test resolves the CSS
 * custom properties for both modes and asserts the structural invariants the
 * 2026-06-26 Aurora audit established (docs/2026-06-26-aurora-theme-audit.md):
 *
 *  - a border drawn on a surface must read as a hairline (Pattern A)
 *  - body/muted informational text must clear WCAG AA (Pattern B)
 *
 * Numbers are exact WCAG 2.1, alpha composited over the real backdrop.
 */

const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../index.css')
const css = readFileSync(cssPath, 'utf8')

// --- extract the :root (dark) and .light token blocks ---
function block(selector: string): Record<string, string> {
  const re = new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([\\s\\S]*?)\\n\\}`)
  const body = css.match(re)?.[1] ?? ''
  const map: Record<string, string> = {}
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) map[m[1]] = m[2].trim()
  return map
}
const dark = block(':root')
const light = { ...dark, ...block('.light') } // light inherits :root where not overridden

// --- color resolution: hex / rgba / hsl, with var() expanded anywhere ---
type RGBA = [number, number, number, number]
// Textually expand every var(--x) in a value (including inside hsl()/rgba() args).
function expand(value: string, vars: Record<string, string>, depth = 0): string {
  if (depth > 16) throw new Error('var() cycle: ' + value)
  return value.replace(/var\((--[\w-]+)\)/g, (_, k: string) => {
    if (!(k in vars)) throw new Error('undefined token: ' + k)
    return expand(vars[k], vars, depth + 1)
  })
}
function resolve_(value: string, vars: Record<string, string>): RGBA {
  // Fold simple percentage arithmetic (`calc(64% + 8%)`) the way the browser does.
  const v = expand(value, vars)
    .trim()
    .replace(/calc\(\s*([\d.]+)%\s*([+-])\s*([\d.]+)%\s*\)/g, (_, a: string, op: string, b: string) =>
      `${op === '+' ? parseFloat(a) + parseFloat(b) : parseFloat(a) - parseFloat(b)}%`)
  if (v.startsWith('#')) {
    const h = v.slice(1)
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1]
  }
  const rgba = v.match(/^rgba?\(([^)]+)\)$/)
  if (rgba) {
    const p = rgba[1].split(',').map((x) => parseFloat(x))
    return [p[0], p[1], p[2], p[3] ?? 1]
  }
  const hsl = v.match(/^hsla?\(([^)]+)\)$/)
  if (hsl) {
    const p = hsl[1].split(',').map((x) => parseFloat(x))
    return [...hslToRgb(p[0], p[1], p[2]), p[3] ?? 1] as RGBA
  }
  throw new Error('unhandled color: ' + value)
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  s /= 100; l /= 100
  const k = (n: number) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [Math.round(255 * f(0)), Math.round(255 * f(8)), Math.round(255 * f(4))]
}
function over(fg: RGBA, bg: RGBA): [number, number, number] {
  const a = fg[3]
  return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)) as [number, number, number]
}
function relLum([r, g, b]: number[]): number {
  const lin = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4) }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
function contrast(fg: string, bg: string, vars: Record<string, string>): number {
  const bgc = resolve_(bg, vars)
  const fgc = resolve_(fg, vars)
  const top = fgc[3] < 1 ? over(fgc, bgc) : [fgc[0], fgc[1], fgc[2]]
  const l1 = relLum(top), l2 = relLum([bgc[0], bgc[1], bgc[2]])
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

describe('Aurora theme contrast invariants', () => {
  // Pattern A — a border must define an edge against its surface in both modes.
  // 1.5:1 is a deliberately low bar (a hairline, not AA text); the regression we
  // guard against is the old black-on-dark border at ~1.0:1 (invisible).
  for (const [mode, vars] of [['dark', dark], ['light', light]] as const) {
    it(`[${mode}] border-color reads as a hairline on the chat surface`, () => {
      const r = contrast('var(--fluux-border-color)', 'var(--fluux-chat-bg)', vars)
      expect(r).toBeGreaterThanOrEqual(1.5)
    })

    it(`[${mode}] muted text clears WCAG AA on the chat surface`, () => {
      const r = contrast('var(--fluux-text-muted)', 'var(--fluux-chat-bg)', vars)
      expect(r).toBeGreaterThanOrEqual(4.5)
    })

    it(`[${mode}] normal text clears WCAG AAA on the chat surface`, () => {
      const r = contrast('var(--fluux-text-normal)', 'var(--fluux-chat-bg)', vars)
      expect(r).toBeGreaterThanOrEqual(7)
    })

    it(`[${mode}] white text clears WCAG AA on the accent fill`, () => {
      const r = contrast('var(--fluux-text-on-accent)', 'var(--fluux-bg-accent)', vars)
      expect(r).toBeGreaterThanOrEqual(4.5)
    })

    // --fluux-status-error doubles as a fill (danger button, toast border)
    // with white text on it. It must stay dark enough that
    // white clears AA — the constraint that pulls against error-as-text wanting
    // to be lighter, which is why the two are split (status-error fill vs
    // text-error text). See the dark text-error assertion in the Pattern B loop.
    it(`[${mode}] white text clears WCAG AA on the error fill`, () => {
      const r = contrast('#ffffff', 'var(--fluux-status-error)', vars)
      expect(r).toBeGreaterThanOrEqual(4.5)
    })

    // Pattern E — the focus ring is a non-text UI indicator and must clear the
    // WCAG 1.4.11 non-text contrast minimum (3:1) against the surfaces it rings.
    // It drives the universal `.user-interacted :focus-visible` outline, so this one
    // token governs focus visibility app-wide. (Was accent @ 0.5 alpha, ~1.9:1.)
    it(`[${mode}] focus ring clears 3:1 non-text contrast on the hover surface`, () => {
      const r = contrast('var(--fluux-focus-ring)', 'var(--fluux-bg-hover)', vars)
      expect(r).toBeGreaterThanOrEqual(3)
    })

    // Pattern B — informational text that renders on message rows must clear AA
    // against the darkest of those (the hover row), not just the resting surface.
    // Links and the own-name dipped below AA on the light-mode hover/active rows;
    // text-faint (the timestamp tier) failed in both modes at its old value.
    // text-error (delivery-failure text/icons) is its own token, split from the
    // status-error fill: as text it must be light enough to clear AA on the dark
    // rows, where the fill-tuned status-error reached only ~3.74:1 (the audit's
    // deferred dark-mode error-as-text item).
    for (const token of ['text-link', 'text-self', 'text-faint', 'text-error'] as const) {
      it(`[${mode}] ${token} clears WCAG AA on the hover row`, () => {
        const r = contrast(`var(--fluux-${token})`, 'var(--fluux-bg-hover)', vars)
        expect(r).toBeGreaterThanOrEqual(4.5)
      })
    }

  }

  // Pattern C — status colors are used as text/icon labels on light surfaces
  // (settings cards, toasts, edit/encryption labels). The light theme's bright
  // green/yellow/red fail AA as text; assert the (darkened) light overrides.
  // (Error-as-text on the dark chat surface is handled by the dedicated
  // --fluux-text-error token, asserted in the Pattern B loop above.)
  for (const key of ['success', 'warning', 'error'] as const) {
    it(`[light] status-${key} clears WCAG AA as text on a card surface`, () => {
      const r = contrast(`var(--fluux-status-${key})`, 'var(--fluux-bg-primary)', light)
      expect(r).toBeGreaterThanOrEqual(4.5)
    })
  }
})

// Per-theme error-text guard. Every builtin theme overrides --fluux-color-red
// (so the bg-fluux-red fills follow its palette); the split means it must also
// tune --fluux-text-error so error TEXT stays legible. Themes that inherit the
// Aurora red (fluux, indigo) inherit its text-error too. Each theme's effective
// tokens = the index.css defaults overlaid with the theme's overrides.
//
// Surface = the resting chat surface (--fluux-chat-bg / base-30), where error
// text is read. The hover row (base-40) is an unusually light mid-tone on a few
// themes (e.g. Solarized), where no vivid red can also clear AA; rather than
// force a near-white error color, the hover state is left ungated and the
// resting surface is the contract. (Light mode clears AA on both anyway.)
function themeTokens(theme: ThemeDefinition, mode: 'dark' | 'light'): Record<string, string> {
  const base = mode === 'dark' ? dark : light
  return { ...base, ...(theme.variables[mode] ?? {}) }
}

describe('Builtin theme away presence contrast', () => {
  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      for (const surface of ['sidebar-bg', 'chat-bg', 'bg-primary'] as const) {
        it(`[${theme.id}/${mode}] away clears 3:1 on ${surface}`, () => {
          const r = contrast('var(--fluux-presence-away)', `var(--fluux-${surface})`, themeTokens(theme, mode))
          expect(r).toBeGreaterThanOrEqual(3)
        })
      }
    }
  }
})

describe('Builtin theme DND presence ring contrast', () => {
  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      for (const surface of ['sidebar-bg', 'chat-bg', 'bg-primary'] as const) {
        it(`[${theme.id}/${mode}] DND ring clears 3:1 on ${surface}`, () => {
          const r = contrast('var(--fluux-presence-dnd)', `var(--fluux-${surface})`, themeTokens(theme, mode))
          expect(r).toBeGreaterThanOrEqual(3)
        })
      }
    }
  }
})

// A switch that is off is drawn only in --fluux-text-muted (outline and thumb), so
// that token alone has to clear the 3:1 non-text minimum (WCAG 1.4.11) on every
// surface a switch sits on. The card is the 4% text tint of --fluux-card-bg.
describe('Builtin theme switched-off toggle contrast', () => {
  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      it(`[${theme.id}/${mode}] the outline and thumb clear 3:1 on the card, chat and sidebar`, () => {
        const vars = themeTokens(theme, mode)
        const [r, g, b] = resolve_('var(--fluux-text-normal)', vars)
        const card = over([r, g, b, 0.04], resolve_('var(--fluux-chat-bg)', vars))
        for (const surface of [`rgb(${card.join(', ')})`, 'var(--fluux-chat-bg)', 'var(--fluux-sidebar-bg)']) {
          expect(contrast('var(--fluux-text-muted)', surface, vars), surface).toBeGreaterThanOrEqual(3)
        }
      })
    }
  }
})

describe('Builtin theme error-text contrast', () => {
  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      it(`[${theme.id}/${mode}] text-error clears WCAG AA on the chat surface`, () => {
        const r = contrast('var(--fluux-text-error)', 'var(--fluux-chat-bg)', themeTokens(theme, mode))
        expect(r).toBeGreaterThanOrEqual(4.5)
      })
    }
  }
})

// Per-theme sender-name contrast guard. Sender names are the primary message
// attribution cue (especially in MUC). The palette (auroraSenderColor) is
// generated deterministically per identifier and is theme-INDEPENDENT, so it
// must stay legible on every theme's chat surface, not just Aurora's near-black.
// The 2026-06-27 audit found nord/catppuccin (lighter dark surfaces) pushed the
// worst-case sender below AA because the dark branch assumed a near-black bg.
//
// We sample a deterministic spread of identifiers (djb2 distributes hues evenly)
// and assert the WORST-case sender clears AA on each theme's --fluux-chat-bg.
const SENDER_SAMPLE_IDS = Array.from({ length: 2000 }, (_, i) => `user${i}@example.com`)

describe('Builtin theme sender-name contrast', () => {
  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      it(`[${theme.id}/${mode}] worst-case sender name clears WCAG AA on the chat surface`, () => {
        const vars = themeTokens(theme, mode)
        let worst = Infinity
        for (const id of SENDER_SAMPLE_IDS) {
          const hex = auroraSenderColor(id, mode === 'dark')
          worst = Math.min(worst, contrast(hex, 'var(--fluux-chat-bg)', vars))
        }
        expect(worst).toBeGreaterThanOrEqual(4.5)
      })
    }
  }
})

// Per-theme light-mode status-as-text guard. status-{success,warning,error}
// double as text/icon labels on cards & settings (bg-primary). The Aurora light
// overrides clear AA on Aurora's bg-primary, but themes with a darker light
// bg-primary (base-10) drop the inherited status colors below AA (audit
// 2026-06-27: tokyo-night/gruvbox/catppuccin/indigo). Each theme must keep
// status text legible on its own light bg-primary.
describe('Builtin theme light status-as-text contrast', () => {
  for (const theme of builtinThemes) {
    for (const key of ['success', 'warning', 'error'] as const) {
      it(`[${theme.id}/light] status-${key} clears WCAG AA as text on bg-primary`, () => {
        const r = contrast(`var(--fluux-status-${key})`, 'var(--fluux-bg-primary)', themeTokens(theme, 'light'))
        expect(r).toBeGreaterThanOrEqual(4.5)
      })
    }
  }
})

// Per-theme light-mode hairline guard. The border-color carries every control
// and panel edge; on light surfaces it is a black-alpha hairline. Themes with a
// tinted (non-pure-white) chat surface composited the inherited alpha down to
// ~1.16-1.29:1 (audit 2026-06-27), below the 1.5 floor that the Aurora tokens
// already satisfy. 1.5 is a deliberately low bar (a visible hairline, not AA).
describe('Builtin theme light hairline visibility', () => {
  for (const theme of builtinThemes) {
    it(`[${theme.id}/light] border-color reads as a hairline on the chat surface`, () => {
      const r = contrast('var(--fluux-border-color)', 'var(--fluux-chat-bg)', themeTokens(theme, 'light'))
      expect(r).toBeGreaterThanOrEqual(1.5)
    })
  }
})

// Per-theme unread-badge contrast guard. The badge background is overridable
// (--fluux-badge-bg, default the accent fill) and pairs with --fluux-badge-text.
// When badge-text is left at the auto on-accent value, it tracks the accent so
// it stays readable on light AND dark accents; a theme that overrides badge-bg
// (e.g. indigo's classic red) must keep its badge-text readable on that fill.
// Mirrors contrastColorForHsl() in hooks/useTheme.ts (higher-contrast of b/w).
function autoOnAccent(h: number, s: number, l: number): '#ffffff' | '#000000' {
  const lum = relLum(hslToRgb(h, s, l))
  return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? '#000000' : '#ffffff'
}
function accentHsl(vars: Record<string, string>): [number, number, number] {
  return [
    parseFloat(expand('var(--fluux-accent-h)', vars)),
    parseFloat(expand('var(--fluux-accent-s)', vars)),
    parseFloat(expand('var(--fluux-accent-l)', vars)),
  ]
}

describe('Builtin theme unread-badge contrast', () => {
  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      it(`[${theme.id}/${mode}] badge text clears WCAG AA on the badge background`, () => {
        const vars = themeTokens(theme, mode)
        const text = /text-on-accent/.test(vars['--fluux-badge-text'])
          ? autoOnAccent(...accentHsl(vars))
          : 'var(--fluux-badge-text)'
        const r = contrast(text, 'var(--fluux-badge-bg)', vars)
        expect(r).toBeGreaterThanOrEqual(4.5)
      })
    }
  }
})

// Per-theme popover-surface text contrast guard. Every menu, dropdown and
// context menu renders through .fluux-popover, whose surface is --fluux-bg-float
// and whose label text is --fluux-text-normal. In dark mode index.css maps
// bg-float to base-50, but several palettes use a light "content/overlay" tone
// for base-50 (Solarized base00, Catppuccin overlay0, Nord/One Dark mid-grays);
// that pushed menu text below AA and made the panel read as a washed-out light
// slab over the dark chat (audit 2026-06-27). Each theme overrides bg-float to a
// surface tone where menu text clears AA, in both modes. (Light mode maps
// bg-float to base-00 — near-white everywhere — and already clears AA.)
describe('Builtin theme popover-surface text contrast', () => {
  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      it(`[${theme.id}/${mode}] normal text clears WCAG AA on the popover (float) surface`, () => {
        const r = contrast('var(--fluux-text-normal)', 'var(--fluux-bg-float)', themeTokens(theme, mode))
        expect(r).toBeGreaterThanOrEqual(4.5)
      })
    }
  }
})

// Encryption lock/shield icon contrast guard.
// The composer card uses --fluux-base-40 as its background. The global
// --fluux-accent-2 fails the 3:1 non-text contrast floor (WCAG 1.4.11) in light
// mode (#11A88C gives only ~2.45:1 on #E9ECF5). A dedicated token
// --fluux-text-encryption is used instead:
//   dark  #38E0C4 — 8.3:1 on #272C3F (--fluux-base-40 dark)
//   light #0D8872 — 3.72:1  on #E9ECF5 (--fluux-base-40 light)
// These are static hex guards (token values, not resolved via CSS var) to catch
// accidental edits to the token values in index.css.
describe('Encryption icon non-text contrast (WCAG 1.4.11 >= 3:1)', () => {
  it('[dark] text-encryption clears 3:1 on the composer card bg (#272C3F)', () => {
    const r = contrast('var(--fluux-text-encryption)', '#272C3F', dark)
    expect(r).toBeGreaterThanOrEqual(3)
  })

  it('[light] text-encryption clears 3:1 on the composer card bg (#E9ECF5)', () => {
    const r = contrast('var(--fluux-text-encryption)', '#E9ECF5', light)
    expect(r).toBeGreaterThanOrEqual(3)
  })
})

// Accent text on an accent tint (text-fluux-brand-on-tint over bg-fluux-brand/20).
// Each theme tunes its accent to clear AA as text on the bare canvas, so a tint
// behind it gives that margin away. The on-tint token mixes the accent toward
// white (dark) or black (light); this checks it holds AA on the strongest tint
// those pills use, on every surface they sit on. Popovers are left out in dark
// mode: their float surface is lighter than the canvas, as it is for plain
// accent text.
const TEXT_ACCENT_LIFT = css.match(
  /:root\[data-theme='fluux'\]:not\(\.light\)\s*\{\s*--fluux-text-accent:\s*([^;]+);/,
)?.[1]
const ON_TINT = {
  dark: css.match(/--fluux-text-accent-on-tint:\s*color-mix\(in srgb, var\(--fluux-text-accent\) ([\d.]+)%, #fff\)/)?.[1],
  light: css.match(/--fluux-text-accent-on-tint:\s*color-mix\(in srgb, var\(--fluux-text-accent\) ([\d.]+)%, #000\)/)?.[1],
}

describe('Builtin theme accent text on an accent tint', () => {
  it('reads the token definitions from index.css', () => {
    expect(TEXT_ACCENT_LIFT).toBeTruthy()
    expect(ON_TINT.dark).toBeTruthy()
    expect(ON_TINT.light).toBeTruthy()
  })

  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      const surfaces = mode === 'dark'
        ? ['chat-bg', 'sidebar-bg', 'bg-primary', 'bg-secondary']
        : ['chat-bg', 'sidebar-bg', 'bg-primary', 'bg-secondary', 'bg-float']
      for (const surface of surfaces) {
        it(`[${theme.id}/${mode}] on-tint accent text clears WCAG AA on a 20% tint over ${surface}`, () => {
          const vars = { ...themeTokens(theme, mode) }
          if (theme.id === 'fluux' && mode === 'dark') vars['--fluux-text-accent'] = TEXT_ACCENT_LIFT!
          const base = resolve_(`var(--fluux-${surface})`, vars)
          const fill = resolve_('var(--fluux-bg-accent)', vars)
          const tint = over([fill[0], fill[1], fill[2], fill[3] * 0.2], base)
          const accent = resolve_('var(--fluux-text-accent)', vars)
          const p = parseFloat(ON_TINT[mode]!) / 100
          const toward = mode === 'dark' ? 255 : 0
          const text = [0, 1, 2].map((k) => accent[k] * p + toward * (1 - p))
          const l1 = relLum(text), l2 = relLum(tint)
          expect((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toBeGreaterThanOrEqual(4.5)
        })
      }
    }
  }
})

// Accepted keyboard-focus design: one solid accent indicator with at least 3:1
// against each adjacent surface. Use the shipped palettes and preset values,
// resolved exactly like the existing contrast checks rather than invented colours.
describe('Guarded keyboard focus contrast', () => {
  it('measures Solarized translucent hover over its chat and sidebar backdrops', () => {
    const theme = builtinThemes.find(theme => theme.id === 'solarized')!
    const vars = themeTokens(theme, 'dark')
    const hover = resolve_('var(--fluux-bg-hover)', vars)
    const surfaces = paintedFocusSurfaces(token => resolve_(`var(${token})`, vars), [255, 255, 255])
    for (const token of ['--fluux-chat-bg', '--fluux-sidebar-bg']) {
      const backdrop = resolve_(`var(${token})`, vars)
      const painted = over(hover, backdrop)
      expect(surfaces).toContainEqual(painted)
    }
  })

  for (const theme of builtinThemes) {
    for (const mode of ['dark', 'light'] as const) {
      const presets = [null, ...(theme.accentPresets ?? DEFAULT_ACCENT_PRESETS)]
      for (const preset of presets) {
        it(`[${theme.id}/${mode}/${preset?.name ?? 'theme'}] guards every focus surface`, () => {
          const vars = themeTokens(theme, mode)
          const accent = preset?.[mode] ?? {
            h: parseFloat(vars['--fluux-accent-h']),
            s: parseFloat(vars['--fluux-accent-s']),
            l: parseFloat(vars['--fluux-accent-l']),
          }
          const surfaces = paintedFocusSurfaces(token => resolve_(`var(${token})`, vars), [255, 255, 255])
          const ring = guardedFocusRing(accent, mode, surfaces)
          const initial = focusHslToRgb({ ...accent, l: Math.min(100, accent.l + (mode === 'dark' ? 8 : 0)) })
          const alreadyReadable = surfaces.every(surface => {
            const a = relLum([...initial]), b = relLum([...surface])
            return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 3
          })
          if (alreadyReadable) expect(ring).toEqual(initial)
          for (const surface of surfaces) {
            const a = relLum([...ring]), b = relLum([...surface])
            expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(3)
          }
        })
      }
    }
  }
})
