import { describe, it, expect, vi } from 'vitest'

vi.mock('@fluux/sdk', () => ({
  chatStore: { getState: () => ({ conversations: new Map() }) },
  roomStore: { getState: () => ({ rooms: new Map() }) },
  rosterStore: { getState: () => ({ contacts: new Map() }), subscribe: vi.fn() },
}))

import { formatStoreCounts, readWebglRenderer } from './environmentReport'

describe('environment report', () => {
  it('writes store counts as counts only', () => {
    expect(formatStoreCounts({ conversations: 12, rooms: 3, contacts: 40 }))
      .toBe('conversations:12,rooms:3,contacts:40')
  })

  it('names the unmasked GPU renderer when the browser exposes it', () => {
    const gl = {
      getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 37446 }),
      getParameter: (p: number) => (p === 37446 ? 'Mesa Intel(R) UHD Graphics 620' : 'masked'),
      RENDERER: 7937,
    } as unknown as WebGLRenderingContext
    expect(readWebglRenderer(() => gl)).toBe('Mesa Intel(R) UHD Graphics 620')
  })

  it('falls back to the masked renderer, and says so when WebGL is off or throws', () => {
    const masked = { getExtension: () => null, getParameter: () => 'WebKit WebGL', RENDERER: 7937 } as unknown as WebGLRenderingContext
    expect(readWebglRenderer(() => masked)).toBe('WebKit WebGL')
    expect(readWebglRenderer(() => null)).toBe('unavailable')
    expect(readWebglRenderer(() => { throw new Error('blocked') })).toBeUndefined()
  })
})
