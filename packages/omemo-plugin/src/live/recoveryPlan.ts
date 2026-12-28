// Scheduling only. Identities, encryption and message IDs still use the real RNG.
export function recoveryPlan(seed: number) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Expected a uint32 seed')
  let state = seed
  const pick = (limit: number) => {
    // Mulberry32, including a non-degenerate sequence for seed zero.
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x)
    return ((x ^ (x >>> 14)) >>> 0) % limit
  }
  const count = 8 + pick(17)
  const cut = 1 + pick(count - 3)
  const first = cut + 1 + pick(count - cut - 2)
  const second = first + 1 + pick(count - first - 1)
  const crashFirst = pick(2) === 0
  return {
    protocol: seed % 2 ? 'legacy' as const : 'omemo2' as const,
    count, cut, crashDuringRead: !!pick(2),
    unavailableAfter: [cut, first, second][pick(3)],
    retries: [
      { after: first, fault: crashFirst ? 'crash' : 'disconnect' },
      { after: second, fault: crashFirst ? 'disconnect' : 'crash' },
    ],
  } as const
}
