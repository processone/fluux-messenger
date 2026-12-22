import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { getStorageScopeJid } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { acceptOmemoPlaintext, needsOmemoPlaintextWarning } from '@/e2ee/omemoPlaintextWarning'

/**
 * Asks before a message leaves unencrypted in a chat that uses OMEMO, which this device cannot read.
 * `confirm` says whether the send may go on: `true` at once when there is nothing to ask, otherwise a
 * promise. Leaving the chat while it asks counts as a refusal.
 *
 * @param peer The contact written to, or null for a room.
 */
export function useOmemoPlaintextConfirm(
  peer: string | null,
  client: Pick<XMPPClient, 'e2ee'> | undefined,
): { confirm: () => true | Promise<boolean>; dialog: ReactNode } {
  const { t } = useTranslation()
  const [asking, setAsking] = useState(false)
  const openPeer = useRef<string | null>(null)
  const pending = useRef<((send: boolean) => void) | null>(null)

  const answer = useCallback((send: boolean) => {
    pending.current?.(send)
    pending.current = null
    setAsking(false)
  }, [])

  useEffect(() => {
    openPeer.current = peer
    return () => {
      openPeer.current = null
      answer(false)
    }
  }, [peer, answer])

  const ask = async (peer: string, needed: Promise<boolean>) => {
    const account = getStorageScopeJid()
    if (!await needed) return true
    if (openPeer.current !== peer) return false
    const send = await new Promise<boolean>((resolve) => {
      pending.current = resolve
      setAsking(true)
    })
    if (!send || getStorageScopeJid() !== account) return false
    acceptOmemoPlaintext(account, peer)
    return true
  }

  const confirm = () => {
    const needed = peer !== null && needsOmemoPlaintextWarning(client?.e2ee ?? null, peer)
    return needed ? ask(peer, needed) : true
  }

  const dialog = asking ? (
    <ConfirmDialog
      variant="warning"
      title={t('chat.encryption.omemoPlaintext.title')}
      message={t('chat.encryption.omemoPlaintext.message')}
      confirmLabel={t('chat.encryption.omemoPlaintext.send')}
      onConfirm={() => answer(true)}
      onCancel={() => answer(false)}
    />
  ) : null

  return { confirm, dialog }
}
