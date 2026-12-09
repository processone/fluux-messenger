import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { setPlatformForTesting } from '@/platform'
import { saveConnectionMinimum } from '@/utils/connectionMinimum'
import { loadNativeMinimumLevels } from '@/utils/nativeMinimumLevels'
import { AccountSection } from './AccountSection'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'

const native = vi.hoisted(() => ({ levels: [] as number[] }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => native.levels }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@fluux/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@fluux/sdk')>(),
  useConnection: () => ({ jid: 'me@example.test/current', isConnected: true, isConnecting: false, authMechanism: null, webPushStatus: 'registered', supportsPasswordChange: false }),
  useXMPPContext: () => ({ client: { connection: { reconnectForPolicyChange: vi.fn() } } }),
}))
vi.mock('@/hooks/useRouteSync', () => ({ useRouteSync: () => ({ navigateToSettings: vi.fn() }) }))
vi.mock('./ConnectionSecurityRow', () => ({ ConnectionSecurityRow: () => null }))

let restore: () => void
beforeEach(() => { localStorage.clear(); useAdvancedModeStore.getState().setAdvancedMode(false); restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' }) })
afterEach(() => restore())

// The approved plan keeps the selector reachable through the real Account section on a phone;
// the profile hierarchy test stubs this control, so its wiring is checked here.
describe('Account section minimum level on a phone', () => {
  it('shows nothing when the build lists no level and no floor is saved', async () => {
    native.levels = []
    await loadNativeMinimumLevels()
    render(<AccountSection onChangePassword={vi.fn()} />)
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('keeps a saved floor the build cannot offer visible, with No minimum as the way out', async () => {
    native.levels = []
    await loadNativeMinimumLevels()
    saveConnectionMinimum('me@example.test', 3)
    render(<AccountSection onChangePassword={vi.fn()} />)
    const select = screen.getByRole('combobox')
    expect(select).toHaveValue('3')
    expect([...select.querySelectorAll('option')].map(option => option.getAttribute('value'))).toEqual(['0', '3'])
  })

  it('lists Levels 1 and 2 when the qualified build reports them', async () => {
    useAdvancedModeStore.getState().setAdvancedMode(true)
    native.levels = [1, 2]
    await loadNativeMinimumLevels()
    render(<AccountSection onChangePassword={vi.fn()} />)
    await waitFor(() => expect(screen.getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['0', '1', '2']))
  })
})
