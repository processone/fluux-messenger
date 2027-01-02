import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useXMPPContext } from '@fluux/sdk'
import { ResetSessionButton } from './ResetSessionButton'

const emptySubscribe = () => () => {}

export function SessionRepairNotice({ account, conversation }: { account: string; conversation: string }) {
  const { t } = useTranslation()
  const { client } = useXMPPContext()
  const manager = client?.e2ee
  const repairs = manager?.sessionRepairs
  const offers = useSyncExternalStore(repairs?.subscribe ?? emptySubscribe, () => repairs?.snapshot())
  if (!repairs || !manager || manager.getAccountJid() !== account) return null
  const visible = offers?.filter(offer => offer.conversation === conversation)
  if (!visible?.length) return null

  return (
    <div role="status" className="max-h-36 overflow-y-auto border-b border-fluux-border px-4 text-sm text-fluux-text">
      {visible.map(offer => {
        const { device } = offer
        const detail = `${device.jid} · ${device.version === 'legacy' ? 'OMEMO' : 'OMEMO 2'} · #${device.deviceId}`
        return (
          <div key={JSON.stringify([account, conversation, detail])} className="flex items-center justify-between gap-3">
            <span className="break-all">{t('chat.encryption.couldNotDecryptUnreadable')} · <bdi dir="ltr">{detail}</bdi></span>
            <ResetSessionButton detail={detail} onReset={async () => {
              if (client.e2ee !== manager || manager.getAccountJid() !== account || !await repairs.confirm(offer)) {
                throw new Error('Session repair unavailable')
              }
            }} />
          </div>
        )
      })}
    </div>
  )
}
