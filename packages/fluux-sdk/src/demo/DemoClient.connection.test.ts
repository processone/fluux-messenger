import { describe, expect, it } from 'vitest'
import { DemoClient } from './DemoClient'
import { connectionStore } from '../stores/connectionStore'

function createPopulatedDemo() {
  const client = new DemoClient()
  client.populateDemo({
    self: { jid: 'you@fluux.chat', nick: 'You', domain: 'fluux.chat' },
    contacts: [], presences: [], conversations: [], messages: new Map(), rooms: [],
  })
  return client
}

describe('DemoClient connection state', () => {
  it('provides fixture transport and authentication for the profile on first paint', () => {
    connectionStore.setState({ connectionMethod: null, authMechanism: null })
    createPopulatedDemo()

    expect(connectionStore.getState().connectionMethod).toBe('websocket')
    expect(connectionStore.getState().authMechanism).toBe('SCRAM-SHA-256')
  })

  it('stays online after a native keepalive tick (FLM-1442)', () => {
    const client = createPopulatedDemo()
    expect(connectionStore.getState().status).toBe('online')

    client.handleKeepaliveTick(true, 0)

    expect(connectionStore.getState().status).toBe('online')
  })
})
