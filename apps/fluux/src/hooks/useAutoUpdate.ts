import { useEffect } from 'react'
import { platform } from '@/platform'
import { useDesktopUpdateStore, initializeUpdates, checkForUpdate, setUpdateChannel, downloadAndInstall, relaunchApp } from '@/stores/desktopUpdateStore'

export interface UpdateState {
  available: boolean
  version: string | null
  releaseNotes: string | null
  checking: boolean
  downloading: boolean
  progress: number
  downloaded: boolean
  error: string | null
}
interface UseAutoUpdateOptions { autoCheck?: boolean }

export function useAutoUpdate({ autoCheck = false }: UseAutoUpdateOptions = {}) {
  const updaterEnabled = platform().hasInAppUpdates
  const state = useDesktopUpdateStore()
  useEffect(() => {
    if (!updaterEnabled) return
    void initializeUpdates()
    if (!autoCheck) return
    const timer = setTimeout(() => { void checkForUpdate() }, 2000)
    return () => clearTimeout(timer)
  }, [autoCheck, updaterEnabled])
  return {
    ...state, updaterEnabled,
    checkForUpdate: updaterEnabled ? checkForUpdate : async () => {},
    setUpdateChannel: updaterEnabled ? setUpdateChannel : async () => {},
    downloadAndInstall: updaterEnabled ? downloadAndInstall : async () => {},
    relaunchApp: updaterEnabled ? relaunchApp : async () => {},
  }
}
