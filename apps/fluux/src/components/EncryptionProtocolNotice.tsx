import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { dismissProtocolSwitch, OMEMO_ID, recordProtocolSelection, useProtocolSwitch } from '@/e2ee/omemoProtocolPreference'

export function EncryptionProtocolNotice({ account, peer, protocol }: { account: string; peer: string; protocol: string }) {
  const { t } = useTranslation()
  const selection = useProtocolSwitch(account, peer)
  useEffect(() => { recordProtocolSelection(account, peer, protocol) }, [account, peer, protocol])
  if (!selection?.previous || selection.current !== protocol) return null
  const name = (id: string) => id === OMEMO_ID ? 'OMEMO 2' : 'OpenPGP'
  return (
    <div role="status" className="mx-4 mt-2 flex items-center justify-between gap-3 rounded-lg bg-fluux-hover px-3 py-2 text-sm text-fluux-text">
      <p>{t('chat.encryption.protocolChanged', { previous: name(selection.previous), current: name(selection.current) })}</p>
      <button type="button" className="shrink-0 rounded p-1 hover:bg-fluux-active" aria-label={t('common.close')}
        onClick={() => dismissProtocolSwitch(account, peer)}><X className="size-4" aria-hidden="true" /></button>
    </div>
  )
}
