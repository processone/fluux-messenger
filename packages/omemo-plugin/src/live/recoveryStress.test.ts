import { expect, it } from 'vitest'
import { recoveryPlan } from './recoveryPlan'

it('replays each seed and leaves a nonempty prefix and suffix at every interruption', () => {
  const schedules = new Set<string>()
  for (let seed = 0; seed < 256; seed++) {
    const plan = recoveryPlan(seed)
    expect(recoveryPlan(seed)).toEqual(plan)
    const [first, second] = plan.retries
    expect(plan.cut).toBeGreaterThan(0)
    expect(first.after).toBeGreaterThan(plan.cut)
    expect(second.after).toBeGreaterThan(first.after)
    expect(second.after).toBeLessThan(plan.count)
    expect(first.fault).not.toBe(second.fault)
    expect([plan.cut, first.after, second.after]).toContain(plan.unavailableAfter)
    schedules.add(JSON.stringify(plan))
  }
  expect(schedules.size).toBeGreaterThan(200)
})

it.each([-1, 0x100000000, NaN, 1.5])('rejects invalid replay seed %s', seed => {
  expect(() => recoveryPlan(seed)).toThrow('seed')
})
