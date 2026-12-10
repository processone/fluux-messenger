import { describe, it, expect, beforeEach } from 'vitest'
import { connectionStore } from './connectionStore'
import { connectionSelectors } from './connectionSelectors'

// Intent: the app asks the SDK whether the server keeps an archive, and "not discovered yet"
// stays distinct from "no archive" (the chat view offers the server's history on that answer).
describe('connectionSelectors.archiveSupport', () => {
  beforeEach(() => connectionStore.getState().reset())

  const support = () => connectionSelectors.archiveSupport(connectionStore.getState())
  const discover = (features: string[]) =>
    connectionStore.getState().setServerInfo({ domain: 'example.com', identities: [], features })

  it('is unknown before server discovery answers', () => {
    expect(support()).toBeUndefined()
  })

  it('follows what the server advertises', () => {
    discover(['urn:xmpp:mam:2'])
    expect(support()).toBe(true)
    discover(['urn:xmpp:carbons:2'])
    expect(support()).toBe(false)
  })
})
