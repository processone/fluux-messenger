import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { consoleStore } from './consoleStore'

describe('consoleStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    consoleStore.getState().clearEntries()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // Connection diagnostics may be shared, but raw stanza inspection is unchanged.
  it('stores only WebSocket origins in diagnostic text without rewriting stanzas', () => {
    const stanza = '<message from="alex@example.com"><body>See wss://edge.example/tenant?access=fixture</body></message>'
    const store = consoleStore.getState()
    store.addEvent(
      'Retry via ws://127.0.0.1:41208 refused: "wss://svc:fixture-password@[2001:db8::8]:5443/tenant private-path?access=fixture#route"',
      'error'
    )
    store.addEvent('Proxy closed: ws://127.0.0.1:41208/?fluux-listener=fixture', 'connection')
    store.addEvent('Invalid address: wss://user:fixture@[bad/tenant?key=fixture', 'error')
    store.addEvent('Invalid address: wss://\t/private-path?key=fixture', 'error')
    store.addEvent('Close reason: wss://edge.example\t/tenant?access=fixture', 'error')
    store.addEvent(`SM stanza lost (resume rejected): ${stanza}`, 'sm')
    store.addPacket('incoming', stanza)
    vi.advanceTimersByTime(100)

    expect(consoleStore.getState().entries.map(({ type, content }) => [type, content])).toEqual([
      ['event', 'Retry via ws://127.0.0.1:41208 refused: "wss://[2001:db8::8]:5443'],
      ['event', 'Proxy closed: ws://127.0.0.1:41208'],
      ['event', 'Invalid address: WebSocket URL'],
      ['event', 'Invalid address: WebSocket URL'],
      ['event', 'Close reason: wss://edge.example'],
      ['event', `SM stanza lost (resume rejected): ${stanza}`],
      ['incoming', stanza],
    ])
  })

  it("accepts and stores the 'e2ee' event category", () => {
    consoleStore.getState().addEvent('[E2EE] decrypt failed for example.com', 'e2ee')
    // Entries are batched and flushed after BATCH_INTERVAL_MS (100ms).
    vi.advanceTimersByTime(100)
    const entries = consoleStore.getState().entries
    const last = entries[entries.length - 1]
    expect(last.type).toBe('event')
    expect(last.eventCategory).toBe('e2ee')
    expect(last.content).toBe('[E2EE] decrypt failed for example.com')
  })
})
