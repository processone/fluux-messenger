import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import App from '../App'
import { setPlatformForTesting } from '@/platform'

const { invoke, client } = vi.hoisted(() => ({
  invoke: vi.fn(), client: { disconnect: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class { onmessage = () => {} }, transformCallback: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({t: (key: string) => key}) }))
vi.mock('@fluux/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@fluux/sdk')>(),
  useConnectionStatus: () => ({status:'online'}), useXMPPContext: () => ({client}),
}))
vi.mock('../hooks', async () => ({ useAutoUpdate: (await import('../hooks/useAutoUpdate')).useAutoUpdate }))
vi.mock('../components/ChatLayout', () => ({ ChatLayout: () => <main>Messages</main> }))
vi.mock('../hooks/useSessionPersistence', () => ({ useSessionPersistence: () => ({startupPending:false}) }))
vi.mock('../hooks/useE2EEPluginRegistration', () => ({ useE2EEPluginRegistration: () => {} }))
vi.mock('../hooks/useForgetWrapOnAccountChange', () => ({ useForgetWrapOnAccountChange: () => {} }))
vi.mock('../hooks/useWrapIdentityAliases', () => ({ useWrapIdentityAliases: () => {} }))
vi.mock('../hooks/useTabCoordination', () => ({ useTabCoordination: () => ({blocked:false,takenOver:false}) }))
vi.mock('../hooks/usePlatformState', () => ({ usePlatformState: () => ({displayActive:true}) }))
vi.mock('../hooks/useTauriCloseHandler', () => ({ useTauriCloseHandler: () => {} }))
vi.mock('../hooks/useTauriFocusRestore', () => ({ useTauriFocusRestore: () => {} }))
vi.mock('../hooks/useIgnoreSync', () => ({ useIgnoreSync: () => {} }))
vi.mock('../hooks/useExternalLinkHandler', () => ({ useExternalLinkHandler: () => {} }))
vi.mock('../hooks/useNativeContextMenuSuppression', () => ({ useNativeContextMenuSuppression: () => {} }))
vi.mock('../hooks/useWindowBehaviorSync', () => ({ useWindowBehaviorSync: () => {} }))
vi.mock('../hooks/useFinishSendsInBackground', () => ({ useFinishSendsInBackground: () => {} }))
vi.mock('../hooks/useAccountScopeRehydration', () => ({ useAccountScopeRehydration: () => {} }))
vi.mock('../hooks/useMcpBridge', () => ({ useMcpBridge: () => {} }))
afterEach(cleanup)

it('keeps App installation rejection visible after removing the offer, notes and Install action', async () => {
  const restore = setPlatformForTesting({shell:'desktop',os:'macos'})
  const installed = {channel:'stable',installedVersion:'0.19.0',version:null,releaseNotes:null,waitingForStable:false,noRelease:false,downloaded:false}
  invoke.mockImplementation(async (command: string) => {
    if (command === 'desktop_update_state') return installed
    if (command === 'desktop_update_check') return {...installed,version:'0.20.0',releaseNotes:'Fluux Messenger 0.20.0'}
    if (command === 'desktop_update_install') throw new Error('Invalid signature')
  })
  try {
    const {checkForUpdate} = await import('../stores/desktopUpdateStore')
    render(<MemoryRouter initialEntries={['/messages']}><App /></MemoryRouter>)
    await checkForUpdate()
    expect(await screen.findByText('Fluux Messenger 0.20.0')).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:'update.updateNow'}))
    expect(await screen.findByText('update.errorGeneric')).toBeVisible()
    await waitFor(() => expect(screen.queryByText('Fluux Messenger 0.20.0')).not.toBeInTheDocument())
    expect(screen.queryByRole('button',{name:'update.updateNow'})).not.toBeInTheDocument()
    expect(screen.getByRole('button',{name:'update.later'})).toBeEnabled()
  } finally { restore() }
})
