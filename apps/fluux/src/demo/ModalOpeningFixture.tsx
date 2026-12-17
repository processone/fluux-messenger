import { useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { XMPPProvider, consoleStore, connectionStore } from '@fluux/sdk'
import { ShortcutHelp } from '../components/ShortcutHelp'
import { UpdateModal } from '../components/UpdateModal'
import { AvatarCropModal } from '../components/AvatarCropModal'
import { AvatarLightbox } from '../components/AvatarLightbox'
import { MessageReactorsSheet } from '../components/conversation/MessageReactorsSheet'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { JoinRoomModal } from '../components/JoinRoomModal'
import { ModalOverlay } from '../components/ModalOverlay'
import type { ShortcutDefinition } from '../hooks/useKeyboardShortcuts'

const shortcuts: ShortcutDefinition[] = [
  { key: '?', modifiers: ['ctrl'], description: 'shortcuts.showKeyboardShortcuts', category: 'general', action: () => {} },
  { key: 'F12', modifiers: [], description: 'shortcuts.toggleXmppConsole', category: 'general', action: () => {} },
]
import type { UpdateState } from '../hooks/useAutoUpdate'

export const openingCases = ['shortcuts', 'update', 'busy', 'ready', 'editor', 'preview', 'fallback', 'reactions', 'empty', 'confirmation', 'form', 'nested'] as const
export type OpeningCase = typeof openingCases[number]

function Fixture() {
  const [view, setView] = useState<OpeningCase | null>(null)
  const [revision, setRevision] = useState(0)
  const [nested, setNested] = useState(false)
  const close = () => setView(null)
  const state: UpdateState = {
    available: true, version: '0.19.0', releaseNotes: '### Fixed' + '\n- **Keyboard** accessibility improvements.'.repeat(24),
    checking: false, downloading: view === 'busy', downloaded: view === 'ready', progress: 42 + revision, error: null,
  }
  return <>
    <div className="fixed top-4 left-4 z-40 bg-fluux-bg text-fluux-text p-4">
      {openingCases.map(name => <button type="button" className="p-2" key={name} onClick={() => setView(name)}>Open {name}</button>)}
      <output aria-label="Revision">{revision}</output>
    </div>
    <div onClick={() => setRevision(value => value + 1)} id="rerender-fixture" hidden />
    {view === 'shortcuts' && <ShortcutHelp shortcuts={shortcuts} onClose={close} />}
    {(view === 'update' || view === 'busy' || view === 'ready') && <UpdateModal state={state} onDownload={() => setView('busy')} onRelaunch={() => {}} onDismiss={close} />}
    {view === 'editor' && <AvatarCropModal isOpen onClose={close} onSave={async () => {}} />}
    {(view === 'preview' || view === 'fallback') && <AvatarLightbox identifier="alice@example.com" name="Alice" avatarUrl={view === 'preview' ? '/demo/avatar-emma.webp' : undefined} onClose={close} />}
    {view === 'form' && <JoinRoomModal onClose={close} />}
    {view === 'nested' && <ModalOverlay onClose={close} panelProps={{ role: 'dialog', 'aria-label': 'Parent dialog' }}>
      <button type="button" onClick={() => setNested(true)}>Open nested shortcuts</button>
      {nested && <ShortcutHelp shortcuts={shortcuts} onClose={() => setNested(false)} />}
    </ModalOverlay>}
    {view === 'confirmation' && <ConfirmDialog title="Delete conversation" message="Delete this conversation?" confirmLabel="Delete" onConfirm={close} onCancel={close} />}
    {(view === 'reactions' || view === 'empty') && <MessageReactorsSheet reactions={view === 'empty' ? {} : { '👍': ['alice@example.com'], '❤️': ['bob@example.com'] }} initialEmoji="❤️" getReactorName={id => id.split('@')[0]} onClose={close} />}
  </>
}

export function openServerConsole() {
  connectionStore.getState().setServerInfo({ domain: 'fluux.chat', identities: [{ category: 'server', type: 'im', name: 'ejabberd' }], features: ['urn:xmpp:mam:2'] })
  consoleStore.getState().setOpen(true)
}

export function mountModalOpeningFixture(client: ComponentProps<typeof XMPPProvider>['client']) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  root.render(<XMPPProvider client={client}><Fixture /></XMPPProvider>)
  return () => { root.unmount(); host.remove() }
}
