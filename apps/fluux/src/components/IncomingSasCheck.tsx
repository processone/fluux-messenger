import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useXMPPContext, type E2EEManager, type SasSession } from '@fluux/sdk'
import { useRosterStore } from '@fluux/sdk/react'
import { LiveSasController } from '@/e2ee/liveSasController'
import { useToastStore } from '@/stores/toastStore'
import { LiveVerifyPeerDialog } from './LiveVerifyPeerDialog'
import { ModalOverlay } from './ModalOverlay'

export function IncomingSasCheck() {
  const { client } = useXMPPContext()
  const { t } = useTranslation()
  const addToast = useToastStore((state) => state.addToast)
  const subscribe = useCallback((notify: () => void) => client.subscribe('e2ee:manager-ready', notify), [client])
  const snapshot = useCallback(() => client.e2ee, [client])
  const manager = useSyncExternalStore(subscribe, snapshot, () => null)
  const [requests, setRequests] = useState<SasSession[]>([])
  const [selected, setSelected] = useState<{ session: SasSession; controller: LiveSasController; manager: E2EEManager; failed: boolean } | null>(null)

  useEffect(() => {
    setRequests([])
    setSelected(null)
    if (!manager) return
    const stopRequest = manager.onSasRequest((session) => {
      setRequests((current) => current.some((item) => item.id === session.id && item.peer === session.peer) ? current : [...current, session])
    })
    const stopSession = manager.onSasSession((session) => {
      if (session.state !== 'ended') return
      setRequests((current) => current.filter((item) => item.id !== session.id || item.peer !== session.peer))
    })
    return () => { stopRequest(); stopSession() }
  }, [manager])

  const request = requests[0]
  const peer = selected?.session.peer ?? request?.peer
  const peerName = useRosterStore((state) => peer ? state.contacts.get(peer)?.name : undefined) || peer || ''
  const remove = (session: SasSession) => setRequests((current) => current.filter((item) => item.id !== session.id || item.peer !== session.peer))
  const decline = () => {
    if (!manager || !request) return
    remove(request)
    void manager.declineSasCheck(request.peer, request.id).catch(() => {})
    addToast('error', t('chat.verifyPeer.notCompleted'))
  }
  const accept = () => {
    if (!manager || !request) return
    remove(request)
    const controller = new LiveSasController(manager, request.peer, request.peerFingerprint)
    setSelected({ session: request, controller, manager, failed: false })
    void controller.accept(request).catch(() => {
      setSelected((current) => current?.controller === controller ? { ...current, failed: true } : current)
    })
  }

  if (selected && manager === selected.manager) return <LiveVerifyPeerDialog
    manager={manager} controller={selected.controller} peerJid={selected.session.peer} peerName={peerName}
    peerFingerprint={selected.session.peerFingerprint} peerIdentityId={selected.session.peerIdentityId}
    ownFingerprint={selected.session.ownFingerprint} incomingFailed={selected.failed}
    onClose={(reason) => { setSelected(null); if (!reason) addToast('error', t('chat.verifyPeer.notCompleted')) }}
    onSaved={() => { setSelected(null); addToast('success', t('chat.verifyPeer.confirmSuccess')) }}
  />
  if (selected || !request || !manager || manager.getSasCheck(request.peer)?.id !== request.id) return null
  return <ModalOverlay onClose={decline} width="max-w-sm" panelProps={{ role: 'dialog', 'aria-modal': true, 'aria-label': t('chat.verifyPeer.incomingTitle') }}>
    <div className="p-5">
      <h3 className="text-lg font-semibold text-fluux-text">{t('chat.verifyPeer.incomingTitle')}</h3>
      <p className="text-sm text-fluux-muted mt-2">{t('chat.verifyPeer.incomingBody', { name: peerName })}</p>
      <div className="flex justify-end gap-2 mt-5">
        <button type="button" onClick={decline} className="px-4 py-2 text-sm bg-fluux-hover rounded-lg">{t('events.decline')}</button>
        <button type="button" onClick={accept} className="px-4 py-2 text-sm bg-fluux-brand text-white rounded-lg">{t('common.accept')}</button>
      </div>
    </div>
  </ModalOverlay>
}
