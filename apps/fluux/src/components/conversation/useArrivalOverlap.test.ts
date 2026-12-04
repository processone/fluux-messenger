import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as telemetry from './scrollGestureTelemetry'
import { useArrivalOverlap } from './useArrivalOverlap'

// Intent: FLM-1041 part 2, a [ScrollGesture] line says whether a message arrived during the gesture.
describe('useArrivalOverlap', () => {
  const noted = vi.spyOn(telemetry, 'noteScrollOverlap')
  beforeEach(() => noted.mockClear())

  const open = () => renderHook(({ id, version }) => useArrivalOverlap(id, version), {
    initialProps: { id: 'emma@example.org', version: 4 },
  })

  it('marks an arrival when the conversation ingress token advances', () => {
    const view = open()
    view.rerender({ id: 'emma@example.org', version: 4 })
    expect(noted).not.toHaveBeenCalled()
    view.rerender({ id: 'emma@example.org', version: 9 })
    expect(noted.mock.calls).toEqual([['arrival']])
  })

  it('does not count switching to a conversation with a later token', () => {
    const view = open()
    view.rerender({ id: 'team@conference.example.org', version: 12 })
    expect(noted).not.toHaveBeenCalled()
  })
})
