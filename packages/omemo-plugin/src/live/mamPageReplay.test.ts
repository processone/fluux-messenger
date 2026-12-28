import { expect, it } from 'vitest'
import { MamPageReplay } from './mamPageReplay'

const request = (id: string, before = '', max = 2) =>
  `<iq id="iq-${id}"><query xmlns="urn:xmpp:mam:2" queryid="${id}"><set xmlns="http://jabber.org/protocol/rsm"><max>${max}</max><before>${before}</before></set></query></iq>`
const row = (id: string, n: number) =>
  `<message><result xmlns="urn:xmpp:mam:2" queryid="${id}" id="a${n}"><forwarded xmlns="urn:xmpp:forward:0"><message id="m${n}"/></forwarded></result></message>`
const fin = (id: string) =>
  `<iq id="iq-${id}"><fin xmlns="urn:xmpp:mam:2"><set xmlns="http://jabber.org/protocol/rsm"><first>a1</first><last>a2</last></set></fin></iq>`

it('reverses only the requested page, preserving its original frames and RSM boundaries', () => {
  const replay = new MamPageReplay()
  const sent: string[] = []
  const receive = (frame: string) => replay.intercept(frame, value => sent.push(value))
  replay.request(request('background', '', 50))
  replay.request(request('page'))
  expect(receive(row('page', 1))).toBe(true)
  expect(receive(row('background', 1))).toBe(false)
  expect(receive(fin('background'))).toBe(false)
  expect(receive(row('page', 2))).toBe(true)
  expect(sent).toEqual([])
  expect(receive(fin('page'))).toBe(true)
  expect(sent).toEqual([row('page', 2), row('page', 1), fin('page')])
  expect(replay.pages).toEqual([{ before: '', first: 'a1', last: 'a2', delivered: ['m2', 'm1'], finished: true }])
})

it('interrupts one query before fin and allows a fresh query at the same cursor', () => {
  const replay = new MamPageReplay()
  replay.interruptNext = true
  const sent: string[] = []
  for (const id of ['cut', 'retry']) {
    replay.request(request(id, 'a3'))
    for (const frame of [row(id, 1), row(id, 2), fin(id)]) {
      expect(replay.intercept(frame, value => sent.push(value))).toBe(true)
    }
  }
  expect(sent).toEqual([row('cut', 2), row('retry', 2), row('retry', 1), fin('retry')])
  expect(replay.pages.map(page => [page.before, page.finished])).toEqual([['a3', false], ['a3', true]])
})

const forward = (id: string, after: string) => request(id, '', 100)
  .replace('<set ', '<x xmlns="jabber:x:data"><field var="with"><value>legacy@localhost</value></field></x><set ')
  .replace('<before></before>', `<after>${after}</after>`)

it('limits automatic chat queries without supplying cursors and interrupts only the forward continuation', () => {
  const replay = new MamPageReplay()
  replay.startWalk('interrupt')
  const sent: string[] = []
  const receive = (frame: string) => replay.intercept(frame, value => sent.push(value))
  expect(replay.request(request('background', '', 100))).toBe(request('background', '', 100))
  replay.pageLimit = 1
  const preview = forward('preview', 'a0').replace('<after>a0</after>', '<before/>')
  expect(replay.request(preview)).toBe(preview.replace('<max>100</max>', '<max>1</max>'))
  expect(receive(fin('preview'))).toBe(true)
  expect(sent.splice(0)).toEqual([fin('preview')])
  replay.pageLimit = 2
  for (const [id, after] of [['one', 'a0'], ['two', 'a2'], ['retry', 'a2']]) {
    const frame = forward(id, after)
    expect(replay.request(frame)).toBe(frame.replace('<max>100</max>', '<max>2</max>'))
    receive(row(id, 1))
    receive(row(id, 2))
    receive(fin(id))
  }
  expect(replay.interruptedQuery).toBe('two')
  expect(sent).toEqual([row('one', 2), row('one', 1), fin('one'), row('two', 2), row('retry', 2), row('retry', 1), fin('retry')])
})

it('rearms the interruption on a fresh walk without consuming direct live traffic', () => {
  const replay = new MamPageReplay()
  const sent: string[] = []
  const receive = (frame: string) => replay.intercept(frame, value => sent.push(value))
  for (const round of ['first', 'second']) {
    replay.startWalk('interrupt')
    for (const after of ['a0', 'a2']) {
      const id = round + after
      replay.request(forward(id, after))
      receive(row(id, 1))
      expect(receive('<message id="live"><encrypted/></message>')).toBe(false)
      receive(row(id, 2))
      receive(fin(id))
    }
    expect(replay.interruptedQuery).toBe(round + 'a2')
  }
  expect(replay.pages.map(page => page.finished)).toEqual([true, false, true, false])
})

it('preserves the acknowledged prefix and accepts the missing suffix only after SM resumes', () => {
  const replay = new MamPageReplay()
  replay.startWalk('resume')
  const sent: string[] = []
  const receive = (frame: string) => replay.intercept(frame, value => sent.push(value))
  replay.request(forward('one', 'a0'))
  for (const frame of [row('one', 1), row('one', 2), fin('one')]) receive(frame)
  replay.request(forward('two', 'a2'))
  receive(row('two', 3))
  expect(replay.interruptedQuery).toBe('two')
  const prefix = [row('one', 1), row('one', 2), fin('one'), row('two', 3)]
  expect(sent).toEqual(prefix)
  expect(receive(row('two', 4))).toBe(true)
  expect(receive(fin('two'))).toBe(true)
  expect(receive('<presence/>')).toBe(true)
  expect(sent).toEqual(prefix)
  replay.resumeDelivery()
  expect(sent).toEqual(prefix)
  receive(row('two', 4))
  receive(fin('two'))
  expect(sent).toEqual([...prefix, row('two', 4), fin('two')])
  expect(replay.pages.map(page => page.delivered)).toEqual([['m1', 'm2'], ['m3', 'm4']])
})
