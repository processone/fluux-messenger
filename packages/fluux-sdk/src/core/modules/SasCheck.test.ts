import { describe, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { SasCheck } from './SasCheck'
import { NS_SAS_MCA } from '../namespaces'
import type { ModuleDependencies } from './BaseModule'

// Source: FLM-2145's plan, "routing without ambiguous claims": the moves never reach the chat path.

const sid = '0123456789abcdef0123456789abcdef'

function setup(withManager = true) {
  const receiveSasStanza = vi.fn(() => true)
  const deps = { getE2EEManager: () => (withManager ? { receiveSasStanza } : null) } as unknown as ModuleDependencies
  return { module: new SasCheck(deps), receiveSasStanza }
}

const move = (from?: string) =>
  xml('message', { type: 'headline', ...(from && { from }) }, xml('sas-mca', { xmlns: NS_SAS_MCA, type: 'cancel', sid }))

describe('SasCheck', () => {
  it('consumes a move and hands it to the manager with the sender\'s full address', () => {
    const { module, receiveSasStanza } = setup()
    expect(module.handle(move('bob@example.com/laptop'))).toBe(true)
    expect(receiveSasStanza).toHaveBeenCalledTimes(1)
    expect(receiveSasStanza).toHaveBeenCalledWith('bob@example.com/laptop', expect.objectContaining({ name: 'message' }))
  })

  it('consumes a move from a bare address without handing it on, since no device could be answered', () => {
    const { module, receiveSasStanza } = setup()
    expect(module.handle(move('bob@example.com'))).toBe(true)
    expect(receiveSasStanza).not.toHaveBeenCalled()
  })

  it('consumes a move while no E2EE manager exists', () => {
    const { module } = setup(false)
    expect(module.handle(move('bob@example.com/laptop'))).toBe(true)
  })

  it.each(['chat', 'normal', 'error', 'groupchat'])('leaves a %s message that carries the element to the chat path', (type) => {
    const { module, receiveSasStanza } = setup()
    const stanza = xml('message', { type, from: 'bob@example.com/laptop' }, xml('sas-mca', { xmlns: NS_SAS_MCA, type: 'cancel', sid }), xml('body', {}, 'hi'))
    expect(module.handle(stanza)).toBe(false)
    expect(receiveSasStanza).not.toHaveBeenCalled()
  })

  it('leaves ordinary messages to the chat path', () => {
    const { module, receiveSasStanza } = setup()
    expect(module.handle(xml('message', { type: 'chat', from: 'bob@example.com/laptop' }, xml('body', {}, 'hi')))).toBe(false)
    expect(receiveSasStanza).not.toHaveBeenCalled()
  })
})
