import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'
import { platform } from '@/platform'

/** The native side owns the setting: it is read before the webview exists. */
export interface GraphicsAccelerationStatus {
  enabled: boolean
  /** Fluux asked for acceleration in this launch; WebKitGTK can still refuse it. */
  accelerated: boolean
  /** The user has not said yet whether this accelerated launch works. */
  trial: boolean
  /** Fluux chose acceleration for this launch, not the user. */
  automatic: boolean
  /** The previous accelerated start did not finish or was not kept. */
  fellBack: boolean
  restartNeeded: boolean
  /** The environment variable that decides instead of the setting. */
  decidedBy: string | null
}

interface GraphicsAccelerationState {
  /** `null` until the native side answers, and on every other platform. */
  status: GraphicsAccelerationStatus | null
  saveFailed: boolean
  /** The settings row is on screen. It says all that the banner says. */
  shownInSettings: boolean
}

export const useGraphicsAccelerationStore = create<GraphicsAccelerationState>(() => ({
  status: null,
  saveFailed: false,
  shownInSettings: false,
}))

/** Reports the mounted page, then reads the setting. Failing to start is what turns it off. */
export async function initializeGraphicsAcceleration(): Promise<void> {
  if (!platform().hasGraphicsAccelerationSetting) return
  try {
    await invoke('graphics_acceleration_page_ready')
    const status = await invoke<GraphicsAccelerationStatus>('graphics_acceleration_status')
    useGraphicsAccelerationStore.setState({ status })
  } catch (error) {
    console.warn('[Graphics] Could not read the acceleration setting:', error)
  }
}

async function save(command: string, args?: Record<string, unknown>): Promise<boolean> {
  try {
    const status = await invoke<GraphicsAccelerationStatus>(command, args)
    useGraphicsAccelerationStore.setState({ status, saveFailed: false })
    return true
  } catch (error) {
    console.warn('[Graphics] Could not save the acceleration setting:', error)
    useGraphicsAccelerationStore.setState({ saveFailed: true })
    return false
  }
}

export const setGraphicsAcceleration = (enabled: boolean) => save('graphics_acceleration_set', { enabled })
export const keepGraphicsAcceleration = () => save('graphics_acceleration_keep')

export async function restartForGraphicsAcceleration(): Promise<void> {
  await invoke('graphics_acceleration_restart')
}
