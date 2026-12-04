/**
 * The webview's half of the `[Environment]` line in fluux.log, and the counts
 * the diagnostics export adds when it is saved.
 *
 * The native side writes the line once per start (`log_environment`), so it
 * can hold the OS, WebView and memory facts only it can read. Everything here
 * is a number or a renderer name: no chat address, name or message text.
 */
import { chatStore, roomStore, rosterStore } from '@fluux/sdk'
import { isFeatureEnabled } from './featureFlags'
import { platform } from '@/platform'

export interface WebFacts {
  pixelRatio?: string
  window?: string
  displays?: number
  webgl?: string
  virtualization?: string
  stores?: string
}

/** The GPU the page really paints with, as WebGL names it; absent when WebGL is off. */
export function readWebglRenderer(createContext: () => WebGLRenderingContext | null): string | undefined {
  try {
    const gl = createContext()
    if (!gl) return 'unavailable'
    const info = gl.getExtension('WEBGL_debug_renderer_info')
    const renderer = info
      ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER)
    return typeof renderer === 'string' && renderer ? renderer : undefined
  } catch {
    return undefined
  }
}

export function formatStoreCounts(counts: { conversations: number; rooms: number; contacts: number }): string {
  return `conversations:${counts.conversations},rooms:${counts.rooms},contacts:${counts.contacts}`
}

export function readStoreCounts(): string {
  return formatStoreCounts({
    conversations: chatStore.getState().conversations.size,
    rooms: roomStore.getState().rooms.size,
    contacts: rosterStore.getState().contacts.size,
  })
}

async function countDisplays(): Promise<number | undefined> {
  try {
    const { availableMonitors } = await import('@tauri-apps/api/window')
    return (await availableMonitors()).length
  } catch {
    return undefined
  }
}

export async function collectWebFacts(): Promise<WebFacts> {
  return {
    pixelRatio: String(window.devicePixelRatio),
    window: `${window.innerWidth}x${window.innerHeight}`,
    displays: await countDisplays(),
    webgl: readWebglRenderer(() => document.createElement('canvas').getContext('webgl')),
    virtualization: isFeatureEnabled('enableMessageVirtualization') ? 'on' : 'off',
    stores: readStoreCounts(),
  }
}

/**
 * Report once the roster has loaded, so the store counts mean something, or
 * after `fallbackMs` when the person never signs in.
 */
export function startEnvironmentReport(fallbackMs = 15_000): void {
  if (!platform().hasNativeLogFiles) return
  let sent = false
  const send = async () => {
    if (sent) return
    sent = true
    unsubscribe()
    clearTimeout(timer)
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('log_environment', { web: await collectWebFacts() })
    } catch (error) {
      console.warn('[Environment] could not report webview facts:', error)
    }
  }
  const unsubscribe = rosterStore.subscribe((state) => {
    if (state.isLoaded) void send()
  })
  const timer = setTimeout(() => void send(), fallbackMs)
}
