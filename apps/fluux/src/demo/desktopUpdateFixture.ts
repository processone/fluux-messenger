import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { setPlatformForTesting } from '@/platform'

// Browser settings journeys exercise the renderer, not native preference or signature verification.
export function installDesktopUpdateFixture() {
  const fixture = { calls: [] as string[] }
  setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  Object.assign(window, { __TAURI_OS_PLUGIN_INTERNALS__: { platform: 'macos', version: '26.0' } })
  mockWindows('main')
  mockIPC((command, args) => {
    fixture.calls.push(command)
    if (command === 'desktop_update_channel') {
      localStorage.setItem('fixture-update-channel', (args as {channel: string}).channel)
      return
    }
    const channel = localStorage.getItem('fixture-update-channel') || 'stable'
    if (command === 'desktop_update_state' || command === 'desktop_update_check') return {
      channel, installedVersion: '0.16.0-beta.5',
      version: command === 'desktop_update_check' && channel === 'beta' ? '0.16.0' : null,
      releaseNotes: channel === 'beta' ? 'Fluux Messenger 0.16.0' : null,
      waitingForStable: command === 'desktop_update_check' && channel === 'stable', noRelease: false, downloaded: false,
    }
    if (command === 'desktop_update_install') throw new Error('Renderer fixture does not install packages')
    if (command === 'plugin:share-inbox|list') return []
    return undefined
  }, { shouldMockEvents: true })
  return fixture
}
