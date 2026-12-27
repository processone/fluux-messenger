// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { DemoOpenPGPPlugin, DEMO_AVA_FINGERPRINT } from './DemoOpenPGPPlugin'
import { createDemoSasResponder } from './demoSasResponder'
import type { SasSession } from '@fluux/sdk'

// Intent: the approved demo simulates the contact's side of the live check.
describe('demo live verification responder', () => {
  it('accepts a request and gives both demo accounts complementary codes', async () => {
    const pair = createDemoSasResponder(new DemoOpenPGPPlugin())
    try {
      await pair.ready
      const localCode = new Promise<SasSession>((resolve) => {
        pair.local.onSasSession((session) => { if (session.state === 'code') resolve(session) })
      })
      const remoteCode = new Promise<SasSession>((resolve) => {
        pair.remote.onSasSession((session) => { if (session.state === 'code') resolve(session) })
      })
      await pair.local.startSasCheck('openpgp', 'ava@fluux.chat')
      const [local, remote] = await Promise.all([localCode, remoteCode])
      expect(local.peerFingerprint).toBe(DEMO_AVA_FINGERPRINT)
      expect(local.code?.mine).toBe(remote.code?.theirs)
      expect(local.code?.theirs).toBe(remote.code?.mine)
      expect(local.code?.mine).toMatch(/^\d{4}$/)
    } finally {
      await pair.close()
    }
  })
})
