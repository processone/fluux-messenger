import { describe, it, expect } from 'vitest'
import { formatStartupCapabilities, readWebglRenderer } from './startupDiagnostics'

const display = { pixelRatio: 1.5, width: 1280, height: 800, webgl: 'Mesa Intel(R) UHD Graphics 620' }

describe('formatStartupCapabilities', () => {
  it('reports content-visibility support', () => {
    const line = formatStartupCapabilities(() => true, 'TestUA/1.0', display)
    expect(line).toContain('[StartupDiagnostics]')
    expect(line).toContain('content-visibility=supported')
    expect(line).toContain('TestUA/1.0')
  })

  it('reports missing content-visibility support', () => {
    const line = formatStartupCapabilities(
      (prop) => prop !== 'content-visibility',
      'OldWebKit/2.40',
      display
    )
    expect(line).toContain('content-visibility=UNSUPPORTED')
  })

  it('survives a CSS.supports that throws (very old engines)', () => {
    const line = formatStartupCapabilities(() => {
      throw new Error('no CSS.supports')
    }, 'Ancient/0.1', display)
    expect(line).toContain('content-visibility=unknown')
  })
})

describe('startup display facts', () => {
  // The approved plan's part 1: pixel ratio, window size and WebGL renderer.
  it('adds pixel ratio, window size and renderer to the line', () => {
    const line = formatStartupCapabilities(() => true, 'TestUA/1.0', display)
    expect(line).toContain('pixel_ratio=1.5 window=1280x800 webgl="Mesa Intel(R) UHD Graphics 620"')
  })

  const UNMASKED = 37446
  const RENDERER = 7937
  const context = (unmasked: boolean) => ({
    RENDERER,
    getExtension: () => (unmasked ? { UNMASKED_RENDERER_WEBGL: UNMASKED } : null),
    getParameter: (name: number) =>
      name === UNMASKED ? 'Mesa Intel(R) UHD Graphics 620' : name === RENDERER ? 'WebKit WebGL' : null,
  }) as unknown as WebGLRenderingContext

  it('names the unmasked GPU renderer when the engine exposes it', () => {
    expect(readWebglRenderer(() => context(true))).toBe('Mesa Intel(R) UHD Graphics 620')
  })

  it('falls back to the generic renderer, and says so when WebGL is off or throws', () => {
    expect(readWebglRenderer(() => context(false))).toBe('WebKit WebGL')
    expect(readWebglRenderer(() => null)).toBe('unavailable')
    expect(readWebglRenderer(() => { throw new Error('blocked') })).toBeUndefined()
  })
})
