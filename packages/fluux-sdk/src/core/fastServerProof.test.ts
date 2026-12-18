import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { xml, type Client, type Element, type FastAuthArgs, type FastModule } from '@xmpp/client'
import {
  afterFastProof,
  FastExchangeEndedError,
  FastTokenFailureError,
  refuseUnverifiedSignIn,
  requireFastServerProof,
  retireFastExchange,
} from './fastServerProof'

const SASL2 = 'urn:xmpp:sasl:2'

function exchangeFixture(verify: () => Promise<void> = async () => {}, serverReply?: Element) {
  const delivered: Element[] = []
  const wire = Object.assign(new EventEmitter(), { _onElement: (element: Element) => { delivered.push(element) } })
  const entity = wire as unknown as Client & typeof wire
  let token: string | null = 'original-token'
  const fast = {
    auth: async (args: FastAuthArgs) => {
      try {
        await args.authenticate({ ...args, streamFeatures: [], saslFactory: { create: () => ({ final: verify }) } })
        return true
      } catch (error) {
        args.entity.emit('error', error)
        return false
      }
    },
    deleteToken: async () => { token = null; return true },
  } as unknown as FastModule
  requireFastServerProof(entity, fast)
  const reply = serverReply ?? xml('success', { xmlns: SASL2 }, xml('additional-data', {}, 'AA=='))
  return {
    entity, reply, delivered,
    get token() { return token },
    authenticate: (run: (finish: () => Promise<void>) => Promise<void>) => fast.auth({
      entity,
      authenticate: async args => {
        entity.emit('send', xml('authenticate', { xmlns: SASL2 }))
        entity._onElement(reply)
        const mechanism = args.saslFactory.create(['HT-SHA-256-NONE']) as { final(data: string): Promise<void> }
        await run(() => mechanism.final('AA=='))
      },
    } as FastAuthArgs),
  }
}

describe('FAST exchange transitions', () => {
  it.each(['before-verification', 'pending-valid-proof', 'pending-invalid-proof'] as const)('keeps the token when a late sign-in callback refuses an already retired exchange (%s)', async when => {
    let acceptProof!: () => void
    let rejectProof!: (error: Error) => void
    const proof = new Promise<void>((resolve, reject) => { acceptProof = resolve; rejectProof = reject })
    const fixture = exchangeFixture(() => proof)
    let applied = false
    const authenticating = fixture.authenticate(async finish => {
      afterFastProof(fixture.entity, fixture.reply, () => { applied = true })
      const checking = when === 'before-verification' ? null : finish()
      retireFastExchange(fixture.entity)
      expect(refuseUnverifiedSignIn(fixture.entity)).toBe(true)
      fixture.entity._onElement(xml('message', { id: 'late-message' }))
      if (when === 'pending-invalid-proof') rejectProof(new Error('Invalid responder proof'))
      else acceptProof()
      await (checking ?? finish())
    })
    await expect(authenticating).rejects.toBeInstanceOf(FastExchangeEndedError)
    expect(fixture.token).toBe('original-token')
    expect(applied).toBe(false)
    expect(fixture.delivered).toEqual([fixture.reply])
  })

  it('stops remaining callbacks and inline application when a verified callback retires the exchange', async () => {
    const fixture = exchangeFixture()
    let nextCallback = false
    let inlineApplied = false
    const authenticating = fixture.authenticate(async finish => {
      afterFastProof(fixture.entity, fixture.reply, () => { retireFastExchange(fixture.entity) })
      afterFastProof(fixture.entity, fixture.reply, () => { nextCallback = true })
      await finish()
      inlineApplied = true
    })
    await expect(authenticating).rejects.toBeInstanceOf(FastExchangeEndedError)
    expect(fixture.token).toBe('original-token')
    expect(nextCallback).toBe(false)
    expect(inlineApplied).toBe(false)
  })

  it('keeps a temporary server failure and its token when a late sign-in callback arrives before the failure is handled', async () => {
    const reply = xml('failure', { xmlns: SASL2 },
      xml('temporary-auth-failure', { xmlns: 'urn:ietf:params:xml:ns:xmpp-sasl' }))
    const fixture = exchangeFixture(undefined, reply)
    const authenticating = fixture.authenticate(async () => {
      expect(refuseUnverifiedSignIn(fixture.entity)).toBe(true)
      throw new Error('temporary-auth-failure')
    })
    await expect(authenticating).rejects.toBeInstanceOf(FastTokenFailureError)
    await expect(authenticating).rejects.toMatchObject({ condition: 'temporary-auth-failure', tokenRemoved: false })
    expect(fixture.token).toBe('original-token')
  })

})
