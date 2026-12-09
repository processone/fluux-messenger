import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acceptSavedMinimum, commitConnectionMinimum, connectionMinimumForSignIn, connectionMinimumRevision,
  readConnectionMinimum, saveConnectionMinimum, setMinimumRetirement,
} from './connectionMinimum'

beforeEach(() => localStorage.clear())

// The accepted per-canonical-bare-account persistence contract owns these facts.
describe('local connection minimum preferences', () => {
  it('defaults only an absent preference to No minimum and separates accounts', () => {
    expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(0)
    saveConnectionMinimum(' Alex@XMPP.FIXTURE.TEST/native-check ', 3)
    expect(readConnectionMinimum('alex@xmpp.fixture.test/another-resource')).toBe(3)
    expect(readConnectionMinimum('second@xmpp.fixture.test')).toBe(0)
    saveConnectionMinimum('second@xmpp.fixture.test', 1)
    expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(3)
    expect(readConnectionMinimum('second@xmpp.fixture.test')).toBe(1)
  })

  it.each(['null', '4', '-1', '03', 'NaN', 'unknown', ''])('fails closed on the stored value %s', invalid => {
    saveConnectionMinimum('alex@xmpp.fixture.test', 3)
    const key = localStorage.key(0)!
    localStorage.setItem(key, invalid)
    expect(() => readConnectionMinimum('alex@xmpp.fixture.test')).toThrow('invalid or unsupported')
    expect(localStorage.getItem(key)).toBe(invalid)
    saveConnectionMinimum('alex@xmpp.fixture.test', 2)
    expect(readConnectionMinimum('alex@xmpp.fixture.test')).toBe(2)
  })

  it('does not silently replace unavailable storage with No minimum', () => {
    const spy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new DOMException('Storage unavailable', 'SecurityError') })
    try { expect(() => readConnectionMinimum('alex@xmpp.fixture.test')).toThrow('Storage unavailable') }
    finally { spy.mockRestore() }
  })

  // FLM-1001's explicit recovery serves new sign-ins: work that began before a change or before its
  // recovery has to be told apart from work that begins afterwards.
  it('moves the account revision when a change starts and when one is recovered from', async () => {
    const started = connectionMinimumRevision('kim@xmpp.fixture.test')
    setMinimumRetirement({ begin: () => Promise.reject(new Error('synthetic-retirement-failure')), end: () => {} })
    const refusal = commitConnectionMinimum('Kim@XMPP.fixture.test', 2)
    const changing = connectionMinimumRevision('kim@xmpp.fixture.test')
    await expect(refusal).rejects.toThrow('synthetic-retirement-failure')
    setMinimumRetirement(undefined)
    expect(changing).not.toBe(started)
    acceptSavedMinimum('kim@xmpp.fixture.test')
    const recovered = connectionMinimumRevision('kim@xmpp.fixture.test')
    expect(recovered).not.toBe(changing)
    // Pressing Connect with nothing refused retires nothing.
    acceptSavedMinimum('kim@xmpp.fixture.test')
    expect(connectionMinimumRevision('kim@xmpp.fixture.test')).toBe(recovered)
    const saving = commitConnectionMinimum('kim@xmpp.fixture.test', 1)
    const during = connectionMinimumRevision('kim@xmpp.fixture.test')
    await saving
    expect(during).not.toBe(recovered)
    expect(connectionMinimumRevision('kim@xmpp.fixture.test')).not.toBe(during)
    expect(connectionMinimumRevision('lee@xmpp.fixture.test')).toBe(0)
  })

  // FLM-1001 separates policy from network failure: reconnection stops on an outcome only the
  // person can change, and keeps retrying through a save that is still running.
  it('names a refused change and an unreadable choice as the person\u2019s to settle', async () => {
    let finish!: () => void
    setMinimumRetirement({ begin: () => new Promise<void>((_, reject) => { finish = () => reject(new Error('synthetic-retirement-failure')) }), end: () => {} })
    const refusal = commitConnectionMinimum('ari@xmpp.fixture.test', 2)
    const thrown = (jid: string): { settled?: unknown, message: string } => {
      try { connectionMinimumForSignIn(jid) } catch (error) { return error as { settled?: unknown, message: string } }
      throw new Error('expected a refusal')
    }
    // Reconnection retries through a save that is still running, so that refusal is not settled.
    const saving = thrown('ari@xmpp.fixture.test')
    expect(saving.message).toContain('being saved')
    expect(saving.settled).not.toBe(true)
    await Promise.resolve()
    finish()
    await expect(refusal).rejects.toThrow('synthetic-retirement-failure')
    setMinimumRetirement(undefined)
    expect(thrown('ari@xmpp.fixture.test')).toMatchObject({ message: expect.stringContaining('not saved'), settled: true })
    localStorage.setItem('fluux:tls-minimum:noa%40xmpp.fixture.test', 'unknown')
    expect(thrown('noa@xmpp.fixture.test')).toMatchObject({ message: expect.stringContaining('invalid or unsupported'), settled: true })
  })
})
