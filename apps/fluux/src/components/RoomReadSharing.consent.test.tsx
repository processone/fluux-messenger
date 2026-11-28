import 'fake-indexeddb/auto'
import { webcrypto } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { client } from '@xmpp/client'
import type { ModuleDependencies } from '../../../../packages/fluux-sdk/src/core/modules/BaseModule'
import { SharedRoomReadMarkers } from '../../../../packages/fluux-sdk/src/core/modules/SharedRoomReadMarkers'
import { ROOM_READ_MARKERS_STORAGE_KEY } from '../../../../packages/fluux-sdk/src/core/modules/RoomReadMarkers'
import { createPresenceReader } from '../../../../packages/fluux-sdk/src/core/presenceReader'
import { isolatedStorageFixture, room, PUBSUB } from '../../../../packages/fluux-sdk/src/core/modules/fixtures/roomReadPreferenceServer'
import en from '../i18n/locales/en.json'
import { RoomReadSharing } from './RoomReadMarkers'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear() })

// Intent: an attempted first On with refused birth storage shows the existing save warning and publishes no choice.
it('shows the save warning when only the first consent birth write is refused', async () => {
  localStorage.clear()
  vi.stubGlobal('crypto', webcrypto)
  const transport = client({ service: 'ws://127.0.0.1:5287/ws', domain: 'localhost', username: 'alice' })
  const server = isolatedStorageFixture()
  const sendIQ = vi.fn<ModuleDependencies['sendIQ']>(async iq => server.respond(iq))
  const deps: ModuleDependencies = { stores: null, presence: createPresenceReader(), getCurrentJid: () => 'alice@localhost/browser',
    getXmpp: () => transport, sendIQ, sendStanza: async () => {}, emit: () => {}, emitSDK: () => {} }
  const write = localStorage.setItem.bind(localStorage)
  vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (key.startsWith(ROOM_READ_MARKERS_STORAGE_KEY + ':birth:')) throw new DOMException('Storage refused', 'QuotaExceededError')
    write(key, value)
  })
  const markers = new SharedRoomReadMarkers(deps)
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } })
  const view = render(<I18nextProvider i18n={i18n}><RoomReadSharing markers={markers} roomJid={room} /></I18nextProvider>)
  try {
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: en.readMarkers.shareInRoom }))
    expect(await screen.findByRole('alert')).toHaveTextContent(en.readMarkers.saveFailed)
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false')
    expect(sendIQ.mock.calls.filter(([iq]) => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB))).toHaveLength(0)
  } finally { view.unmount(); markers.cancelPending() }
})
