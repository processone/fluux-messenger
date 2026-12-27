import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Intent (FLM-2115): on iPhone a page registers its identity through the web view's message channel at load and
// tags every names write with it, so the native side can refuse the writes of a page that was replaced. Where
// there is no such channel the writes carry no identity.
const mockInvoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => mockInvoke(...args) }))
vi.mock('@fluux/sdk', () => ({ connectionStore: {}, roomStore: {}, rosterStore: {}, chatStore: {} }))

type Names = { document?: string; signedOut?: boolean; account?: unknown }
const sent = (command = 'plugin:push|set_sender_names') =>
  mockInvoke.mock.calls.filter(([name]) => name === command).map(([, args]) => (args as { names: Names }).names)

describe('the page identity on names writes', () => {
  let restorePlatform: () => void = () => {}
  const postMessage = vi.fn()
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
    postMessage.mockReset()
    postMessage.mockResolvedValue(true)
    vi.stubGlobal('webkit', { messageHandlers: { fluuxDocument: { postMessage } } })
  })
  afterEach(() => {
    restorePlatform()
    vi.unstubAllGlobals()
  })

  it('registers once at load and tags every write with that identity', async () => {
    const { clearAppleConversationMirror } = await loadPage()
    await clearAppleConversationMirror()
    await clearAppleConversationMirror()
    expect(postMessage).toHaveBeenCalledTimes(1)
    const page = postMessage.mock.calls[0][0]
    expect(page).toEqual(expect.any(String))
    const writes = sent()
    expect(writes.length).toBeGreaterThanOrEqual(2)
    expect(writes.every(names => names.document === page && names.signedOut)).toBe(true)
  })

  it('sends no write before the registration is acknowledged', async () => {
    let acknowledge!: (value: unknown) => void
    postMessage.mockReturnValue(new Promise(resolve => { acknowledge = resolve }))
    const { clearAppleConversationMirror } = await loadPage()
    const cleared = clearAppleConversationMirror()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sent()).toHaveLength(0)
    acknowledge(true)
    await cleared
    expect(sent()[0].document).toBe(postMessage.mock.calls[0][0])
  })

  it('a reloaded page registers another identity', async () => {
    const first = await loadPage()
    await first.clearAppleConversationMirror()
    await vi.waitFor(() => expect(sent()).toHaveLength(2))
    const firstPage = postMessage.mock.calls[0][0]
    mockInvoke.mockClear()
    const second = await loadPage()
    await second.clearAppleConversationMirror()
    expect(postMessage).toHaveBeenCalledTimes(2)
    expect(postMessage.mock.calls[1][0]).not.toBe(firstPage)
    expect(sent()[0].document).toBe(postMessage.mock.calls[1][0])
  })

  it('registers again before a write when the registration at load failed', async () => {
    postMessage.mockRejectedValueOnce(new Error('no handler yet'))
    const { clearAppleConversationMirror } = await loadPage()
    await clearAppleConversationMirror()
    const page = postMessage.mock.calls[0][0]
    expect(postMessage).toHaveBeenCalledTimes(2)
    expect(postMessage.mock.calls[1][0]).toBe(page)
    expect(sent().length).toBeGreaterThanOrEqual(1)
    expect(sent().every(names => names.document === page)).toBe(true)
  })

  it('writes untagged only while every registration attempt fails', async () => {
    postMessage.mockRejectedValue(new Error('no handler'))
    const { clearAppleConversationMirror } = await loadPage()
    await clearAppleConversationMirror()
    expect(sent().length).toBeGreaterThanOrEqual(1)
    expect(sent().every(names => names.document === undefined)).toBe(true)
    postMessage.mockResolvedValue(true)
    mockInvoke.mockClear()
    await clearAppleConversationMirror()
    expect(sent().length).toBeGreaterThanOrEqual(1)
    expect(sent().every(names => names.document === postMessage.mock.calls[0][0])).toBe(true)
  })

  it('submits the legacy wipe on macOS, whose web view has no registration channel', async () => {
    vi.unstubAllGlobals()
    const { clearAppleConversationMirror } = await loadPage({ shell: 'desktop', os: 'macos' })
    await clearAppleConversationMirror()
    const writes = sent('plugin:widgets|set_sender_names')
    expect(writes.length).toBeGreaterThanOrEqual(1)
    expect(writes[0]).toEqual({ account: null, contacts: {}, rooms: {}, avatars: {} })
  })
})
