import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readConnectionMinimum, saveConnectionMinimum } from './connectionMinimum'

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
})
