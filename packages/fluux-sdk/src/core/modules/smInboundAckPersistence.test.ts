import { afterEach, describe, expect, it } from 'vitest'
import { sessionStorageAdapter } from '../../utils/sessionStorageAdapter'
import { SmPersistence } from './smPersistence'

const account = 'alice@example.com'
const session = 'sm-old'
const room = { jid: 'trains@conference.example.com', nickname: 'alice' }
const createPersistence = () => new SmPersistence({
  storageAdapter: sessionStorageAdapter,
  getJoinedRooms: () => [room],
  console: { addEvent: () => {} },
})

// FLM-1236: the checkpoint belongs to a single resumable stream and cannot rewind
// the existing unload snapshot or replace metadata needed to rejoin rooms.
describe('restoring an inbound acknowledgement checkpoint', () => {
  afterEach(() => sessionStorage.clear())

  it('does not apply an old stream count to a newly enabled session', async () => {
    const persistence = createPersistence()
    persistence.beginSession(session, 0, 300)
    persistence.checkpointInboundAck(account, session, 14)
    persistence.beginSession('sm-new', 0, 300)
    await persistence.persist(account, 'web')

    const restored = await createPersistence().load(account)
    expect(restored.smState).toMatchObject({ id: 'sm-new', inbound: 0 })
  })

  it.each(['clearSessionState', 'clearAll'] as const)('removes the checkpoint along with the snapshot via %s', async (clear) => {
    const persistence = createPersistence()
    persistence.beginSession(session, 0, 300)
    await persistence.persist(account, 'web')
    persistence.checkpointInboundAck(account, session, 14)

    await sessionStorageAdapter[clear]!(account)

    expect(sessionStorage.length).toBe(0)
  })

  it('keeps a later unload count and its joined rooms', async () => {
    const persistence = createPersistence()
    persistence.beginSession(session, 0, 300)
    persistence.checkpointInboundAck(account, session, 14)
    persistence.getState({ streamManagement: { id: session, inbound: 16 } })
    persistence.persistNow(account, 'web')

    const restored = await createPersistence().load(account)
    expect(restored.smState).toMatchObject({ id: session, inbound: 16 })
    expect(restored.joinedRooms).toEqual([room])
  })
})
