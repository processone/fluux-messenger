import { describe, expect, it, vi } from 'vitest'
import { parse } from 'ltx'
import type { Element } from '@xmpp/client'
import { MUC } from './MUC'
import { selectClaimants } from '../stanzaRouting'
import type { MAM } from './MAM'
import type { ModuleDependencies } from './BaseModule'
import { createMockRoom, createMockStores } from '../test-utils'
import { NS_DISCO_INFO, NS_MUC_ADMIN, NS_MUC_USER } from '../namespaces'

const room = 'team@conference.example.org'
const features = ['muc_hidden', 'muc_membersonly', 'muc_nonanonymous']
const result = (ns: string, content: string, from = room) =>
  parse(`<iq type="result" from="${from}"><query xmlns="${ns}">${content}</query></iq>`)
const disco = (flags = features) => result(NS_DISCO_INFO, flags.map(flag => `<feature var="${flag}"/>`).join(''))
const list = (role: string, ...jids: string[]) =>
  result(NS_MUC_ADMIN, jids.map(jid => `<item affiliation="${role}" jid="${jid}"/>`).join(''))

function setup() {
  const stores = createMockStores()
  const joined = createMockRoom(room, { joined: true, isJoining: false })
  stores.room.getRoom.mockReturnValue(joined)
  const session = { account: 'me@example.org/mobile', connection: {} }
  const emitSDK = vi.fn()
  const answers: Record<string, Element> = {
    member: list('member', 'me@example.org', 'offline@example.org/one', 'offline@example.org/two'),
    admin: list('admin'),
    owner: list('owner', 'owner@example.org'),
  }
  const sendIQ = vi.fn(async (iq: Element) => {
    const role = iq.getChild('query', NS_MUC_ADMIN)?.getChild('item')?.attrs.affiliation
    return role ? answers[role] : disco()
  })
  const muc = new MUC({
    stores, sendIQ, emitSDK, emit: vi.fn(), sendStanza: vi.fn(),
    getCurrentJid: () => session.account, getXmpp: () => session.connection,
  } as unknown as ModuleDependencies, {} as MAM)
  return { muc, session, sendIQ, emitSDK, answers, joined }
}

