import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Intent (FLM-2115): on iPhone the web view gives each main-frame document its identity (`window.__fluuxDocument`)
// and every names write carries it, so the native side can refuse the writes of a page that was replaced. macOS
// has no such boundary and submits the legacy payload.
const mockInvoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => mockInvoke(...args) }))
vi.mock('@fluux/sdk', () => ({ connectionStore: {}, roomStore: {}, rosterStore: {}, chatStore: {} }))

type Names = { document?: string; signedOut?: boolean; account?: unknown }
const sent = (command = 'plugin:push|set_sender_names') =>
  mockInvoke.mock.calls.filter(([name]) => name === command).map(([, args]) => (args as { names: Names }).names)

describe('the page identity on names writes', () => {
  let restorePlatform: () => void = () => {}
  /** A fresh page: modules reload, so the platform is set on the same instance the mirror reads. */
  const loadPage = async (identity: string | undefined, platform: { shell: 'mobile' | 'desktop'; os: 'ios' | 'macos' } = { shell: 'mobile', os: 'ios' }) => {
    vi.resetModules()
    restorePlatform()
    vi.stubGlobal('__fluuxDocument', identity)
    const { setPlatformForTesting } = await import('@/platform')
    restorePlatform = setPlatformForTesting(platform)
    return import('./conversationMirror')
  }
  beforeEach(() => {
    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(undefined)
  })
  afterEach(() => {
    restorePlatform()
    vi.unstubAllGlobals()
  })

  it('tags every iPhone write with the identity the web view gave the page', async () => {
    const { clearAppleConversationMirror } = await loadPage('page-A')
    await clearAppleConversationMirror()
    await clearAppleConversationMirror()
    const writes = sent()
    expect(writes.length).toBeGreaterThanOrEqual(2)
    expect(writes.every(names => names.document === 'page-A' && names.signedOut)).toBe(true)
  })

  it('a reloaded page writes with its own identity', async () => {
    const first = await loadPage('page-A')
    await first.clearAppleConversationMirror()
    await vi.waitFor(() => expect(sent()).toHaveLength(2))
    mockInvoke.mockClear()
    const second = await loadPage('page-B')
    await second.clearAppleConversationMirror()
    expect(sent().length).toBeGreaterThanOrEqual(1)
    expect(sent().every(names => names.document === 'page-B')).toBe(true)
  })

  it('sends a write without an identity untagged, for native to refuse', async () => {
    const { clearAppleConversationMirror } = await loadPage(undefined)
    await clearAppleConversationMirror()
    expect(sent().length).toBeGreaterThanOrEqual(1)
    expect(sent().every(names => names.document === undefined)).toBe(true)
  })

  it('submits the exact legacy wipe on macOS even when an identity exists', async () => {
    const { clearAppleConversationMirror } = await loadPage('page-A', { shell: 'desktop', os: 'macos' })
    await clearAppleConversationMirror()
    const writes = sent('plugin:widgets|set_sender_names')
    expect(writes.length).toBeGreaterThanOrEqual(1)
    expect(writes[0]).toEqual({ account: null, contacts: {}, rooms: {}, avatars: {} })
  })
})
