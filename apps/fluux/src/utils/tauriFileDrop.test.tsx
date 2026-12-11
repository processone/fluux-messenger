import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { useTauriFileDrop } from '@/hooks/useTauriFileDrop'
import { getNativeFileDragTarget, subscribeToConversationDrop } from './tauriFileDrop'

type Payload = {
  type: 'enter' | 'over' | 'drop' | 'leave'
  paths?: string[]
  position?: { x: number; y: number }
}

const native = vi.hoisted(() => ({
  os: 'macos',
  listen: vi.fn<(handler: (event: { payload: Payload }) => void) => Promise<() => void>>()
    .mockResolvedValue(() => {}),
}))
vi.mock('@/platform', () => ({ platform: () => ({ nativeFileDrop: true, os: native.os }) }))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: native.listen }),
}))

const path = '/tmp/meeting-agenda.txt'
const conversations = ['emma@fluux.chat', 'ava@fluux.chat']
const target = (conversationId: string) => ({ kind: 'conversation', conversationId })
let dispatch: (event: { payload: Payload }) => void
const event = (type: Payload['type'], x?: number, files?: string[]) => act(() => {
  dispatch({ payload: { type, paths: files, position: x === undefined ? undefined : { x, y: 80 } } })
})

function sidebar() {
  const rows = conversations.map(conversationId => {
    const row = document.createElement('div')
    row.dataset.convId = conversationId
    return row.appendChild(document.createElement('span'))
  })
  vi.stubGlobal('devicePixelRatio', 2)
  const hit = vi.fn((x: number) => x < 90 ? rows[0] : x < 180 ? rows[1] : document.body)
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit })
  return hit
}

// Intent: FLM-1415 — use one native target for row feedback and pane fallback,
// but use the actual release position for routing (FLM-196 option A).
describe('Tauri file drag feedback and routing', () => {
  beforeAll(async () => {
    await vi.dynamicImportSettled()
    expect(native.listen).toHaveBeenCalledTimes(1)
    dispatch = native.listen.mock.calls[0][0]
  })

  afterEach(() => {
    event('leave')
    Reflect.deleteProperty(document, 'elementFromPoint')
    vi.unstubAllGlobals()
  })

  it.each([['macos', 1], ['linux', 1], ['windows', 2]] as const)(
    'classifies direct row entry and transitions in %s coordinates', (os, scale) => {
      native.os = os
      const hit = sidebar()
      const { result } = renderHook(() => useTauriFileDrop(vi.fn()))
      event('over', 60 * scale)
      event('enter', 60 * scale, [])
      event('over', 60 * scale)
      expect(getNativeFileDragTarget()).toEqual({ kind: 'idle' })
      expect(hit).not.toHaveBeenCalled()

      event('enter', 60 * scale, [path])
      expect(hit).toHaveBeenLastCalledWith(60, 80 / scale)
      expect(getNativeFileDragTarget()).toEqual(target(conversations[0]))
      expect(result.current.isDragging).toBe(false)

      event('over', 140 * scale)
      expect(getNativeFileDragTarget()).toEqual(target(conversations[1]))
      expect(result.current.isDragging).toBe(false)

      event('over', 200 * scale)
      expect(getNativeFileDragTarget()).toEqual({ kind: 'pane' })
      expect(result.current.isDragging).toBe(true)

      event('over', 60 * scale)
      expect(getNativeFileDragTarget()).toEqual(target(conversations[0]))
      expect(result.current.isDragging).toBe(false)

      event('leave')
      expect(result.current.isDragging).toBe(false)
      event('over', 60 * scale)
      expect(getNativeFileDragTarget()).toEqual({ kind: 'idle' })
    },
  )

  it('ignores link-only Linux hover but marks a drag that contains a local file', () => {
    native.os = 'linux'
    const hit = sidebar()
    const link = 'https://fluux.chat/release-notes'

    event('enter', 60, [link])
    event('over', 60)
    expect(getNativeFileDragTarget()).toEqual({ kind: 'idle' })
    expect(hit).not.toHaveBeenCalled()

    event('enter', 60, [link, path])
    expect(getNativeFileDragTarget()).toEqual(target(conversations[0]))
  })

  it('clears feedback and routes to the row under the release, not the hovered row', () => {
    native.os = 'windows'
    sidebar()
    const onRowDrop = vi.fn()
    const onPaneDrop = vi.fn()
    renderHook(() => useTauriFileDrop(onPaneDrop))
    const unsubscribe = subscribeToConversationDrop(onRowDrop)
    try {
      event('enter', 120, [path])
      expect(getNativeFileDragTarget()).toEqual(target(conversations[0]))
      expect(onRowDrop).not.toHaveBeenCalled()

      event('drop', 280, [path])
      expect(getNativeFileDragTarget()).toEqual({ kind: 'idle' })
      expect(onRowDrop).toHaveBeenCalledExactlyOnceWith(conversations[1], [path])
      expect(onPaneDrop).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })
})
