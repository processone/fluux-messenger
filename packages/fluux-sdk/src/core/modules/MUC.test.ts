/**
 * MUC Module Tests
 *
 * Tests for XEP-0045 Multi-User Chat functionality,
 * including XEP-0402 bookmark parsing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MAM } from './MAM'
import { MUC } from './MUC'
import {
  createMockElement,
  createMockRoom,
  createMockStores,
  createMockPresenceReader,
} from '../test-utils'
import type { ModuleDependencies } from './BaseModule'
import type { Room } from '../types/room'
import { RoomJoinError } from '../errors'
import { setStorageScopeJid } from '../../utils/storageScope'
import { parse } from 'ltx'

describe('MUC Module', () => {
  let muc: MUC
  let mockStores: ReturnType<typeof createMockStores>
  let mockSendIQ: ReturnType<typeof vi.fn>
  let mockSendStanza: ReturnType<typeof vi.fn>
  let mockEmit: ReturnType<typeof vi.fn>
  let mockEmitSDK: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mockStores = createMockStores()
    mockSendIQ = vi.fn()
    mockSendStanza = vi.fn()
    mockEmit = vi.fn()
    mockEmitSDK = vi.fn()

    const deps = {
      stores: mockStores,
      presence: createMockPresenceReader(),
      sendIQ: mockSendIQ,
      sendStanza: mockSendStanza,
      emit: mockEmit,
      emitSDK: mockEmitSDK,
      getCurrentJid: () => 'user@example.com/resource',
      getXmpp: () => connection,
    } as unknown as ModuleDependencies

    muc = new MUC(deps, { forceCatchUpAllRooms: vi.fn() } as unknown as MAM)
  })

  /** The connection Fluux is on. */
  const connection = {}

  /**
   * Answer a bookmark refresh on this connection that returns the room, as the
   * session start does, so a save trusts Fluux's copy of it without reading the
   * stored bookmark first. Forgets the refresh's calls afterwards.
   */
  const refreshBookmarksWith = async (roomJid: string) => {
    mockSendIQ.mockResolvedValueOnce(parse(
      '<iq type="result"><pubsub xmlns="http://jabber.org/protocol/pubsub"><items node="urn:xmpp:bookmarks:1">' +
      `<item id="${roomJid}"><conference xmlns="urn:xmpp:bookmarks:1" name="Room"/></item>` +
      '</items></pubsub></iq>',
    ))
    await muc.fetchBookmarks()
    mockSendIQ.mockClear()
    mockEmitSDK.mockClear()
  }

  describe('fetchBookmarks', () => {
    describe('XEP-0402 format (modern)', () => {
      it('parses bookmarks with conference directly under item', async () => {
        // XEP-0402 format: <item id="room@conference.example.org"><conference xmlns="urn:xmpp:bookmarks:1">...
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'tech@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Tech Room',
                          autojoin: 'true',
                        },
                        children: [
                          { name: 'nick', text: 'mynick' },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(result.allRoomJids).toContain('tech@conference.example.org')
        expect(result.roomsToAutojoin).toHaveLength(1)
        expect(result.roomsToAutojoin[0]).toEqual({
          jid: 'tech@conference.example.org',
          nick: 'mynick',
          password: undefined,
        })

        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            jid: 'tech@conference.example.org',
            name: 'Tech Room',
            nickname: 'mynick',
            isBookmarked: true,
            autojoin: true,
          })
        })
      })

      it('parses multiple bookmarks', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'room1@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Room 1',
                          autojoin: 'true',
                        },
                        children: [{ name: 'nick', text: 'nick1' }],
                      },
                    ],
                  },
                  {
                    name: 'item',
                    attrs: { id: 'room2@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Room 2',
                          autojoin: 'false',
                        },
                        children: [{ name: 'nick', text: 'nick2' }],
                      },
                    ],
                  },
                  {
                    name: 'item',
                    attrs: { id: 'room3@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Room 3',
                          autojoin: 'true',
                        },
                        children: [{ name: 'nick', text: 'nick3' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(result.allRoomJids).toHaveLength(3)
        expect(result.allRoomJids).toContain('room1@conference.example.org')
        expect(result.allRoomJids).toContain('room2@conference.example.org')
        expect(result.allRoomJids).toContain('room3@conference.example.org')

        // Only autojoin rooms should be in roomsToAutojoin
        expect(result.roomsToAutojoin).toHaveLength(2)
        expect(result.roomsToAutojoin.map(r => r.jid)).toContain('room1@conference.example.org')
        expect(result.roomsToAutojoin.map(r => r.jid)).toContain('room3@conference.example.org')
        expect(result.roomsToAutojoin.map(r => r.jid)).not.toContain('room2@conference.example.org')
      })

      it('parses autojoin="1" as true (alternative format)', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'room@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Test Room',
                          autojoin: '1', // Some servers use "1" instead of "true"
                        },
                        children: [{ name: 'nick', text: 'testnick' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(result.roomsToAutojoin).toHaveLength(1)
        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            autojoin: true,
          })
        })
      })

      it('parses password from bookmark', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'private@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Private Room',
                          autojoin: 'true',
                        },
                        children: [
                          { name: 'nick', text: 'mynick' },
                          { name: 'password', text: 'secret123' },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(result.roomsToAutojoin[0].password).toBe('secret123')
        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            password: 'secret123',
          })
        })
      })

      it('parses notifyAll extension from bookmark', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'notify@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Notify Room',
                          autojoin: 'false',
                        },
                        children: [
                          { name: 'nick', text: 'mynick' },
                          {
                            name: 'extensions',
                            children: [
                              {
                                name: 'notify',
                                attrs: { xmlns: 'urn:xmpp:fluux:0' },
                                text: 'all',
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        await muc.fetchBookmarks()

        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            jid: 'notify@conference.example.org',
            notifyAllPersistent: true,
            notifyOffPersistent: false,
          })
        })
      })

      it('parses a none notify extension as Off', async () => {
        const response = createMockElement('iq', { type: 'result' }, [{
          name: 'pubsub', attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
          children: [{ name: 'items', attrs: { node: 'urn:xmpp:bookmarks:1' }, children: [{
            name: 'item', attrs: { id: 'quiet@conference.example.org' },
            children: [{
              name: 'conference', attrs: { xmlns: 'urn:xmpp:bookmarks:1', name: 'Quiet Room', autojoin: 'false' },
              children: [
                { name: 'nick', text: 'mynick' },
                { name: 'extensions', children: [{ name: 'notify', attrs: { xmlns: 'urn:xmpp:fluux:0' }, text: 'none' }] },
              ],
            }],
          }] }],
        }])
        mockSendIQ.mockResolvedValue(response)

        await muc.fetchBookmarks()

        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            jid: 'quiet@conference.example.org',
            notifyAllPersistent: false,
            notifyOffPersistent: true,
          })
        })
      })

      it('uses local part of JID as name when name attribute is missing', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'noname@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          // No name attribute
                          autojoin: 'false',
                        },
                        children: [{ name: 'nick', text: 'mynick' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        await muc.fetchBookmarks()

        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            name: 'noname', // Should use local part of JID
          })
        })
      })

      it('uses default nickname when nick element is missing', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'nonick@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'No Nick Room',
                          autojoin: 'false',
                        },
                        // No nick child
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        await muc.fetchBookmarks()

        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            nickname: 'user', // Default nickname
          })
        })
      })

      it('autojoins a nickless bookmark under the resolved default nick', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'nonick@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'No Nick Room',
                          autojoin: 'true', // autojoin is true but no nick
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        // With no explicit <nick> and no profile nick / JID in the mock store,
        // the resolved default falls back to 'user' — but the room still autojoins
        // so an autojoin bookmark that omits <nick> rejoins on reconnect.
        expect(result.allRoomJids).toContain('nonick@conference.example.org')
        expect(result.roomsToAutojoin).toEqual([
          { jid: 'nonick@conference.example.org', nick: 'user', password: undefined },
        ])
      })

      it('resolves the default nick from the profile username (XEP-0172)', async () => {
        mockStores.connection.getOwnNickname.mockReturnValue('Alice')
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'nonick@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'No Nick Room',
                          autojoin: 'true',
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({ nickname: 'Alice' }),
        })
        expect(result.roomsToAutojoin).toEqual([
          { jid: 'nonick@conference.example.org', nick: 'Alice', password: undefined },
        ])
      })
    })

    describe('empty and error responses', () => {
      it('handles empty bookmark list', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [], // No bookmarks
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(result.allRoomJids).toHaveLength(0)
        expect(result.roomsToAutojoin).toHaveLength(0)
        expect(mockEmitSDK).not.toHaveBeenCalledWith('room:added', expect.anything())
      })

      it('handles missing items element', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            // No items child
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(result.allRoomJids).toHaveLength(0)
        expect(result.roomsToAutojoin).toHaveLength(0)
      })

      it('handles IQ error gracefully', async () => {
        const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        mockSendIQ.mockRejectedValue(new Error('item-not-found'))

        const result = await muc.fetchBookmarks()

        expect(result.allRoomJids).toHaveLength(0)
        expect(result.roomsToAutojoin).toHaveLength(0)
        expect(consoleSpy).toHaveBeenCalledWith('[Fluux]', 'Bookmarks fetch failed: item-not-found')
        consoleSpy.mockRestore()
      })

      it('skips items without conference element', async () => {
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'valid@conference.example.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'Valid Room',
                          autojoin: 'false',
                        },
                        children: [{ name: 'nick', text: 'mynick' }],
                      },
                    ],
                  },
                  {
                    name: 'item',
                    attrs: { id: 'invalid@conference.example.org' },
                    // No conference child - should be skipped
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        expect(result.allRoomJids).toHaveLength(1)
        expect(result.allRoomJids).toContain('valid@conference.example.org')
        expect(result.allRoomJids).not.toContain('invalid@conference.example.org')
      })
    })

    describe('real-world bookmark format (from server logs)', () => {
      it('parses ejabberd bookmark response format', async () => {
        // This test uses the exact format seen in the user's server logs
        const response = createMockElement('iq', { type: 'result' }, [
          {
            name: 'pubsub',
            attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
            children: [
              {
                name: 'items',
                attrs: { node: 'urn:xmpp:bookmarks:1' },
                children: [
                  {
                    name: 'item',
                    attrs: { id: 'operators@muc.xmpp.org' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'operators',
                          autojoin: 'false',
                        },
                        children: [{ name: 'nick', text: 'mremond' }],
                      },
                    ],
                  },
                  {
                    name: 'item',
                    attrs: { id: 'p1-french@conference.process-one.net' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'P1-French',
                          autojoin: 'true',
                        },
                        children: [
                          { name: 'nick', text: 'mickael' },
                          {
                            name: 'extensions',
                            children: [
                              {
                                name: 'notify',
                                attrs: { xmlns: 'urn:xmpp:fluux:0' },
                                text: 'all',
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                  {
                    name: 'item',
                    attrs: { id: 'ejabberd@conference.process-one.net' },
                    children: [
                      {
                        name: 'conference',
                        attrs: {
                          xmlns: 'urn:xmpp:bookmarks:1',
                          name: 'ejabberd',
                          autojoin: 'false',
                        },
                        children: [{ name: 'nick', text: 'Mickaël' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ])

        mockSendIQ.mockResolvedValue(response)

        const result = await muc.fetchBookmarks()

        // Verify all rooms are parsed
        expect(result.allRoomJids).toHaveLength(3)
        expect(result.allRoomJids).toContain('operators@muc.xmpp.org')
        expect(result.allRoomJids).toContain('p1-french@conference.process-one.net')
        expect(result.allRoomJids).toContain('ejabberd@conference.process-one.net')

        // Only p1-french should be in autojoin
        expect(result.roomsToAutojoin).toHaveLength(1)
        expect(result.roomsToAutojoin[0].jid).toBe('p1-french@conference.process-one.net')
        expect(result.roomsToAutojoin[0].nick).toBe('mickael')

        // Verify emitSDK was called with room:added 3 times
        const addedCalls = mockEmitSDK.mock.calls.filter(
          (call) => call[0] === 'room:added'
        )
        expect(addedCalls).toHaveLength(3)

        // Check p1-french has notifyAll enabled
        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            jid: 'p1-french@conference.process-one.net',
            name: 'P1-French',
            nickname: 'mickael',
            autojoin: true,
            notifyAllPersistent: true,
          })
        })

        // Check ejabberd room
        expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
          room: expect.objectContaining({
            jid: 'ejabberd@conference.process-one.net',
            name: 'ejabberd',
            nickname: 'Mickaël',
            autojoin: false,
          })
        })
      })
    })
  })

  describe('setBookmark', () => {
    // No room in the store, so the save first reads the room's bookmark; the
    // server holds none for it.
    beforeEach(() => {
      mockSendIQ.mockImplementation(async (iq: { attrs: { type: string } }) => iq.attrs.type === 'get'
        ? createMockElement('iq', { type: 'result' }, [{
          name: 'pubsub', attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
          children: [{ name: 'items', attrs: { node: 'urn:xmpp:bookmarks:1' }, children: [] }],
        }])
        : createMockElement('iq', { type: 'result' }))
    })

    it('publishes bookmark in XEP-0402 format', async () => {
      await muc.setBookmark('room@conference.example.org', {
        name: 'Test Room',
        nick: 'mynick',
        autojoin: true,
      })

      const sentIq = mockSendIQ.mock.calls[mockSendIQ.mock.calls.length - 1][0]

      // Verify structure
      expect(sentIq.attrs.type).toBe('set')
      expect(sentIq.children[0].name).toBe('pubsub')
      expect(sentIq.children[0].children[0].name).toBe('publish')
      expect(sentIq.children[0].children[0].attrs.node).toBe('urn:xmpp:bookmarks:1')

      // Verify item has room JID as id
      const item = sentIq.children[0].children[0].children[0]
      expect(item.attrs.id).toBe('room@conference.example.org')

      // Verify conference element
      const conference = item.children[0]
      expect(conference.name).toBe('conference')
      expect(conference.attrs.xmlns).toBe('urn:xmpp:bookmarks:1')
      expect(conference.attrs.name).toBe('Test Room')
      expect(conference.attrs.autojoin).toBe('true')
    })

    const publishedNotify = () => {
      const sentIq = mockSendIQ.mock.calls[mockSendIQ.mock.calls.length - 1][0]
      const conference = sentIq.children[0].children[0].children[0].children[0]
      const extensions = conference.children.find((c: any) => c.name === 'extensions')
      return extensions?.children.find((c: any) => c.name === 'notify')
    }

    it('includes the notify extension when the level is all', async () => {
      await muc.setBookmark('room@conference.example.org', {
        name: 'Test Room',
        nick: 'mynick',
        autojoin: false,
        notifyLevel: 'all',
      })

      const notify = publishedNotify()
      expect(notify).toBeDefined()
      expect(notify.attrs.xmlns).toBe('urn:xmpp:fluux:0')
      expect(notify.children[0]).toBe('all')
    })

    it('publishes none when the level is Off', async () => {
      await muc.setBookmark('room@conference.example.org', { name: 'Test Room', nick: 'mynick', notifyLevel: 'none' })

      expect(publishedNotify().children[0]).toBe('none')
      expect(mockEmitSDK).toHaveBeenCalledWith('room:bookmark', {
        roomJid: 'room@conference.example.org',
        bookmark: expect.objectContaining({ notifyLevel: 'none' }),
      })
    })

    it('publishes no notify element for Mentions only', async () => {
      await muc.setBookmark('room@conference.example.org', { name: 'Test Room', nick: 'mynick', notifyLevel: 'mentions' })

      expect(publishedNotify()).toBeUndefined()
    })

    it('updates local store after successful bookmark', async () => {
      await muc.setBookmark('room@conference.example.org', {
        name: 'Test Room',
        nick: 'mynick',
        autojoin: true,
      })

      expect(mockEmitSDK).toHaveBeenCalledWith('room:bookmark', {
        roomJid: 'room@conference.example.org',
        bookmark: expect.objectContaining({
          name: 'Test Room',
          nick: 'mynick',
          autojoin: true,
        })
      })
    })
  })

  // FLM-189: a per-room Off level, saved in the bookmark next to Mentions only
  // (no element) and All messages. Every bookmark write must carry the level
  // the room already has; before, the sidebar autojoin toggle and the edit
  // modal reset a saved "All messages" to Mentions only.
  describe('notification level', () => {
    const ROOM = 'quiet@conference.example.org'
    // A room the bookmark fetch loaded (see refreshBookmarksWith): no extensions from other clients
    const storedRoom = (overrides: Partial<Room> = {}) =>
      createMockRoom(ROOM, { name: 'Quiet', nickname: 'mynick', isBookmarked: true, autojoin: false, bookmarkExtensions: [], ...overrides })
    const notifyOf = (call = 0) => {
      const conference = mockSendIQ.mock.calls[call][0].children[0].children[0].children[0].children[0]
      return conference.children.find((c: { name: string }) => c.name === 'extensions')
        ?.children.find((c: { name: string }) => c.name === 'notify')?.children[0]
    }
    const selfPresence = () =>
      createMockElement('presence', { from: `${ROOM}/mynick` }, [{
        name: 'x',
        attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
        children: [
          { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
          { name: 'status', attrs: { code: '110' } },
        ],
      }])

    beforeEach(async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))
      await refreshBookmarksWith(ROOM)
    })

    it.each([
      ['all', { notifyAllPersistent: true }],
      ['none', { notifyOffPersistent: true }],
    ])('keeps a saved %s level when the caller names none (autojoin toggle, edit modal)', async (level, saved) => {
      mockStores.room.getRoom.mockReturnValue(storedRoom(saved))

      await muc.setBookmark(ROOM, { name: 'Quiet', nick: 'mynick', autojoin: true })

      expect(notifyOf()).toBe(level)
      expect(mockEmitSDK).toHaveBeenCalledWith('room:bookmark', {
        roomJid: ROOM,
        bookmark: expect.objectContaining({ notifyLevel: level }),
      })
    })

    it('writes no notify element for a room saved as Mentions only', async () => {
      mockStores.room.getRoom.mockReturnValue(storedRoom())

      await muc.setBookmark(ROOM, { name: 'Quiet', nick: 'mynick', autojoin: true })

      expect(notifyOf()).toBeUndefined()
    })

    it('lets the caller set a level over the saved one', async () => {
      mockStores.room.getRoom.mockReturnValue(storedRoom({ notifyOffPersistent: true }))

      await muc.setBookmark(ROOM, { name: 'Quiet', nick: 'mynick', notifyLevel: 'mentions' })

      expect(notifyOf()).toBeUndefined()
    })

    it('keeps the saved level when the password learned on join is written', async () => {
      mockStores.room.getRoom.mockReturnValue(storedRoom({ notifyOffPersistent: true }))

      await muc.joinRoom(ROOM, 'mynick', { password: 'correct-horse' })
      muc.handle(selfPresence())

      // joinRoom's disco#info is call 0; the bookmark publish follows it.
      expect(notifyOf(1)).toBe('none')
    })

    describe('setRoomNotifyLevel', () => {
      // The saved fields are what every later bookmark save publishes, so only
      // the bookmark's answer may write them, never the choice itself.
      it('saves Off to the bookmark, and writes the saved level only from the stored bookmark', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom())

        await muc.setRoomNotifyLevel(ROOM, 'none', true)

        expect(notifyOf()).toBe('none')
        expect(mockEmitSDK).toHaveBeenCalledWith('room:bookmark', {
          roomJid: ROOM,
          bookmark: expect.objectContaining({ notifyLevel: 'none' }),
        })
        const updates = mockEmitSDK.mock.calls.filter(([event]) => event === 'room:updated').map(([, payload]) => payload.updates)
        // The choice shows at once, as a session choice while the bookmark is saved
        expect(updates[0]).toEqual({ notifyAll: false, notifyOff: true })
        expect(updates.filter((u) => 'notifyAllPersistent' in u || 'notifyOffPersistent' in u)).toEqual([])
      })

      it('holds Off for the session without publishing when not persistent', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom())

        await muc.setRoomNotifyLevel(ROOM, 'none', false)

        expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
          roomJid: ROOM,
          updates: { notifyAll: false, notifyOff: true },
        })
        expect(mockSendIQ).not.toHaveBeenCalled()
      })

      it('holds the level for the session, not as a saved one, when the room has no bookmark', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom({ isBookmarked: false }))

        await muc.setRoomNotifyLevel(ROOM, 'none', true)

        expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
          roomJid: ROOM,
          updates: { notifyAll: false, notifyOff: true },
        })
        expect(mockSendIQ).not.toHaveBeenCalled()
      })

      it('keeps setRoomNotifyAll as a wrapper: true is all, false is mentions', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom())

        await muc.setRoomNotifyAll(ROOM, true, true)
        expect(notifyOf()).toBe('all')

        mockSendIQ.mockClear()
        mockStores.room.getRoom.mockReturnValue(storedRoom({ notifyAllPersistent: true }))
        await muc.setRoomNotifyAll(ROOM, false, true)
        expect(notifyOf()).toBeUndefined()
      })
    })
  })

  // Issue #1126: a password-protected room could only be entered by typing the
  // password again in the Join Room modal. It was never stored, never reused by
  // the secondary join paths, and an unrelated bookmark write dropped one another
  // client had stored.
  describe('room password', () => {
    const ROOM = 'secret@conference.example.org'

    /** The <password/> the join presence actually carried, if any. */
    const sentJoinPassword = () =>
      mockSendStanza.mock.calls[0][0].getChild('x', 'http://jabber.org/protocol/muc')?.getChildText('password')

    /** The <password/> of the bookmark we published, if any. */
    const publishedPassword = (call = 0) =>
      mockSendIQ.mock.calls[call][0]
        .children[0].children[0].children[0].children[0]
        .children.find((c: { name: string }) => c.name === 'password')?.children[0]

    const selfPresence = (nick: string) =>
      createMockElement('presence', { from: `${ROOM}/${nick}` }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
            { name: 'status', attrs: { code: '110' } },
          ],
        },
      ])

    // A room the bookmark fetch loaded (see refreshBookmarksWith): no extensions from other clients
    const storedRoom = (overrides: Partial<Room> = {}) =>
      createMockRoom(ROOM, { name: 'Secret', nickname: 'mynick', isBookmarked: true, autojoin: false, bookmarkExtensions: [], ...overrides })

    describe('joinRoom', () => {
      it('reuses the password we already know for the room', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom({ password: 'from-bookmark' }))

        await muc.joinRoom(ROOM, 'mynick')

        expect(sentJoinPassword()).toBe('from-bookmark')
      })

      it('prefers an explicitly supplied password over the stored one', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom({ password: 'stale' }))

        await muc.joinRoom(ROOM, 'mynick', { password: 'typed-just-now' })

        expect(sentJoinPassword()).toBe('typed-just-now')
      })

      it('sends no password when none is known', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom())

        await muc.joinRoom(ROOM, 'mynick')

        expect(sentJoinPassword()).toBeNull()
      })

      it('re-sends the resolved password on the join retry', async () => {
        vi.useFakeTimers()
        try {
          mockStores.room.getRoom.mockReturnValue(storedRoom({ password: 'from-bookmark' }))
          await muc.joinRoom(ROOM, 'mynick')
          mockSendStanza.mockClear()

          // No self-presence: the 30s timeout fires and retries the join.
          await vi.advanceTimersByTimeAsync(31000)

          expect(sentJoinPassword()).toBe('from-bookmark')
        } finally {
          vi.useRealTimers()
        }
      })
    })

    describe('setBookmark', () => {
      beforeEach(async () => {
        await refreshBookmarksWith(ROOM)
      })

      it('keeps the stored password when the caller does not supply one', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom({ password: 'keep-me' }))
        mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

        // e.g. toggling autojoin from the sidebar, which knows nothing about passwords
        await muc.setBookmark(ROOM, { name: 'Secret', nick: 'mynick', autojoin: true })

        expect(publishedPassword()).toBe('keep-me')
      })

      it('clears the password when explicitly given an empty one', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom({ password: 'keep-me' }))
        mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

        await muc.setBookmark(ROOM, { name: 'Secret', nick: 'mynick', password: '' })

        expect(publishedPassword()).toBeUndefined()
        expect(mockEmitSDK).toHaveBeenCalledWith('room:bookmark', {
          roomJid: ROOM,
          bookmark: expect.objectContaining({ password: undefined }),
        })
      })
    })

    describe('on a successful join', () => {
      beforeEach(async () => {
        await refreshBookmarksWith(ROOM)
      })

      it('stores a working password and writes it to the bookmark', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom())
        mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

        await muc.joinRoom(ROOM, 'mynick', { password: 'correct-horse' })
        muc.handle(selfPresence('mynick'))

        expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
          roomJid: ROOM,
          updates: { password: 'correct-horse' },
        })
        // joinRoom's disco#info is call 0; the bookmark publish follows it.
        expect(publishedPassword(1)).toBe('correct-horse')
      })

      it('does not re-publish the bookmark when the password is unchanged', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom({ password: 'correct-horse' }))
        mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

        await muc.joinRoom(ROOM, 'mynick')
        mockSendIQ.mockClear()
        muc.handle(selfPresence('mynick'))

        expect(mockSendIQ).not.toHaveBeenCalled()
      })

      it('does not touch a quick chat', async () => {
        mockStores.room.getRoom.mockReturnValue(storedRoom({ isBookmarked: false, isQuickChat: true }))
        mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

        await muc.joinRoom(ROOM, 'mynick', { password: 'correct-horse', isQuickChat: true })
        mockSendIQ.mockClear()
        muc.handle(selfPresence('mynick'))

        expect(mockSendIQ).not.toHaveBeenCalled()
      })
    })

    it('never stores a password the server refused', async () => {
      mockStores.room.getRoom.mockReturnValue(storedRoom())
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.joinRoom(ROOM, 'mynick', { password: 'wrong' })
      const result = muc.joinResult(ROOM)
      mockSendIQ.mockClear()
      mockEmitSDK.mockClear()

      muc.handle(createMockElement('presence', { from: `${ROOM}/mynick`, type: 'error' }, [
        { name: 'x', attrs: { xmlns: 'http://jabber.org/protocol/muc' } },
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [{ name: 'not-authorized', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } }],
        },
      ]))

      await expect(result).rejects.toMatchObject({ condition: 'not-authorized' })
      expect(mockSendIQ).not.toHaveBeenCalled()
      expect(mockEmitSDK).not.toHaveBeenCalledWith('room:updated', {
        roomJid: ROOM,
        updates: expect.objectContaining({ password: expect.anything() }),
      })
    })

    // The refusal reads the same on the wire either way; only the join knows
    // whether it sent a password, and it must be read before the pending join
    // is cleared.
    const refuse = () =>
      muc.handle(createMockElement('presence', { from: `${ROOM}/mynick`, type: 'error' }, [
        { name: 'x', attrs: { xmlns: 'http://jabber.org/protocol/muc' } },
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [{ name: 'not-authorized', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } }],
        },
      ]))

    it('reports a join cut short by client teardown as disconnected, not timed out', async () => {
      mockStores.room.getRoom.mockReturnValue(storedRoom())
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.joinRoom(ROOM, 'mynick')
      const result = muc.joinResult(ROOM)
      muc.cleanup()

      await expect(result).rejects.toMatchObject({ reason: 'disconnected' })
    })

    it('reports a refused password as wrong-password', async () => {
      mockStores.room.getRoom.mockReturnValue(storedRoom())
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.joinRoom(ROOM, 'mynick', { password: 'wrong' })
      const result = muc.joinResult(ROOM)
      refuse()

      await expect(result).rejects.toMatchObject({ reason: 'wrong-password' })
    })

    it('reports a locked room joined without a password as password-required', async () => {
      mockStores.room.getRoom.mockReturnValue(storedRoom())
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.joinRoom(ROOM, 'mynick')
      const result = muc.joinResult(ROOM)
      refuse()

      await expect(result).rejects.toMatchObject({ reason: 'password-required' })
    })
  })

  describe('removeBookmark', () => {
    it('retracts bookmark item', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.removeBookmark('room@conference.example.org')

      expect(mockSendIQ).toHaveBeenCalledTimes(1)
      const sentIq = mockSendIQ.mock.calls[0][0]

      expect(sentIq.attrs.type).toBe('set')
      const retract = sentIq.children[0].children[0]
      expect(retract.name).toBe('retract')
      expect(retract.attrs.node).toBe('urn:xmpp:bookmarks:1')

      const item = retract.children[0]
      expect(item.attrs.id).toBe('room@conference.example.org')
    })

    it('updates local store after successful removal', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.removeBookmark('room@conference.example.org')

      expect(mockEmitSDK).toHaveBeenCalledWith('room:bookmark-removed', {
        roomJid: 'room@conference.example.org'
      })
    })
  })

  describe('join timeout', () => {
    let consoleWarnSpy: ReturnType<typeof vi.spyOn>
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      vi.useFakeTimers()
      // Suppress expected console output during timeout/error tests
      consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.useRealTimers()
      consoleWarnSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    // FLM-354 G1: only the current queue owner may release pending UI state.
    it.each(['newer-queue', 'started-join'] as const)('G1 ignores an old release after %s takes ownership', async transfer => {
      const room = createMockRoom('room@conference.example.org', { joined: false })
      mockStores.room.getRoom.mockReturnValue(room)
      mockEmitSDK.mockImplementation((event, payload) => {
        if (event === 'room:updated') Object.assign(room, payload.updates)
      })
      const releaseOld = muc.queueRoomJoin(room.jid)
      let releaseNew: (() => void) | undefined
      if (transfer === 'newer-queue') releaseNew = muc.queueRoomJoin(room.jid)
      else await muc.joinRoom(room.jid, room.nickname)
      releaseOld()
      expect(room.isJoining).toBe(true)
      if (releaseNew) {
        releaseNew()
        expect(room.isJoining).toBe(false)
      }
      muc.cleanup()
    })

    // FLM-269 / FLM-354 F1-F2: joining includes discovery and every queued
    // room, and a rejected transport send must leave an actionable retry.
    it('FLM-269 marks an existing room joining before delayed discovery', async () => {
      const room = createMockRoom('room@conference.example.org', { joined: false })
      mockStores.room.getRoom.mockReturnValue(room)
      let release!: (value: unknown) => void
      mockSendIQ.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      const joining = muc.joinRoom(room.jid, room.nickname)
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', { roomJid: room.jid, updates: { isJoining: true } })
      expect(mockSendStanza).not.toHaveBeenCalled()
      release(createMockElement('iq', { type: 'result' }))
      await joining
    })

    it('FLM-269 marks every queued rejoin before the first discovery resolves', async () => {
      const rooms = ['one', 'two'].map(name => createMockRoom(`${name}@conference.example.org`, { joined: false }))
      mockStores.room.getRoom.mockImplementation(jid => rooms.find(room => room.jid === jid))
      let release!: (value: unknown) => void
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))
      mockSendIQ.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      const joining = muc.rejoinActiveRooms(rooms)
      for (const room of rooms) expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', { roomJid: room.jid, updates: { isJoining: true } })
      expect(mockSendStanza).not.toHaveBeenCalled()
      release(createMockElement('iq', { type: 'result' }))
      await joining
    })

    it.each(['direct', 'autojoin', 'rejoin', 'timeout-retry'] as const)('FLM-269 clears failed sends through %s and permits a later join', async caller => {
      const room = createMockRoom('room@conference.example.org', { joined: false })
      mockStores.room.getRoom.mockReturnValue(room)
      const error = new Error('Socket not available')
      if (caller === 'timeout-retry') {
        await muc.joinRoom(room.jid, room.nickname)
        // A normal occupant arrives while waiting for our self-presence.
        muc.handle(createMockElement('presence', { from: `${room.jid}/Alice` }, [
          { name: 'x', attrs: { xmlns: 'http://jabber.org/protocol/muc#user' }, children: [
            { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
          ] },
        ]))
      }
      mockSendStanza.mockRejectedValueOnce(error)
      if (caller === 'autojoin') await muc.autojoinRoom(room.jid, room.nickname)
      else if (caller === 'rejoin') await muc.rejoinActiveRooms([room])
      else if (caller === 'timeout-retry') await vi.runOnlyPendingTimersAsync()
      else await expect(muc.joinRoom(room.jid, room.nickname)).rejects.toBe(error)
      await expect(muc.joinResult(room.jid)).rejects.toMatchObject({ text: 'Socket not available' })
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', { roomJid: room.jid, updates: { joined: false, isJoining: false } })
      expect((muc as unknown as { pendingJoins: Map<string, unknown> }).pendingJoins.size).toBe(0)
      expect((muc as unknown as { pendingOccupants: Map<string, unknown> }).pendingOccupants.size).toBe(0)
      const sends = mockSendStanza.mock.calls.length
      await vi.runOnlyPendingTimersAsync()
      expect(mockSendStanza).toHaveBeenCalledTimes(sends)
      await muc.joinRoom(room.jid, room.nickname)
      muc.confirmSimulatedJoin(room.jid)
      await expect(muc.joinResult(room.jid)).resolves.toBeUndefined()
    })

    it('sets isJoining=true when joining room', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')

      expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
        room: expect.objectContaining({
          jid: 'room@conference.example.org',
          isJoining: true,
          joined: false,
        })
      })
    })

    it('strips edge whitespace from our nick before sending join presence (impersonation hardening)', async () => {
      await muc.joinRoom('room@conference.example.org', '  admin  ')

      const presence = mockSendStanza.mock.calls[0][0]
      expect(presence.attrs.to).toBe('room@conference.example.org/admin')
    })

    it('stores the stripped nick as the room self-nickname', async () => {
      await muc.joinRoom('room@conference.example.org', 'admin​')

      expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
        room: expect.objectContaining({ nickname: 'admin' }),
      })
    })

    it('preserves a known supportsModeration value when a re-join disco fails (F3: no clobber to unknown)', async () => {
      // Existing, not-yet-joined room a prior disco resolved as moderation-unsupported.
      mockStores.room.getRoom.mockReturnValue({
        jid: 'room@conference.example.org', name: 'room', joined: false, isJoining: false,
        nickname: 'mynick', isBookmarked: true, supportsModeration: false,
        occupants: new Map(), unreadCount: 0, mentionsCount: 0,
        typingUsers: new Set<string>(),
      })
      // The re-join disco#info fails → queryRoomFeatures resolves null.
      mockSendIQ.mockRejectedValue(new Error('disco timeout'))

      await muc.joinRoom('room@conference.example.org', 'mynick').catch(() => {})

      // The known `false` must survive — NOT be clobbered to undefined (optimistic).
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', expect.objectContaining({
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({ supportsModeration: false }),
      }))
    })

    it('skips join if already joined (avoids presence issues)', async () => {
      // Simulate already being in the room
      mockStores.room.getRoom.mockReturnValue({
        jid: 'room@conference.example.org',
        name: 'room',
        joined: true, // Already joined!
        isJoining: false,
        nickname: 'mynick',
        isBookmarked: true,
        supportsMAM: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await muc.joinRoom('room@conference.example.org', 'newnick')

      // Should NOT send presence (mockSendStanza should not be called)
      expect(mockSendStanza).not.toHaveBeenCalled()
      // Should NOT emit room:added or room:updated
      expect(mockEmitSDK).not.toHaveBeenCalled()

      consoleSpy.mockRestore()
    })

    it('clears isJoining on successful self-presence (status 110)', async () => {
      // First join the room
      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Simulate receiving self-presence with status 110
      const selfPresence = createMockElement('presence', { from: 'room@conference.example.org/mynick' }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
            { name: 'status', attrs: { code: '110' } },
          ],
        },
      ])

      muc.handle(selfPresence)

      expect(mockEmitSDK).toHaveBeenCalledWith('room:joined', {
        roomJid: 'room@conference.example.org',
        joined: true
      })
    })

    // Intent: the server echoes our own status change as a self-presence in every joined
    // room; that must not rerun the join completion (avatar restore, MAM preview, room:joined).
    it('treats a self-presence in an already joined room as an occupant refresh, not a join', async () => {
      const roomJid = 'room@conference.example.org'
      const selfPresence = (show?: string) => createMockElement('presence', { from: `${roomJid}/mynick` }, [
        ...(show ? [{ name: 'show', attrs: {}, text: show }] : []),
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
            { name: 'status', attrs: { code: '110' } },
          ],
        },
      ])
      const calls = (mock: ReturnType<typeof vi.fn>, name: string) => mock.mock.calls.filter(call => call[0] === name).length

      await muc.joinRoom(roomJid, 'mynick')
      muc.handle(selfPresence())
      expect(calls(mockEmit, 'mucJoined')).toBe(1)

      // The store now holds the room as joined, as the room:joined binding leaves it.
      mockStores.room.getRoom.mockReturnValue(createMockRoom(roomJid, { joined: true, isJoining: false }))
      mockEmit.mockClear()
      mockEmitSDK.mockClear()
      muc.handle(selfPresence('away'))

      expect(calls(mockEmit, 'mucJoined')).toBe(0)
      expect(calls(mockEmitSDK, 'room:joined')).toBe(0)
      expect(mockEmitSDK).toHaveBeenCalledWith('room:self-occupant', expect.objectContaining({ roomJid, occupant: expect.objectContaining({ show: 'away' }) }))
      expect(calls(mockEmitSDK, 'room:occupant-joined')).toBe(1)
    })

    it('still completes the join when a room is rejoined after its joined flag is lifted', async () => {
      const roomJid = 'room@conference.example.org'
      mockStores.room.getRoom.mockReturnValue(createMockRoom(roomJid, { joined: false, isJoining: true }))
      await muc.joinRoom(roomJid, 'mynick')
      mockEmit.mockClear()
      muc.handle(createMockElement('presence', { from: `${roomJid}/mynick` }, [{
        name: 'x',
        attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
        children: [
          { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
          { name: 'status', attrs: { code: '110' } },
        ],
      }]))
      expect(mockEmit).toHaveBeenCalledWith('mucJoined', roomJid, 'mynick')
    })

    it('clears isJoining on room error', async () => {
      // First join the room
      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Simulate receiving error (no nick = room-level error)
      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org',
        type: 'error',
      }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
        },
        {
          name: 'error',
          attrs: { type: 'cancel' },
          children: [
            { name: 'not-allowed', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])

      muc.handle(errorPresence)

      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({ joined: false, isJoining: false })
      })
    })

    it('logs formatted error message with server text on room error', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await muc.joinRoom('room@conference.example.org', 'mynick')

      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org',
        type: 'error',
      }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
        },
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [
            { name: 'registration-required', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
            { name: 'text', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' }, text: 'Members only room' },
          ],
        },
      ])

      muc.handle(errorPresence)

      expect(consoleSpy).toHaveBeenCalledWith(
        '[MUC] Room error for room@conference.example.org: Members only room'
      )
      consoleSpy.mockRestore()
    })

    it('logs "unknown" when room error has no error element', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await muc.joinRoom('room@conference.example.org', 'mynick')

      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org',
        type: 'error',
      }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
        },
      ])

      muc.handle(errorPresence)

      expect(consoleSpy).toHaveBeenCalledWith(
        '[MUC] Room error for room@conference.example.org: unknown'
      )
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({ joined: false, isJoining: false })
      })
      consoleSpy.mockRestore()
    })

    it('retries joining after timeout (first attempt)', async () => {
      mockStores.room.getRoom.mockReturnValue({
        jid: 'room@conference.example.org',
        name: 'room',
        joined: false,
        isJoining: true,
        nickname: 'mynick',
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Clear mock to track retry
      mockSendStanza.mockClear()

      // Fast-forward past the 30s timeout
      await vi.advanceTimersByTimeAsync(30000)

      // Should have sent another presence (retry)
      expect(mockSendStanza).toHaveBeenCalled()
    })

    it('gives up after max retries', async () => {
      mockStores.room.getRoom.mockReturnValue({
        jid: 'room@conference.example.org',
        name: 'room',
        joined: false,
        isJoining: true,
        nickname: 'mynick',
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Fast-forward past first timeout (triggers retry)
      await vi.advanceTimersByTimeAsync(30000)

      // Fast-forward past second timeout (max retries reached)
      await vi.advanceTimersByTimeAsync(30000)

      // Should have updated room to not joining
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({ isJoining: false, joined: false })
      })
    })

    it('does not timeout if join succeeds', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Simulate successful join before timeout
      const selfPresence = createMockElement('presence', { from: 'room@conference.example.org/mynick' }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
            { name: 'status', attrs: { code: '110' } },
          ],
        },
      ])

      muc.handle(selfPresence)

      // Clear mocks
      mockSendStanza.mockClear()
      mockStores.room.updateRoom.mockClear()

      // Fast-forward past timeout
      await vi.advanceTimersByTimeAsync(30000)

      // Should NOT have retried or updated room state
      expect(mockSendStanza).not.toHaveBeenCalled()
    })

    it('clears timeout when leaving room', async () => {
      mockStores.room.getRoom.mockReturnValue({
        jid: 'room@conference.example.org',
        name: 'room',
        joined: false,
        isJoining: true,
        nickname: 'mynick',
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Leave the room before timeout
      await muc.leaveRoom('room@conference.example.org')

      // Clear mocks
      mockSendStanza.mockClear()

      // Fast-forward past timeout
      await vi.advanceTimersByTimeAsync(30000)

      // Should NOT have retried (only the leave presence was sent)
      expect(mockSendStanza).not.toHaveBeenCalled()
    })
  })

  describe('queryRoomFeatures', () => {
    it('offers OMEMO only for hidden, members-only, non-anonymous rooms', async () => {
      const room = 'team@conference.example.org'
      const features = ['muc_hidden', 'muc_membersonly', 'muc_nonanonymous']
      const query = () => createMockElement('iq', { type: 'result', from: room }, [{
        name: 'query', attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
        children: features.map(value => ({ name: 'feature', attrs: { var: value } })),
      }])
      mockSendIQ.mockResolvedValueOnce(query())
      expect((await muc.queryRoomFeatures(room))?.omemoEligible).toBe(true)
      features.shift()
      mockSendIQ.mockResolvedValueOnce(query())
      expect((await muc.queryRoomFeatures(room))?.omemoEligible).toBeFalsy()
    })

    it('returns supportsMAM: true when room advertises MAM feature', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Test Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'urn:xmpp:mam:2' } },
            { name: 'feature', attrs: { var: 'muc_persistent' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toEqual({ supportsMAM: true, supportsReactions: true, supportsHats: false, isNonAnonymous: false, isPrivate: false, isIrcGateway: false, supportsModeration: false, name: 'Test Room' })
      expect(mockSendIQ).toHaveBeenCalledWith(
        expect.objectContaining({
          attrs: expect.objectContaining({
            type: 'get',
            to: 'room@conference.example.org',
          }),
        }),
        10_000,
      )
    })

    it('returns supportsMAM: false when room does not advertise MAM feature', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Test Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'muc_persistent' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toEqual({ supportsMAM: false, supportsReactions: true, supportsHats: false, isNonAnonymous: false, isPrivate: false, isIrcGateway: false, supportsModeration: false, name: 'Test Room' })
    })

    it('returns supportsReactions: false for open semi-anonymous rooms without occupant-id', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Open Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'muc_semianonymous' } },
            { name: 'feature', attrs: { var: 'muc_open' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toEqual({ supportsMAM: false, supportsReactions: false, supportsHats: false, isNonAnonymous: false, isPrivate: false, isIrcGateway: false, supportsModeration: false, name: 'Open Room' })
    })

    it('flags an IRC gateway (Biboumi: conference/irc + muc_nonanonymous) and disables reactions (issue #228)', async () => {
      // Real Biboumi advertises a non-anonymous channel with a conference/irc
      // identity. The stable-identity heuristic alone would (wrongly) keep
      // reactions on, because muc_nonanonymous looks like stable identity.
      const response = createMockElement('iq', { type: 'result', from: '#chan%irc.example.org@biboumi.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'irc', name: '#chan on irc.example.org' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'muc_nonanonymous' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('#chan%irc.example.org@biboumi.example.org')

      expect(result).toEqual({ supportsMAM: false, supportsReactions: false, supportsHats: false, isNonAnonymous: true, isPrivate: false, isIrcGateway: true, supportsModeration: false, name: '#chan on irc.example.org' })
    })

    it('returns supportsModeration: true when the room advertises message-moderate:1 (XEP-0425)', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Moderated Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'urn:xmpp:message-moderate:1' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result?.supportsModeration).toBe(true)
    })

    it('returns supportsModeration: false when the room does not advertise message-moderate:1', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Plain Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result?.supportsModeration).toBe(false)
    })

    it('returns supportsReactions: true for open semi-anonymous rooms with occupant-id', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Modern Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'muc_semianonymous' } },
            { name: 'feature', attrs: { var: 'muc_open' } },
            { name: 'feature', attrs: { var: 'urn:xmpp:occupant-id:0' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toEqual({ supportsMAM: false, supportsReactions: true, supportsHats: false, isNonAnonymous: false, isPrivate: false, isIrcGateway: false, supportsModeration: false, name: 'Modern Room' })
    })

    it('reports isNonAnonymous + non-private for a non-anonymous public room', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Public Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'muc_nonanonymous' } },
            { name: 'feature', attrs: { var: 'muc_open' } },
            { name: 'feature', attrs: { var: 'muc_public' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toMatchObject({ isNonAnonymous: true, isPrivate: false })
    })

    it('reports isPrivate for a non-anonymous members-only room', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Private Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'muc_nonanonymous' } },
            { name: 'feature', attrs: { var: 'muc_membersonly' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toMatchObject({ isNonAnonymous: true, isPrivate: true })
    })

    it('reports isNonAnonymous: false for a semi-anonymous room', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Semi Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
            { name: 'feature', attrs: { var: 'muc_semianonymous' } },
            { name: 'feature', attrs: { var: 'muc_open' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toMatchObject({ isNonAnonymous: false, isPrivate: false })
    })

    it('returns null when disco#info query fails', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      mockSendIQ.mockRejectedValue(new Error('Room not found'))

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toBeNull()
      warnSpy.mockRestore()
    })

    it('returns null when response has no query element', async () => {
      const response = createMockElement('iq', { type: 'result', from: 'room@conference.example.org' }, [])

      mockSendIQ.mockResolvedValue(response)

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      expect(result).toBeNull()
    })

    it('returns null when room disco fails (no service-level fallback)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      mockSendIQ.mockRejectedValue(new Error('Room disco timeout'))

      const result = await muc.queryRoomFeatures('room@conference.example.org')

      // Room-level MAM can be disabled even when the MUC service supports it,
      // so a failed room disco must return null, never fall back to service MAM.
      expect(result).toBeNull()
      warnSpy.mockRestore()
    })
  })

  describe('discoverMucService', () => {
    it('emits admin:muc-service event with discovered JID', async () => {
      const itemsResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#items' },
          children: [
            { name: 'item', attrs: { jid: 'conference.example.com' } },
          ],
        },
      ])

      const infoResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'MUC' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
          ],
        },
      ])

      mockSendIQ
        .mockResolvedValueOnce(itemsResponse)
        .mockResolvedValueOnce(infoResponse)

      const result = await muc.discoverMucService()

      expect(result).toBe('conference.example.com')
      expect(mockEmitSDK).toHaveBeenCalledWith('admin:room-service', { mucServiceJid: 'conference.example.com' })
    })
  })

  describe('roomExists', () => {
    it('returns true when room has conference identity', async () => {
      const response = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'My Room' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValueOnce(response)

      const exists = await muc.roomExists('room@conference.example.com')
      expect(exists).toBe(true)
    })

    it('returns false when disco#info returns error', async () => {
      mockSendIQ.mockRejectedValueOnce(new Error('item-not-found'))

      const exists = await muc.roomExists('nonexistent@conference.example.com')
      expect(exists).toBe(false)
    })

    it('returns false when response has no conference identity', async () => {
      const response = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'account', type: 'registered' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValueOnce(response)

      const exists = await muc.roomExists('notaroom@example.com')
      expect(exists).toBe(false)
    })
  })

  describe('domainHostsRooms', () => {
    const answer = (category: string) => createMockElement('iq', { type: 'result' }, [
      { name: 'query', attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
        children: [{ name: 'identity', attrs: { category, type: 'text' } }] },
    ])

    it('is true when the domain answers with a conference identity', async () => {
      mockSendIQ.mockResolvedValueOnce(answer('conference'))
      expect(await muc.domainHostsRooms('groups.example.com')).toBe(true)
    })

    it('is false when the domain answers as another kind of service', async () => {
      mockSendIQ.mockResolvedValueOnce(answer('server'))
      expect(await muc.domainHostsRooms('chat.example.com')).toBe(false)
    })

    it('is null when the domain gives no usable answer', async () => {
      mockSendIQ.mockRejectedValueOnce(new Error('timeout'))
      expect(await muc.domainHostsRooms('chat.example.com')).toBeNull()
    })
  })

  describe('joinRoom with MAM detection', () => {
    it('uses maxHistory: 0 when room supports MAM', async () => {
      // Mock disco#info response with MAM support
      const discoResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'feature', attrs: { var: 'urn:xmpp:mam:2' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(discoResponse)
      mockStores.room.getRoom.mockReturnValue(undefined)

      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Check that the presence includes maxstanzas="0"
      expect(mockSendStanza).toHaveBeenCalledWith(
        expect.objectContaining({
          children: expect.arrayContaining([
            expect.objectContaining({
              name: 'x',
              children: expect.arrayContaining([
                expect.objectContaining({
                  name: 'history',
                  attrs: { maxstanzas: '0' },
                }),
              ]),
            }),
          ]),
        })
      )

      // FLM-269 publishes the room before discovery, then updates its features.
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({ supportsMAM: true }),
      })
    })

    it('uses default maxHistory when room does not support MAM', async () => {
      // Mock disco#info response without MAM support
      const discoResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(discoResponse)
      mockStores.room.getRoom.mockReturnValue(undefined)

      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Check that the presence includes maxstanzas="50" (default)
      expect(mockSendStanza).toHaveBeenCalledWith(
        expect.objectContaining({
          children: expect.arrayContaining([
            expect.objectContaining({
              name: 'x',
              children: expect.arrayContaining([
                expect.objectContaining({
                  name: 'history',
                  attrs: { maxstanzas: '50' },
                }),
              ]),
            }),
          ]),
        })
      )

      // FLM-269 publishes the room before discovery, then updates its features.
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({ supportsMAM: false }),
      })
    })

    it('uses default maxHistory when disco#info fails', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      mockSendIQ.mockRejectedValue(new Error('Room not found'))
      mockStores.room.getRoom.mockReturnValue(undefined)

      await muc.joinRoom('room@conference.example.org', 'mynick')

      // Check that the presence includes maxstanzas="50" (default, since MAM detection failed)
      expect(mockSendStanza).toHaveBeenCalledWith(
        expect.objectContaining({
          children: expect.arrayContaining([
            expect.objectContaining({
              name: 'x',
              children: expect.arrayContaining([
                expect.objectContaining({
                  name: 'history',
                  attrs: { maxstanzas: '50' },
                }),
              ]),
            }),
          ]),
        })
      )

      // supportsMAM and supportsReactions should be false when detection fails
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({ supportsMAM: false, supportsReactions: false }),
      })
      warnSpy.mockRestore()
    })

    it('updates existing room with supportsMAM field', async () => {
      // Mock disco#info response with MAM support
      const discoResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'feature', attrs: { var: 'urn:xmpp:mam:2' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(discoResponse)
      mockStores.room.getRoom.mockReturnValue({
        jid: 'room@conference.example.org',
        name: 'Existing Room',
        nickname: 'oldnick',
        joined: false,
        isBookmarked: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      await muc.joinRoom('room@conference.example.org', 'newnick')

      // Check that room:updated event includes supportsMAM: true
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.org',
        updates: expect.objectContaining({
          supportsMAM: true,
        }),
      })
    })

    it('uses room name from disco#info when joining new room', async () => {
      // Mock disco#info response with room name in identity
      const discoResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Quick Chat: Alice & Bob' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(discoResponse)
      mockStores.room.getRoom.mockReturnValue(undefined)

      await muc.joinRoom('quickchat-user-happy-fox-a1b2@conference.example.org', 'mynick', { isQuickChat: true })

      // Discovery updates the provisional room without replacing its runtime.
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'quickchat-user-happy-fox-a1b2@conference.example.org',
        updates: expect.objectContaining({ name: 'Quick Chat: Alice & Bob', isQuickChat: true }),
      })
    })

    it('falls back to JID local part when disco#info has no room name', async () => {
      // Mock disco#info response without identity name
      const discoResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text' } }, // no name attribute
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(discoResponse)
      mockStores.room.getRoom.mockReturnValue(undefined)

      await muc.joinRoom('quickchat-user-happy-fox-a1b2@conference.example.org', 'mynick', { isQuickChat: true })

      // Check that room:added event falls back to JID local part
      expect(mockEmitSDK).toHaveBeenCalledWith('room:added', {
        room: expect.objectContaining({
          jid: 'quickchat-user-happy-fox-a1b2@conference.example.org',
          name: 'quickchat-user-happy-fox-a1b2',
        }),
      })
    })

    it('updates room name when joining existing room with default JID name', async () => {
      // Mock disco#info response with proper room name
      const discoResponse = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/disco#info' },
          children: [
            { name: 'identity', attrs: { category: 'conference', type: 'text', name: 'Quick Chat: Alice & Bob' } },
            { name: 'feature', attrs: { var: 'http://jabber.org/protocol/muc' } },
          ],
        },
      ])

      mockSendIQ.mockResolvedValue(discoResponse)
      // Room exists with JID local part as name (from before disco was queried)
      mockStores.room.getRoom.mockReturnValue({
        jid: 'quickchat-user-happy-fox-a1b2@conference.example.org',
        name: 'quickchat-user-happy-fox-a1b2', // JID local part
        nickname: 'oldnick',
        joined: false,
        isBookmarked: false,
        isQuickChat: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      await muc.joinRoom('quickchat-user-happy-fox-a1b2@conference.example.org', 'newnick', { isQuickChat: true })

      // Check that room:updated includes the new name from disco#info
      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'quickchat-user-happy-fox-a1b2@conference.example.org',
        updates: expect.objectContaining({
          name: 'Quick Chat: Alice & Bob',
        }),
      })
    })
  })

  describe('queryRoomMembers', () => {
    const roomJid = 'room@conference.example.org'

    function createAffiliationResponse(affiliation: string, items: Array<{ jid: string; nick?: string }>) {
      return createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#admin' },
          children: items.map(item => ({
            name: 'item',
            attrs: { jid: item.jid, nick: item.nick, affiliation },
          })),
        },
      ])
    }

    it('queries all three affiliations (member first) and returns combined results', async () => {
      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('member', [
          { jid: 'carol@example.org', nick: 'Carol' },
          { jid: 'dave@example.org' },
        ]))
        .mockResolvedValueOnce(createAffiliationResponse('admin', [{ jid: 'bob@example.org', nick: 'Bob' }]))
        .mockResolvedValueOnce(createAffiliationResponse('owner', [{ jid: 'alice@example.org', nick: 'Alice' }]))

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toHaveLength(4)
      expect(result[0]).toEqual({ jid: 'carol@example.org', nick: 'Carol', affiliation: 'member' })
      expect(result[1]).toEqual({ jid: 'dave@example.org', nick: undefined, affiliation: 'member' })
      expect(result[2]).toEqual({ jid: 'bob@example.org', nick: 'Bob', affiliation: 'admin' })
      expect(result[3]).toEqual({ jid: 'alice@example.org', nick: 'Alice', affiliation: 'owner' })
    })

    it('emits room:members SDK event when members found', async () => {
      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('member', []))
        .mockResolvedValueOnce(createAffiliationResponse('admin', []))
        .mockResolvedValueOnce(createAffiliationResponse('owner', [{ jid: 'alice@example.org', nick: 'Alice' }]))

      await muc.queryRoomMembers(roomJid)

      expect(mockEmitSDK).toHaveBeenCalledWith('room:members', {
        roomJid,
        members: [{ jid: 'alice@example.org', nick: 'Alice', affiliation: 'owner' }],
      })
    })

    it('does not emit SDK event when no members found', async () => {
      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('owner', []))
        .mockResolvedValueOnce(createAffiliationResponse('admin', []))
        .mockResolvedValueOnce(createAffiliationResponse('member', []))

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toHaveLength(0)
      expect(mockEmitSDK).not.toHaveBeenCalledWith('room:members', expect.anything())
    })

    it('strips resource from full JIDs', async () => {
      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('owner', [{ jid: 'alice@example.org/desktop' }]))
        .mockResolvedValueOnce(createAffiliationResponse('admin', []))
        .mockResolvedValueOnce(createAffiliationResponse('member', []))

      const result = await muc.queryRoomMembers(roomJid)

      expect(result[0].jid).toBe('alice@example.org')
    })

    it('continues with other affiliations when one fails with a non-forbidden error', async () => {
      mockSendIQ
        .mockRejectedValueOnce(new Error('IQ timeout after 10000ms'))
        .mockResolvedValueOnce(createAffiliationResponse('admin', [{ jid: 'bob@example.org', nick: 'Bob' }]))
        .mockResolvedValueOnce(createAffiliationResponse('owner', []))

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toHaveLength(1)
      expect(result[0]).toEqual({ jid: 'bob@example.org', nick: 'Bob', affiliation: 'admin' })
      expect(mockSendIQ).toHaveBeenCalledTimes(3)
    })

    it('short-circuits on forbidden: skips the remaining affiliation queries', async () => {
      const forbidden = Object.assign(new Error('forbidden - Access denied'), { condition: 'forbidden' })
      mockSendIQ.mockRejectedValueOnce(forbidden)

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toEqual([])
      expect(mockSendIQ).toHaveBeenCalledTimes(1)
    })

    it('does not re-query a room whose member list was forbidden (session cache)', async () => {
      const forbidden = Object.assign(new Error('forbidden'), { condition: 'forbidden' })
      mockSendIQ.mockRejectedValueOnce(forbidden)
      await muc.queryRoomMembers(roomJid)
      mockSendIQ.mockClear()

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toEqual([])
      expect(mockSendIQ).not.toHaveBeenCalled()
    })

    it('keeps the forbidden cache per account', async () => {
      const forbidden = Object.assign(new Error('forbidden'), { condition: 'forbidden' })
      setStorageScopeJid('first@example.org')
      try {
        mockSendIQ.mockRejectedValueOnce(forbidden)
        await muc.queryRoomMembers(roomJid)
        mockSendIQ.mockClear()

        setStorageScopeJid('second@example.org')
        mockSendIQ
          .mockResolvedValueOnce(createAffiliationResponse('member', [{ jid: 'carol@example.org', nick: 'Carol' }]))
          .mockResolvedValueOnce(createAffiliationResponse('admin', []))
          .mockResolvedValueOnce(createAffiliationResponse('owner', []))
        const result = await muc.queryRoomMembers(roomJid)

        expect(result).toEqual([{ jid: 'carol@example.org', nick: 'Carol', affiliation: 'member' }])
      } finally {
        setStorageScopeJid(null)
      }
    })

    it('does NOT poison the cache when a higher tier is forbidden but member succeeded (#519 admin)', async () => {
      // An ADMIN (not owner) can read the member list but is forbidden the
      // admin/owner lists. The member list must keep loading on every session —
      // a forbidden on a higher tier must not be remembered as "room forbidden".
      const forbidden = Object.assign(new Error('forbidden'), { condition: 'forbidden' })
      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('member', [{ jid: 'carol@example.org', nick: 'Carol' }]))
        .mockRejectedValueOnce(forbidden)

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toEqual([{ jid: 'carol@example.org', nick: 'Carol', affiliation: 'member' }])
      // owner query is skipped once admin is forbidden (member + admin = 2 IQs)
      expect(mockSendIQ).toHaveBeenCalledTimes(2)

      // A later session must re-query — the room was NOT cached as forbidden.
      mockSendIQ.mockClear()
      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('member', [{ jid: 'carol@example.org', nick: 'Carol' }]))
        .mockRejectedValueOnce(forbidden)

      const result2 = await muc.queryRoomMembers(roomJid)

      expect(result2).toHaveLength(1)
      expect(mockSendIQ).toHaveBeenCalledTimes(2)
    })

    it('still queries other rooms after one room was forbidden', async () => {
      const forbidden = Object.assign(new Error('forbidden'), { condition: 'forbidden' })
      mockSendIQ.mockRejectedValueOnce(forbidden)
      await muc.queryRoomMembers(roomJid)
      mockSendIQ.mockClear()

      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('member', [{ jid: 'carol@example.org', nick: 'Carol' }]))
        .mockResolvedValueOnce(createAffiliationResponse('admin', []))
        .mockResolvedValueOnce(createAffiliationResponse('owner', []))

      const result = await muc.queryRoomMembers('other@conference.example.org')

      expect(result).toHaveLength(1)
      expect(mockSendIQ).toHaveBeenCalledTimes(3)
    })

    it('returns empty array when all affiliations fail with non-forbidden errors', async () => {
      mockSendIQ
        .mockRejectedValueOnce(new Error('remote-server-timeout'))
        .mockRejectedValueOnce(new Error('remote-server-timeout'))
        .mockRejectedValueOnce(new Error('remote-server-timeout'))

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toHaveLength(0)
      expect(mockEmitSDK).not.toHaveBeenCalledWith('room:members', expect.anything())
    })

    it('skips items without JID attribute', async () => {
      const responseWithMissingJid = createMockElement('iq', { type: 'result' }, [
        {
          name: 'query',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#admin' },
          children: [
            { name: 'item', attrs: { jid: 'alice@example.org', nick: 'Alice', affiliation: 'owner' } },
            { name: 'item', attrs: { nick: 'NoJid', affiliation: 'owner' } },
          ],
        },
      ])

      mockSendIQ
        .mockResolvedValueOnce(responseWithMissingJid)
        .mockResolvedValueOnce(createAffiliationResponse('admin', []))
        .mockResolvedValueOnce(createAffiliationResponse('member', []))

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toHaveLength(1)
      expect(result[0].jid).toBe('alice@example.org')
    })

    it('handles response without query element', async () => {
      const emptyResponse = createMockElement('iq', { type: 'result' }, [])

      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('member', [{ jid: 'carol@example.org' }]))
        .mockResolvedValueOnce(emptyResponse)
        .mockResolvedValueOnce(emptyResponse)

      const result = await muc.queryRoomMembers(roomJid)

      expect(result).toHaveLength(1)
      expect(result[0]).toEqual({ jid: 'carol@example.org', nick: undefined, affiliation: 'member' })
    })

    it('sends correct IQ stanzas for each affiliation', async () => {
      mockSendIQ
        .mockResolvedValueOnce(createAffiliationResponse('owner', []))
        .mockResolvedValueOnce(createAffiliationResponse('admin', []))
        .mockResolvedValueOnce(createAffiliationResponse('member', []))

      await muc.queryRoomMembers(roomJid)

      expect(mockSendIQ).toHaveBeenCalledTimes(3)

      // Each call should target the room JID with the correct affiliation
      for (let i = 0; i < 3; i++) {
        const iq = mockSendIQ.mock.calls[i][0]
        expect(iq.attrs.type).toBe('get')
        expect(iq.attrs.to).toBe(roomJid)
        const query = iq.getChild('query', 'http://jabber.org/protocol/muc#admin')
        expect(query).toBeDefined()
      }

      // Check affiliations in order: member first (cheapest forbidden probe), then admin, owner
      const affiliations = ['member', 'admin', 'owner']
      for (let i = 0; i < 3; i++) {
        const iq = mockSendIQ.mock.calls[i][0]
        const query = iq.getChild('query', 'http://jabber.org/protocol/muc#admin')
        const item = query.getChild('item')
        expect(item.attrs.affiliation).toBe(affiliations[i])
      }
    })
  })

  describe('submitRoomConfig', () => {
    it('sends IQ set with data form to room', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.submitRoomConfig('room@conference.example.com', {
        'muc#roomconfig_roomname': 'New Name',
        'muc#roomconfig_persistentroom': '1',
      })

      expect(mockSendIQ).toHaveBeenCalledTimes(1)
      const iq = mockSendIQ.mock.calls[0][0]
      expect(iq.attrs.type).toBe('set')
      expect(iq.attrs.to).toBe('room@conference.example.com')

      const query = iq.getChild('query', 'http://jabber.org/protocol/muc#owner')
      expect(query).toBeDefined()

      const form = query.getChild('x', 'jabber:x:data')
      expect(form).toBeDefined()
      expect(form.attrs.type).toBe('submit')

      // Check FORM_TYPE
      const formType = form.getChildren('field').find((f: { attrs: { var: string } }) => f.attrs.var === 'FORM_TYPE')
      expect(formType).toBeDefined()
      expect(formType.getChildText('value')).toBe('http://jabber.org/protocol/muc#roomconfig')
    })

    it('emits room:updated when name is changed', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.submitRoomConfig('room@conference.example.com', {
        'muc#roomconfig_roomname': 'Updated Name',
      })

      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.com',
        updates: { name: 'Updated Name' },
      })
    })

    it('updates supportsHats when enable_hats is in config', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.submitRoomConfig('room@conference.example.com', {
        'enable_hats': '1',
      })

      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.com',
        updates: { supportsHats: true },
      })
    })

    it('disables supportsHats when enable_hats is 0', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.submitRoomConfig('room@conference.example.com', {
        'enable_hats': '0',
      })

      expect(mockEmitSDK).toHaveBeenCalledWith('room:updated', {
        roomJid: 'room@conference.example.com',
        updates: { supportsHats: false },
      })
    })

    it('does not emit room:updated when no relevant fields changed', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.submitRoomConfig('room@conference.example.com', {
        'muc#roomconfig_persistentroom': '1',
      })

      expect(mockEmitSDK).not.toHaveBeenCalled()
    })
  })

  describe('setSubject', () => {
    it('sends groupchat message with subject element', async () => {
      mockSendStanza.mockResolvedValue(undefined)

      await muc.setSubject('room@conference.example.com', 'New Topic')

      expect(mockSendStanza).toHaveBeenCalledTimes(1)
      const msg = mockSendStanza.mock.calls[0][0]
      expect(msg.name).toBe('message')
      expect(msg.attrs.to).toBe('room@conference.example.com')
      expect(msg.attrs.type).toBe('groupchat')

      const subject = msg.getChild('subject')
      expect(subject).toBeDefined()
      expect(subject.text()).toBe('New Topic')
    })
  })

  describe('destroyRoom', () => {
    it('sends IQ set with destroy element', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.destroyRoom('room@conference.example.com', 'Moving to new room')

      // First call is destroy IQ, second is removeBookmark
      expect(mockSendIQ).toHaveBeenCalled()
      const iq = mockSendIQ.mock.calls[0][0]
      expect(iq.attrs.type).toBe('set')
      expect(iq.attrs.to).toBe('room@conference.example.com')

      const query = iq.getChild('query', 'http://jabber.org/protocol/muc#owner')
      const destroy = query.getChild('destroy')
      expect(destroy).toBeDefined()

      const reason = destroy.getChild('reason')
      expect(reason).toBeDefined()
      expect(reason.text()).toBe('Moving to new room')
    })

    it('includes alternate room JID when provided', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.destroyRoom('old@conference.example.com', 'Moved', 'new@conference.example.com')

      const iq = mockSendIQ.mock.calls[0][0]
      const destroy = iq.getChild('query', 'http://jabber.org/protocol/muc#owner').getChild('destroy')
      expect(destroy.attrs.jid).toBe('new@conference.example.com')
    })

    it('emits room:removed after successful destroy', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.destroyRoom('room@conference.example.com')

      expect(mockEmitSDK).toHaveBeenCalledWith('room:removed', {
        roomJid: 'room@conference.example.com',
      })
    })

    it('works without reason', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))

      await muc.destroyRoom('room@conference.example.com')

      const iq = mockSendIQ.mock.calls[0][0]
      const destroy = iq.getChild('query', 'http://jabber.org/protocol/muc#owner').getChild('destroy')
      const reason = destroy.getChild('reason')
      expect(reason).toBeUndefined()
    })
  })

  describe('joinResult - outcome surfacing', () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      vi.useFakeTimers()
      consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      // Make queryRoomFeatures resolve deterministically inside joinRoom.
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }))
    })

    afterEach(() => {
      vi.useRealTimers()
      consoleErrorSpy.mockRestore()
    })

    it('resolves joinResult() on self-presence (status 110)', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')
      const result = muc.joinResult('room@conference.example.org')

      const selfPresence = createMockElement('presence', { from: 'room@conference.example.org/mynick' }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
            { name: 'status', attrs: { code: '110' } },
          ],
        },
      ])
      muc.handle(selfPresence)

      await expect(result).resolves.toBeUndefined()
    })

    it('resolves immediately when there is no in-flight join', async () => {
      await expect(muc.joinResult('never@conference.example.org')).resolves.toBeUndefined()
    })

    it('rejects joinResult() with condition "timeout" after retries are exhausted', async () => {
      mockStores.room.getRoom.mockReturnValue({
        jid: 'room@conference.example.org',
        name: 'room',
        joined: false,
        isJoining: true,
        nickname: 'mynick',
        isBookmarked: false,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set<string>(),
      })

      await muc.joinRoom('room@conference.example.org', 'mynick')
      const result = muc.joinResult('room@conference.example.org')
      result.catch(() => {}) // avoid unhandled-rejection noise before we assert

      // First timeout retries, second gives up (MAX_JOIN_RETRIES = 1).
      await vi.advanceTimersByTimeAsync(30000)
      await vi.advanceTimersByTimeAsync(30000)

      await expect(result).rejects.toMatchObject({ condition: 'timeout' })
    })

    it('rejects joinResult() (does not hang) when a room-level error clears the join', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')
      const result = muc.joinResult('room@conference.example.org')

      // Room-level (nick-less) error presence: it clears the join timeout, so
      // without settling the deferred a joinResult() caller would hang forever.
      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org',
        type: 'error',
      }, [
        { name: 'x', attrs: { xmlns: 'http://jabber.org/protocol/muc#user' } },
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [
            { name: 'registration-required', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])
      muc.handle(errorPresence)

      await expect(result).rejects.toMatchObject({ condition: 'registration-required' })
    })

    it('rejects joinResult() with not-authorized for an <x muc> error presence', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')
      const result = muc.joinResult('room@conference.example.org')

      // Realistic join error: echoes the muc (request) namespace, NOT muc#user.
      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org/mynick',
        type: 'error',
      }, [
        { name: 'x', attrs: { xmlns: 'http://jabber.org/protocol/muc' } },
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [
            { name: 'not-authorized', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])
      const handled = muc.handle(errorPresence)

      expect(handled).toBe(true)
      await expect(result).rejects.toMatchObject({ condition: 'not-authorized', errorType: 'auth' })
    })

    it('logs an error event to the XMPP console when a join fails', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')
      const result = muc.joinResult('room@conference.example.org')
      result.catch(() => {}) // avoid unhandled-rejection noise before we assert

      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org/mynick',
        type: 'error',
      }, [
        { name: 'x', attrs: { xmlns: 'http://jabber.org/protocol/muc' } },
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [
            { name: 'not-authorized', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])
      muc.handle(errorPresence)
      await expect(result).rejects.toMatchObject({ condition: 'not-authorized' })

      const consoleEvent = mockEmitSDK.mock.calls.find((c) => c[0] === 'console:event')
      expect(consoleEvent?.[1]).toMatchObject({ category: 'error' })
      expect(consoleEvent?.[1].message).toContain('room@conference.example.org')
      expect(consoleEvent?.[1].message).toContain('Not authorized')
    })

    it('rejects joinResult() with conflict for an error presence carrying no <x>', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')
      const result = muc.joinResult('room@conference.example.org')

      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org/mynick',
        type: 'error',
      }, [
        {
          name: 'error',
          attrs: { type: 'cancel' },
          children: [
            { name: 'conflict', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])
      expect(muc.handle(errorPresence)).toBe(true)

      await expect(result).rejects.toMatchObject({ condition: 'conflict' })
    })

    it('does NOT retry after a terminal join error (clears the timeout)', async () => {
      await muc.joinRoom('room@conference.example.org', 'mynick')
      const result = muc.joinResult('room@conference.example.org')
      mockSendStanza.mockClear()

      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org/mynick',
        type: 'error',
      }, [
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [
            { name: 'not-authorized', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])
      muc.handle(errorPresence)
      await expect(result).rejects.toMatchObject({ condition: 'not-authorized' })

      // Advancing well past the 30s timeout must NOT re-send a join presence.
      await vi.advanceTimersByTimeAsync(60000)
      expect(mockSendStanza).not.toHaveBeenCalled()
    })

    it('ignores an error presence for a room with no in-flight join', async () => {
      const errorPresence = createMockElement('presence', {
        from: 'stale@conference.example.org/mynick',
        type: 'error',
      }, [
        {
          name: 'error',
          attrs: { type: 'auth' },
          children: [
            { name: 'forbidden', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])
      const handled = muc.handle(errorPresence)
      expect(handled).toBe(false)
    })

    it('does not reset an already-joined room on a stray room-level error (no in-flight join)', async () => {
      // No joinRoom() → no pending join. A room-level (nick-less) error must NOT
      // emit room:updated {joined:false} and knock an active room out of joined.
      const errorPresence = createMockElement('presence', {
        from: 'room@conference.example.org',
        type: 'error',
      }, [
        { name: 'x', attrs: { xmlns: 'http://jabber.org/protocol/muc#user' } },
        {
          name: 'error',
          attrs: { type: 'wait' },
          children: [
            { name: 'service-unavailable', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } },
          ],
        },
      ])
      muc.handle(errorPresence)

      expect(mockEmitSDK).not.toHaveBeenCalledWith(
        'room:updated',
        expect.objectContaining({ updates: expect.objectContaining({ joined: false }) })
      )
    })
  })

  describe('moderateMessage (XEP-0425)', () => {
    it('should send moderation IQ with correct structure', async () => {
      mockSendIQ.mockResolvedValueOnce(createMockElement('iq', { type: 'result' }))

      await muc.moderateMessage('room@conference.example.com', 'stanza-id-123', 'Spam')

      expect(mockSendIQ).toHaveBeenCalledOnce()
      const iq = mockSendIQ.mock.calls[0][0]
      expect(iq.name).toBe('iq')
      expect(iq.attrs.type).toBe('set')
      expect(iq.attrs.to).toBe('room@conference.example.com')

      // Find the moderate element
      const moderateEl = iq.children.find((c: any) => c.name === 'moderate')
      expect(moderateEl).toBeDefined()
      expect(moderateEl.attrs.xmlns).toBe('urn:xmpp:message-moderate:1')
      expect(moderateEl.attrs.id).toBe('stanza-id-123')

      // Should contain retract child
      const retractEl = moderateEl.children.find((c: any) => c.name === 'retract')
      expect(retractEl).toBeDefined()
      expect(retractEl.attrs.xmlns).toBe('urn:xmpp:message-retract:1')

      // Should contain reason
      const reasonEl = moderateEl.children.find((c: any) => c.name === 'reason')
      expect(reasonEl).toBeDefined()
    })

    it('should send moderation IQ without reason when not provided', async () => {
      mockSendIQ.mockResolvedValueOnce(createMockElement('iq', { type: 'result' }))

      await muc.moderateMessage('room@conference.example.com', 'stanza-id-456')

      const iq = mockSendIQ.mock.calls[0][0]
      const moderateEl = iq.children.find((c: any) => c.name === 'moderate')
      const reasonEl = moderateEl.children.find((c: any) => c.name === 'reason')
      expect(reasonEl).toBeUndefined()
    })

    it('retains the Spam reason after server acknowledgement', async () => {
      mockSendIQ.mockResolvedValueOnce(createMockElement('iq', { type: 'result' }))
      await muc.moderateMessage('room@conference.example.com', 'spam-id', 'Spam')
      expect(mockEmitSDK).toHaveBeenCalledWith('room:message-updated', expect.objectContaining({
        updates: expect.objectContaining({ isRetracted: true, isModerated: true, moderationReason: 'Spam' }),
      }))
    })

    it('should emit optimistic room:message-updated event', async () => {
      mockSendIQ.mockResolvedValueOnce(createMockElement('iq', { type: 'result' }))

      await muc.moderateMessage('room@conference.example.com', 'stanza-id-789')

      expect(mockEmitSDK).toHaveBeenCalledWith('room:message-updated', {
        roomJid: 'room@conference.example.com',
        messageId: 'stanza-id-789',
        updates: {
          isRetracted: true,
          retractedAt: expect.any(Date),
          isModerated: true,
        },
      })
    })
  })

  describe('changeNick (XEP-0045 §7.6)', () => {
    const ROOM = 'room@conference.example.org'

    const joinedRoom = (nickname: string) => ({
      jid: ROOM,
      name: 'room',
      joined: true,
      isJoining: false,
      nickname,
      isBookmarked: true,
      occupants: new Map(),
      unreadCount: 0,
      mentionsCount: 0,
      typingUsers: new Set<string>(),
    })

    /** A status-110 self-presence for `nick` (what the server echoes after a rename). */
    const selfPresence = (nick: string) =>
      createMockElement('presence', { from: `${ROOM}/${nick}` }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
            { name: 'status', attrs: { code: '110' } },
          ],
        },
      ])

    it('sends a directed presence to the new nick (no history request)', async () => {
      mockStores.room.getRoom.mockReturnValue(joinedRoom('oldnick'))
      const p = muc.changeNick(ROOM, 'newnick')
      muc.handle(selfPresence('newnick')) // server confirms → settles the promise
      await p

      const presence = mockSendStanza.mock.calls[0][0]
      expect(presence.attrs.to).toBe(`${ROOM}/newnick`)
      // Unlike joinRoom, a nick change carries no <x muc> / history child.
      expect(presence.getChild('x')).toBeUndefined()
    })

    it('strips edge whitespace and hidden chars from the new nick (impersonation hardening)', async () => {
      mockStores.room.getRoom.mockReturnValue(joinedRoom('oldnick'))
      const p = muc.changeNick(ROOM, '  new​nick  ')
      muc.handle(selfPresence('newnick'))
      await p

      const presence = mockSendStanza.mock.calls[0][0]
      expect(presence.attrs.to).toBe(`${ROOM}/newnick`)
    })

    it('is a no-op when the new nick is only whitespace', async () => {
      mockStores.room.getRoom.mockReturnValue(joinedRoom('oldnick'))
      await muc.changeNick(ROOM, '   ')
      expect(mockSendStanza).not.toHaveBeenCalled()
    })

    it('rejects when not currently in the room', async () => {
      mockStores.room.getRoom.mockReturnValue(undefined)
      await expect(muc.changeNick(ROOM, 'newnick')).rejects.toMatchObject({ condition: 'not-joined' })
      expect(mockSendStanza).not.toHaveBeenCalled()
    })

    it('is a no-op when the new nick equals the current nick', async () => {
      mockStores.room.getRoom.mockReturnValue(joinedRoom('samenick'))
      await muc.changeNick(ROOM, 'samenick')
      expect(mockSendStanza).not.toHaveBeenCalled()
    })

    it('renames another occupant on their status-303 unavailable (no room:joined change)', () => {
      const presence = createMockElement('presence', { from: `${ROOM}/alice`, type: 'unavailable' }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { nick: 'alice2' } },
            { name: 'status', attrs: { code: '303' } },
          ],
        },
      ])
      muc.handle(presence)

      // Old nick dropped; not mistaken for the occupant leaving-and-gone.
      expect(mockEmitSDK).toHaveBeenCalledWith('room:occupant-left', { roomJid: ROOM, nick: 'alice' })
      // A transient, non-persisted system notice is added to the timeline.
      expect(mockEmitSDK).toHaveBeenCalledWith('room:message', {
        isLiveArrival: true,
        roomJid: ROOM,
        message: expect.objectContaining({
          type: 'groupchat',
          body: '',
          noLocalStore: true,
          systemEvent: { kind: 'nick-changed', oldNick: 'alice', newNick: 'alice2' },
        }),
        incrementUnread: false,
        incrementMentions: false,
      })
      // The paired available presence for the new nick then re-adds the occupant.
      mockStores.room.getRoom.mockReturnValue(joinedRoom('mynick'))
      muc.handle(
        createMockElement('presence', { from: `${ROOM}/alice2` }, [
          {
            name: 'x',
            attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
            children: [{ name: 'item', attrs: { affiliation: 'member', role: 'participant' } }],
          },
        ]),
      )
      expect(mockEmitSDK).toHaveBeenCalledWith(
        'room:occupant-joined',
        expect.objectContaining({ occupant: expect.objectContaining({ nick: 'alice2' }) }),
      )
    })

    it('treats a self status-303 unavailable as a rename, not a room leave', () => {
      const presence = createMockElement('presence', { from: `${ROOM}/oldnick`, type: 'unavailable' }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: { nick: 'newnick' } },
            { name: 'status', attrs: { code: '303' } },
            { name: 'status', attrs: { code: '110' } },
          ],
        },
      ])
      muc.handle(presence)

      // Old-nick occupant removed…
      expect(mockEmitSDK).toHaveBeenCalledWith('room:occupant-left', { roomJid: ROOM, nick: 'oldnick' })
      // …but the room is NOT flipped to "not joined".
      expect(mockEmitSDK).not.toHaveBeenCalledWith('room:joined', { roomJid: ROOM, joined: false })
      // Self rename also drops a timeline notice, flagged outgoing.
      expect(mockEmitSDK).toHaveBeenCalledWith('room:message', {
        isLiveArrival: true,
        roomJid: ROOM,
        message: expect.objectContaining({
          isOutgoing: true,
          systemEvent: { kind: 'nick-changed', oldNick: 'oldnick', newNick: 'newnick' },
        }),
        incrementUnread: false,
        incrementMentions: false,
      })
    })

    it('does not emit a system notice when the 303 carries no new nick', () => {
      const presence = createMockElement('presence', { from: `${ROOM}/bob`, type: 'unavailable' }, [
        {
          name: 'x',
          attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
          children: [
            { name: 'item', attrs: {} },
            { name: 'status', attrs: { code: '303' } },
          ],
        },
      ])
      muc.handle(presence)

      expect(mockEmitSDK).toHaveBeenCalledWith('room:occupant-left', { roomJid: ROOM, nick: 'bob' })
      expect(mockEmitSDK).not.toHaveBeenCalledWith('room:message', expect.anything())
    })

    it('confirms the rename on the new self-presence without re-running join completion', async () => {
      mockStores.room.getRoom.mockReturnValue(joinedRoom('oldnick'))
      const p = muc.changeNick(ROOM, 'newnick')
      muc.handle(selfPresence('newnick'))
      await p

      expect(mockEmitSDK).toHaveBeenCalledWith(
        'room:self-occupant',
        expect.objectContaining({ roomJid: ROOM, occupant: expect.objectContaining({ nick: 'newnick' }) }),
      )
      expect(mockEmitSDK).toHaveBeenCalledWith(
        'room:occupant-joined',
        expect.objectContaining({ occupant: expect.objectContaining({ nick: 'newnick' }) }),
      )
      // No full join completion: no room:joined toggle, no mucJoined side effects.
      expect(mockEmitSDK).not.toHaveBeenCalledWith('room:joined', { roomJid: ROOM, joined: true })
      expect(mockEmit).not.toHaveBeenCalledWith('mucJoined', expect.anything(), expect.anything())
    })

    it('rejects with conflict on an error presence and keeps the room joined', async () => {
      mockStores.room.getRoom.mockReturnValue(joinedRoom('oldnick'))
      const p = muc.changeNick(ROOM, 'taken')

      const errorPresence = createMockElement('presence', { from: `${ROOM}/taken`, type: 'error' }, [
        {
          name: 'error',
          attrs: { type: 'cancel' },
          children: [{ name: 'conflict', attrs: { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' } }],
        },
      ])
      muc.handle(errorPresence)

      await expect(p).rejects.toMatchObject({ condition: 'conflict' })
      // A failed rename must not mark the room as left — we're still in it under the old nick.
      expect(mockEmitSDK).not.toHaveBeenCalledWith(
        'room:updated',
        expect.objectContaining({ updates: expect.objectContaining({ joined: false }) }),
      )
    })
  })

  describe('directed presence priority (ejabberd representative session)', () => {
    const ROOM = 'room@conference.example.org'

    const joinedRoom = () => ({
      jid: ROOM,
      name: 'room',
      joined: true,
      isJoining: false,
      nickname: 'mynick',
      isBookmarked: true,
      occupants: new Map(),
      unreadCount: 0,
      mentionsCount: 0,
      typingUsers: new Set<string>(),
    })

    /**
     * ejabberd's mod_muc_room picks the "representative" session for a nick by
     * strictly-highest <priority>, tie → most recent joiner, and broadcasts only
     * that session's presence (including our own status-110 self-echo). Directed
     * presence with no <priority> reads as 0, so omitting it loses arbitration to
     * any later-joining client forever — the user's away/dnd never reaches the room.
     */
    const priorityOf = (presence: { getChildText: (name: string) => string | null }) =>
      presence.getChildText('priority')

    it('sends priority on presence updates to joined rooms', async () => {
      mockStores.room.joinedRooms.mockReturnValue([joinedRoom()])

      await muc.sendPresenceToRooms('away')

      const presence = mockSendStanza.mock.calls[0][0]
      expect(presence.attrs.to).toBe(`${ROOM}/mynick`)
      expect(presence.getChildText('show')).toBe('away')
      expect(priorityOf(presence)).toBe('50')
    })

    it('sends priority when joining a room', async () => {
      mockSendIQ.mockResolvedValue(createMockElement('iq', { type: 'result' }, []))
      mockStores.room.getRoom.mockReturnValue(undefined)

      await muc.joinRoom(ROOM, 'mynick')

      const presence = mockSendStanza.mock.calls[0][0]
      expect(priorityOf(presence)).toBe('50')
    })

    it('sends priority when changing nick', async () => {
      mockStores.room.getRoom.mockReturnValue(joinedRoom())

      const p = muc.changeNick(ROOM, 'newnick')
      muc.handle(
        createMockElement('presence', { from: `${ROOM}/newnick` }, [
          {
            name: 'x',
            attrs: { xmlns: 'http://jabber.org/protocol/muc#user' },
            children: [
              { name: 'item', attrs: { affiliation: 'member', role: 'participant' } },
              { name: 'status', attrs: { code: '110' } },
            ],
          },
        ]),
      )
      await p

      const presence = mockSendStanza.mock.calls[0][0]
      expect(priorityOf(presence)).toBe('50')
    })
  })
  describe('autojoinRoom', () => {
    const ROOM = 'team@conference.example.org'

    it('announces a join the user is not waiting on', async () => {
      vi.spyOn(muc, 'joinRoom').mockRejectedValue(
        new RoomJoinError(ROOM, 'conflict', 'cancel', 'Nickname is taken')
      )

      await muc.autojoinRoom(ROOM, 'mynick')

      expect(mockEmitSDK).toHaveBeenCalledWith('room:autojoin-error', {
        roomJid: ROOM,
        reason: 'nickname-taken',
        error: 'Nickname is taken',
        condition: 'conflict',
        errorType: 'cancel',
      })
    })

    it('absorbs the rejection so an unawaited call cannot go unhandled', async () => {
      vi.spyOn(muc, 'joinRoom').mockRejectedValue(new RoomJoinError(ROOM, 'forbidden'))

      await expect(muc.autojoinRoom(ROOM, 'mynick')).resolves.toBeUndefined()
    })

    it('reports a failure that carries no XMPP condition', async () => {
      vi.spyOn(muc, 'joinRoom').mockRejectedValue(new Error('socket closed'))

      await muc.autojoinRoom(ROOM, 'mynick')

      expect(mockEmitSDK).toHaveBeenCalledWith('room:autojoin-error', expect.objectContaining({
        error: 'socket closed',
        condition: 'undefined-condition',
      }))
    })

    it('stays silent when the rejoin succeeds', async () => {
      vi.spyOn(muc, 'joinRoom').mockResolvedValue(undefined)

      await muc.autojoinRoom(ROOM, 'mynick')

      expect(mockEmitSDK).not.toHaveBeenCalledWith('room:autojoin-error', expect.anything())
    })

    it('passes the join options through', async () => {
      const joinRoom = vi.spyOn(muc, 'joinRoom').mockResolvedValue(undefined)

      await muc.autojoinRoom(ROOM, 'mynick', { password: 'secret', knownFeatures: null })

      expect(joinRoom).toHaveBeenCalledWith(ROOM, 'mynick', { password: 'secret', knownFeatures: null })
    })
  })
})
