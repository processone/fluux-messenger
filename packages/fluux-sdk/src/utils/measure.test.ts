import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { measured, measuredAsync, timedActivation, setMeasurementEnabled, setSlowStageSink } from './measure'

beforeEach(() => {
  performance.clearMarks()
  performance.clearMeasures()
  setMeasurementEnabled(false)
})

afterEach(() => {
  setMeasurementEnabled(false)
  setSlowStageSink(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const names = () => performance.getEntriesByType('measure').map((e) => e.name)

describe('measured', () => {
  it('costs nothing and emits nothing while disabled with no slow-stage sink', () => {
    // The SDK ships to consumers who never enable this. A mark per persistence write
    // would grow the performance buffer for the life of their process.
    expect(measured('persist', () => 42)).toBe(42)
    expect(names()).toEqual([])
    expect(performance.getEntriesByType('mark')).toEqual([])
  })

  it('emits one measure under a namespaced name when enabled', () => {
    setMeasurementEnabled(true)
    expect(measured('persist', () => 42)).toBe(42)
    expect(names()).toEqual(['fluux:persist'])
  })

  it('returns the value through unchanged, so a call site can wrap in place', () => {
    setMeasurementEnabled(true)
    const value = { rows: 3 }
    expect(measured('merge', () => value)).toBe(value)
  })

  it('measures a throwing operation and lets the error through', () => {
    // A persistence write that throws is exactly the slow case worth seeing, and
    // swallowing the error here would change store behaviour to serve a diagnostic.
    setMeasurementEnabled(true)
    expect(() => measured('persist', () => { throw new Error('quota') })).toThrow('quota')
    expect(names()).toEqual(['fluux:persist'])
  })

  it('leaves no marks behind, so the buffer cannot grow without bound', () => {
    setMeasurementEnabled(true)
    for (let i = 0; i < 5; i++) measured('persist', () => i)
    expect(performance.getEntriesByType('mark')).toEqual([])
  })

  it('survives a host with no performance API rather than breaking the store', () => {
    setMeasurementEnabled(true)
    const real = globalThis.performance
    // @ts-expect-error deliberately removing the global
    delete globalThis.performance
    try {
      expect(measured('persist', () => 7)).toBe(7)
    } finally {
      globalThis.performance = real
    }
  })

  it('preserves operation outcomes when User Timing methods throw', () => {
    setMeasurementEnabled(true)
    const real = globalThis.performance
    globalThis.performance = {
      mark: () => { throw new Error('mark unavailable') },
      measure: () => { throw new Error('measure unavailable') },
      clearMarks: () => { throw new Error('clear unavailable') },
    } as unknown as Performance
    const value = { rows: 3 }
    const operationError = new Error('operation failed')
    let calls = 0
    try {
      expect(measured('persist', () => {
        calls++
        return value
      })).toBe(value)
      let thrown: unknown
      try {
        measured('persist', () => {
          calls++
          throw operationError
        })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBe(operationError)
      expect(calls).toBe(2)
    } finally {
      globalThis.performance = real
    }
  })
})

describe('a failed mark must not borrow another invocation timing', () => {
  it('emits no measure when its own start mark could not be made', () => {
    // The dangerous shape: an earlier invocation's `clearMarks` failed and left a
    // mark behind, and this one's `mark` fails too. Measuring anyway silently
    // times from the LEAKED mark and reports a duration belonging to neither
    // operation — a diagnostic that lies is worse than one that is absent.
    setMeasurementEnabled(true)
    performance.mark('fluux:persist:start') // the leaked mark
    const realMark = performance.mark.bind(performance)
    performance.mark = () => {
      throw new Error('marks unavailable')
    }
    try {
      expect(measured('persist', () => 'value')).toBe('value')
    } finally {
      performance.mark = realMark
    }

    expect(names()).toEqual([])
  })

  it('still runs the operation and returns its value when marking fails', () => {
    setMeasurementEnabled(true)
    const realMark = performance.mark.bind(performance)
    performance.mark = () => {
      throw new Error('marks unavailable')
    }
    let ran = false
    try {
      const out = measured('persist', () => {
        ran = true
        return 7
      })
      expect(out).toBe(7)
    } finally {
      performance.mark = realMark
    }
    expect(ran).toBe(true)
  })

  it('still lets the operation error through when marking fails', () => {
    // The contract this module states: a diagnostic must never be the reason a
    // store write fails, and never substitute its own outcome for the real one.
    setMeasurementEnabled(true)
    const realMark = performance.mark.bind(performance)
    performance.mark = () => {
      throw new Error('marks unavailable')
    }
    try {
      expect(() => measured('persist', () => { throw new Error('quota') })).toThrow('quota')
    } finally {
      performance.mark = realMark
    }
  })
})

describe('slow-stage sink (always-on [SlowStage] source, FLM-1041 part 2)', () => {
  it('keeps the real result and rejection when the clock throws', async () => {
    vi.spyOn(performance, 'now').mockImplementation(() => { throw new Error('clock') })
    const seen: string[] = []
    setSlowStageSink((name) => seen.push(name), 0)
    expect(measured('persist', () => 5)).toBe(5)
    await expect(measuredAsync('cacheLoad:chat', () => Promise.resolve('rows'))).resolves.toBe('rows')
    await expect(measuredAsync('cacheLoad:chat', () => Promise.reject(new Error('quota')))).rejects.toThrow('quota')
    setMeasurementEnabled(true)
    expect(measured('persist', () => 6)).toBe(6)
    expect(seen).toEqual([])
  })

  it('reports a 150 ms synchronous span and ignores a 40 ms one, without touching the performance buffer', () => {
    vi.useFakeTimers()
    const seen: Array<[string, number]> = []
    setSlowStageSink((name, ms) => seen.push([name, ms]))
    measured('persist', () => vi.advanceTimersByTime(40))
    measured('mergeArchive', () => vi.advanceTimersByTime(150))
    expect(seen).toEqual([['mergeArchive', 150]])
    expect(performance.getEntriesByType('mark')).toEqual([])
    expect(names()).toEqual([])
  })

  it('reports the span once when measurement and the sink are both on', () => {
    // Clock reads: start of the span, then the end of the slow-stage check.
    vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1120)
    const seen: string[] = []
    setMeasurementEnabled(true)
    setSlowStageSink((name) => seen.push(name))
    measured('persist', () => 1)
    expect(seen).toEqual(['persist'])
    expect(names()).toEqual(['fluux:persist'])
  })

  it('reports a throwing slow operation and lets the error through', () => {
    vi.useFakeTimers()
    const seen: string[] = []
    setSlowStageSink((name) => seen.push(name))
    expect(() => measured('persist', () => { vi.advanceTimersByTime(300); throw new Error('quota') })).toThrow('quota')
    expect(seen).toEqual(['persist'])
  })

  it('times an async wait from call to settle', async () => {
    vi.useFakeTimers()
    const seen: Array<[string, number]> = []
    setSlowStageSink((name, ms) => seen.push([name, ms]))
    const pending = measuredAsync('cacheLoad:chat', () => new Promise<string>((resolve) => setTimeout(() => resolve('rows'), 250)))
    await vi.advanceTimersByTimeAsync(250)
    await expect(pending).resolves.toBe('rows')
    expect(seen).toEqual([['cacheLoad:chat', 250]])
  })

  it('times opening a room but not closing it', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    setSlowStageSink((name) => seen.push(name))
    const open = timedActivation('roomOpen:room', () => new Promise<void>((resolve) => setTimeout(resolve, 200)))
    const opened = open('room@conference.example.org')
    await vi.advanceTimersByTimeAsync(200)
    await opened
    const closed = open(null)
    await vi.advanceTimersByTimeAsync(200)
    await closed
    expect(seen).toEqual(['roomOpen:room'])
  })

  it('a throwing sink never changes the timed result', () => {
    vi.useFakeTimers()
    setSlowStageSink(() => { throw new Error('sink') })
    expect(measured('persist', () => { vi.advanceTimersByTime(200); return 5 })).toBe(5)
  })

  it('does nothing once the sink is removed', () => {
    vi.useFakeTimers()
    const seen: string[] = []
    setSlowStageSink((name) => seen.push(name))
    setSlowStageSink(null)
    measured('persist', () => vi.advanceTimersByTime(500))
    expect(seen).toEqual([])
  })
})