describe('OMEMO room recipients', () => {
  it('requires all three room features before requesting any affiliations', async () => {
    const { muc, sendIQ } = setup()
    sendIQ.mockResolvedValueOnce(disco(['muc_nonanonymous', 'muc_membersonly']))
    expect(await muc.resolveOmemoRecipients(room)).toEqual({ status: 'blocked', reason: 'ineligible' })
    expect(sendIQ).toHaveBeenCalledTimes(1)
  })

  it('includes offline members and self once, accepts an empty tier and refreshes for every send', async () => {
    const { muc, answers, emitSDK } = setup()
    const first = await muc.resolveOmemoRecipients(room)
    expect(first.status).toBe('ready')
    if (first.status !== 'ready') return
    expect(first.jids).toEqual(['me@example.org', 'offline@example.org', 'owner@example.org'])
    expect(Object.isFrozen(first.jids)).toBe(true)
    expect(first.isCurrent()).toBe(true)
    answers.member = list('member', 'me@example.org')
    answers.admin = list('admin', 'new@example.org')
    expect(await muc.resolveOmemoRecipients(room)).toMatchObject({
      status: 'ready', jids: ['me@example.org', 'new@example.org', 'owner@example.org'],
    })
    expect(first.isCurrent()).toBe(false)
    expect(emitSDK).toHaveBeenCalledWith('room:omemo-recipients', { roomJid: room, status: 'pending' })
    expect(emitSDK).toHaveBeenLastCalledWith('room:omemo-recipients', { roomJid: room, status: 'ready', count: 3 })
  })

  it('does not expose partial recipients when the owner list is forbidden', async () => {
    const { muc, sendIQ, emitSDK } = setup()
    sendIQ.mockResolvedValueOnce(disco()).mockResolvedValueOnce(list('member', 'me@example.org'))
      .mockResolvedValueOnce(list('admin')).mockRejectedValueOnce({ condition: 'forbidden' })
    expect(await muc.resolveOmemoRecipients(room)).toEqual({ status: 'blocked', reason: 'forbidden' })
    expect(emitSDK).toHaveBeenLastCalledWith('room:omemo-recipients', { roomJid: room, status: 'blocked', reason: 'forbidden' })
  })

  it('rejects a response from another room', async () => {
    const { muc, answers } = setup()
    answers.admin = result(NS_MUC_ADMIN, '', 'other@conference.example.org')
    expect(await muc.resolveOmemoRecipients(room)).toMatchObject({ status: 'blocked', reason: 'invalid-response' })
  })

  it('rejects a malformed member instead of dropping it', async () => {
    const { muc, answers } = setup()
    answers.admin = list('admin', 'unknown')
    expect(await muc.resolveOmemoRecipients(room)).toMatchObject({ status: 'blocked', reason: 'invalid-response' })
  })

  it('requires our own affiliation', async () => {
    const { muc, answers } = setup()
    answers.member = list('member', 'other@example.org')
    expect(await muc.resolveOmemoRecipients(room)).toEqual({ status: 'blocked', reason: 'not-affiliated' })
  })

  it('discards late results from a previous connection', async () => {
    const { muc, session, emitSDK } = setup()
    const pending = muc.resolveOmemoRecipients(room)
    session.connection = {}
    expect(await pending).toEqual({ status: 'blocked', reason: 'stale' })
    expect(emitSDK).not.toHaveBeenCalledWith('room:omemo-recipients', expect.objectContaining({ status: 'ready' }))
  })

  it('revokes a snapshot after a ban', async () => {
    const { muc } = setup()
    const snapshot = await muc.resolveOmemoRecipients(room)
    expect(snapshot.status).toBe('ready')
    muc.handle(parse(`<presence type="unavailable" from="${room}/member"><x xmlns="${NS_MUC_USER}"><item affiliation="outcast"/><status code="301"/></x></presence>`))
    if (snapshot.status === 'ready') expect(snapshot.isCurrent()).toBe(false)
  })

  it('revokes a snapshot on a configuration change', async () => {
    const { muc } = setup()
    const snapshot = await muc.resolveOmemoRecipients(room)
    expect(snapshot.status).toBe('ready')
    muc.handle(parse(`<message type="groupchat" from="${room}"><x xmlns="${NS_MUC_USER}"><status code="104"/></x></message>`))
    if (snapshot.status === 'ready') expect(snapshot.isCurrent()).toBe(false)
  })

  it('routes an untyped offline affiliation change before the next send', async () => {
    const { muc } = setup()
    const snapshot = await muc.resolveOmemoRecipients(room)
    expect(snapshot.status).toBe('ready')
    const change = parse(`<message from="${room}"><x xmlns="${NS_MUC_USER}"><item jid="offline@example.org" affiliation="none"/></x></message>`)
    for (const handler of selectClaimants(change, [muc])) handler.handle(change)
    if (snapshot.status === 'ready') expect(snapshot.isCurrent()).toBe(false)
  })

  it('does not resolve while a local revocation is in progress', async () => {
    const { muc, sendIQ } = setup()
    let release!: (response: Element) => void
    sendIQ.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const update = muc.setAffiliation(room, 'offline@example.org', 'none')
    const pending = await muc.resolveOmemoRecipients(room)
    release(result(NS_MUC_ADMIN, ''))
    await update
    expect(pending.status).toBe('blocked')
  })

  it('never carries room evidence across accounts', async () => {
    const { muc, session } = setup()
    const snapshot = await muc.resolveOmemoRecipients(room)
    expect(snapshot.status).toBe('ready')
    session.account = 'other@example.org/mobile'
    if (snapshot.status === 'ready') expect(snapshot.isCurrent()).toBe(false)
  })

  it('blocks malformed query results even for an otherwise empty tier', async () => {
    const { muc, answers } = setup()
    answers.admin = parse(`<iq type="result" from="${room}"/>`)
    expect(await muc.resolveOmemoRecipients(room)).toEqual({ status: 'blocked', reason: 'invalid-response' })
  })

  it('blocks a successful but incomplete list that omits a known affiliated occupant', async () => {
    const { muc, joined } = setup()
    joined.occupants.set('bob', { nick: 'bob', jid: 'bob@example.org/desk', affiliation: 'admin', role: 'moderator' })
    expect(await muc.resolveOmemoRecipients(room)).toEqual({ status: 'blocked', reason: 'incomplete' })
  })

  it('keeps an equivalent presence update from cancelling an encrypted send', async () => {
    const { muc, joined } = setup()
    joined.occupants.set('boss', { nick: 'boss', jid: 'owner@example.org/desk', affiliation: 'owner', role: 'moderator' })
    const snapshot = await muc.resolveOmemoRecipients(room)
    expect(snapshot.status).toBe('ready')
    muc.handle(parse(`<presence from="${room}/boss"><show>away</show><x xmlns="${NS_MUC_USER}"><item jid="owner@example.org/desk" affiliation="owner" role="moderator"/></x></presence>`))
    if (snapshot.status === 'ready') expect(snapshot.isCurrent()).toBe(true)
  })
})
