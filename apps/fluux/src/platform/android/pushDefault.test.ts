import { expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { endPushSession, prepareNativePushAccount } from '@/hooks/useNativePush'
import { setPlatformForTesting } from '@/platform'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

it('keeps ordinary Android authentication independent of the remote push bridge', async () => {
  const restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
  vi.mocked(invoke).mockRejectedValue(new Error('Android hot reload origin refused'))
  try {
    await prepareNativePushAccount('alix@chat.example.test')
    await endPushSession()
    expect(invoke).not.toHaveBeenCalled()
  } finally { restore() }
})
