import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Intent (FLM-2115, the captain's choice to block stale updates after a reload): a page claims the iPhone mirror
// before its first names write and tags every write with its identity, so the native side can refuse the writes
// of a page that was replaced. A reload is a fresh module, which is what vi.resetModules stands in for here.
const mockInvoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => mockInvoke(...args) }))
vi.mock('@fluux/sdk', () => ({ connectionStore: {}, roomStore: {}, rosterStore: {}, chatStore: {} }))

type Names = { document?: string; claim?: boolean; signedOut?: boolean }
const sent = () => mockInvoke.mock.calls.map(([command, args]) => ({ command, ...(args as { names: Names }).names }))

describe('the page claim on iPhone', () => {
  let restorePlatform: () => void = () => {}
  /** A fresh page: modules reload, so the platform is set on the same instance the mirror reads. */
  const loadPage = async (platform: { shell: 'mobile' | 'desktop'; os: 'ios' | 'macos' } = { shell: 'mobile', os: 'ios' }) => {
    vi.resetModules()
    restorePlatform()
    const { setPlatformForTesting } = await import('@/platform')
    restorePlatform = setPlatformForTesting(platform)
    return import('./conversationMirror')
  }
  beforeEach(() => {
    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(undefined)
  })
  afterEach(() => restorePlatform())

  it('claims once before the first write, and every write carries the same page', async () => {
    const { clearAppleConversationMirror } = await loadPage()
    await clearAppleConversationMirror()
    await clearAppleConversationMirror()
    const calls = sent()
    expect(calls[0]).toMatchObject({ claim: true })
    const page = calls[0].document
    expect(page).toEqual(expect.any(String))
    expect(calls.filter(call => call.claim)).toHaveLength(1)
    const writes = calls.filter(call => !call.claim)
    expect(writes.length).toBeGreaterThanOrEqual(2)
    expect(writes.every(call => call.document === page && call.signedOut)).toBe(true)
  })

  it('a reloaded page takes another identity and claims again', async () => {
    const first = await loadPage()
    await first.clearAppleConversationMirror()
    const firstPage = sent()[0].document
    // Let the first page's trailing wipe go out before its platform is replaced by the reload.
    await vi.waitFor(() => expect(sent()).toHaveLength(3))
    mockInvoke.mockClear()
    const second = await loadPage()
    await second.clearAppleConversationMirror()
    const reloaded = sent()
    expect(reloaded[0]).toMatchObject({ claim: true })
    expect(reloaded[0].document).toEqual(expect.any(String))
    expect(reloaded[0].document).not.toBe(firstPage)
  })

  it('a refused claim is sent again before the next write, which waits for it', async () => {
    mockInvoke.mockRejectedValueOnce(new Error('native not ready'))
    const { clearAppleConversationMirror } = await loadPage()
    await expect(clearAppleConversationMirror()).rejects.toThrow('native not ready')
    await clearAppleConversationMirror()
    const calls = sent()
    expect(calls.map(call => (call.claim ? 'claim' : 'write'))).toEqual(['claim', 'claim', 'write', 'write'])
  })

  it('sends no page identity on macOS, whose widget bridge rejects unknown fields', async () => {
    const { clearAppleConversationMirror } = await loadPage({ shell: 'desktop', os: 'macos' })
    await clearAppleConversationMirror().catch(() => {})
    expect(sent().every(call => call.document === undefined && call.claim === undefined)).toBe(true)
  })
})
