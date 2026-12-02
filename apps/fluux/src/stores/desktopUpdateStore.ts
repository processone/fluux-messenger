import { create } from 'zustand'
import desktopRelease from '../../desktop-release.json'
import { invoke, Channel } from '@tauri-apps/api/core'
import { createDownloadProgressTracker, type UpdaterDownloadEvent } from '@/hooks/downloadProgressTracker'

export type UpdateChannel = 'stable' | 'beta'
interface NativeSnapshot {
  channel: UpdateChannel
  installedVersion: string
  version: string | null
  releaseNotes: string | null
  waitingForStable: boolean
  noRelease: boolean
  downloaded: boolean
}
interface DesktopUpdateState extends NativeSnapshot {
  available: boolean
  checking: boolean
  switching: boolean
  downloading: boolean
  progress: number
  error: string | null
  initialized: boolean
}

const emptyOffer = { available: false, version: null, releaseNotes: null, waitingForStable: false, noRelease: false }
export const useDesktopUpdateStore = create<DesktopUpdateState>(() => ({
  ...emptyOffer, channel: 'stable', installedVersion: desktopRelease.version, downloaded: false,
  checking: false, switching: false, downloading: false, progress: 0, error: null, initialized: false,
}))
let generation = 0
let initialization: Promise<void> | null = null

function apply(snapshot: NativeSnapshot) {
  useDesktopUpdateStore.setState({ ...snapshot, available: snapshot.version !== null, initialized: true })
}
function errorKey(error: unknown): string {
  const message = String(error).toLowerCase()
  if (message.includes('not found') || message.includes('404') || message.includes('releasenotfound')) return 'update.errorNoReleases'
  if (message.includes('network') || message.includes('fetch') || message.includes('connect')) return 'update.errorNetwork'
  return 'update.errorGeneric'
}
export function initializeUpdates(): Promise<void> {
  initialization ??= invoke<NativeSnapshot>('desktop_update_state').then(apply).catch(error => {
    initialization = null
    useDesktopUpdateStore.setState({ error: errorKey(error) })
  })
  return initialization
}
export async function checkForUpdate() {
  await initializeUpdates()
  const state = useDesktopUpdateStore.getState()
  if (state.downloading || state.downloaded || state.switching) return
  const request = ++generation
  useDesktopUpdateStore.setState({ ...emptyOffer, checking: true, error: null })
  try {
    const result = await invoke<NativeSnapshot>('desktop_update_check')
    if (request === generation) apply(result)
  } catch (error) {
    if (request === generation) useDesktopUpdateStore.setState({ ...emptyOffer, error: errorKey(error) })
  } finally {
    if (request === generation) useDesktopUpdateStore.setState({ checking: false })
  }
}
export async function setUpdateChannel(channel: UpdateChannel) {
  await initializeUpdates()
  const state = useDesktopUpdateStore.getState()
  if (state.downloading || state.downloaded || state.switching || state.channel === channel) return
  ++generation
  useDesktopUpdateStore.setState({ ...emptyOffer, checking: false, switching: true, error: null })
  try {
    await invoke('desktop_update_channel', { channel })
    useDesktopUpdateStore.setState({ channel, switching: false })
    await checkForUpdate()
  } catch (error) {
    useDesktopUpdateStore.setState({ error: errorKey(error), switching: false })
  }
}
export async function downloadAndInstall() {
  const state = useDesktopUpdateStore.getState()
  if (!state.available || state.checking || state.switching || state.downloading || state.downloaded) return
  ++generation
  useDesktopUpdateStore.setState({ downloading: true, progress: 0, error: null })
  const tracker = createDownloadProgressTracker(100)
  const onEvent = new Channel<UpdaterDownloadEvent>()
  onEvent.onmessage = event => {
    const progress = tracker.handle(event)
    if (progress !== null) useDesktopUpdateStore.setState({ progress })
  }
  try {
    await invoke('desktop_update_install', { onEvent })
    useDesktopUpdateStore.setState({ downloading: false, downloaded: true, progress: 100 })
  } catch (error) {
    useDesktopUpdateStore.setState({ ...emptyOffer, downloading: false, error: errorKey(error) })
  }
}
export async function relaunchApp() {
  if (!useDesktopUpdateStore.getState().downloaded) return
  try {
    const { relaunch } = await import('@tauri-apps/plugin-process')
    await relaunch()
  } catch (error) {
    useDesktopUpdateStore.setState({ error: errorKey(error) })
  }
}
