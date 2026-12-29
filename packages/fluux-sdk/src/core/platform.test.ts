import { afterEach, describe, expect, it, vi } from 'vitest'
import { getCapsNode, getClientIdentity } from './caps'
import { buildUserAgentElement } from './userAgent'

afterEach(() => vi.unstubAllGlobals())

describe.each([
  { family: 'mobile', systems: ['android', 'ios'], type: 'phone', name: 'Fluux Mobile', node: 'https://fluux.io/mobile' },
  { family: 'desktop', systems: ['macos', 'windows', 'linux', undefined], type: 'pc', name: 'Fluux Desktop', node: 'https://fluux.io/desktop' },
])('Tauri $family identity', ({ systems, type, name, node }) => {
  it.each(systems)('uses this identity from the first XMPP platform read (OS plugin value: %s)', (os) => {
    // Inject only the host readings; the SDK calls the real OS plugin.
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    if (os !== undefined) vi.stubGlobal('__TAURI_OS_PLUGIN_INTERNALS__', { platform: os, os_type: os })

    expect.soft(getClientIdentity()).toEqual({ category: 'client', type, name })
    expect.soft(getCapsNode()).toBe(node)
    expect(buildUserAgentElement().getChildText('device')).toBe(name)
  })
})
