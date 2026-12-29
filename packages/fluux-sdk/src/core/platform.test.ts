import { afterEach, describe, expect, it, vi } from 'vitest'
import { getCapsNode, getClientIdentity } from './caps'
import { buildUserAgentElement } from './userAgent'

afterEach(() => vi.unstubAllGlobals())

describe.each(['android', 'ios'])('Tauri on %s', (os) => {
  it('identifies the app as mobile from the first XMPP platform read', () => {
    // Use the globals injected by Tauri so the real plugin reads the host OS.
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    vi.stubGlobal('__TAURI_OS_PLUGIN_INTERNALS__', { platform: os, os_type: os })

    expect.soft(getClientIdentity()).toEqual({ category: 'client', type: 'phone', name: 'Fluux Mobile' })
    expect.soft(getCapsNode()).toBe('https://fluux.io/mobile')
    expect(buildUserAgentElement().getChildText('device')).toBe('Fluux Mobile')
  })
})
