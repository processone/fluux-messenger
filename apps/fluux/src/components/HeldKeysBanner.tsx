import { useTranslation } from 'react-i18next'
import { AlertTriangle, ShieldCheck } from 'lucide-react'
import { hasDowngradedKey, waitsOnlyForTrustData, type ConversationEncryptionState } from '@/hooks/useConversationEncryptionState'

interface HeldKeysBannerProps {
  /** The conversation's encryption state. */
  state: ConversationEncryptionState
  /** The contact's display name. */
  peerName: string
  /** Open the contact's Security details, where each key can be trusted. */
  onReview?: () => void
}

type Notice = 'downgraded' | 'partial' | 'all' | 'pendingPartial' | 'pendingAll' | 'distrusted'

/**
 * Why some or all of a contact's keys receive no messages.
 *
 * - `downgraded`: a key is only offered the older version of a protocol whose newer
 *   version it is known to support, so it waits for the person to allow that.
 * - `partial`: the contact is verified and announced a new key; it waits for
 *   a decision while the other keys keep receiving messages.
 * - `all`: every key the contact announces waits for a decision, so nothing
 *   can be sent.
 * - `pendingPartial`, `pendingAll`: the same, where every waiting key waits
 *   for trust data the app tries again on its own to get: the trust data of
 *   an earlier version, still being moved, or the keys the account's other
 *   devices hold, not read yet on this device.
 * - `distrusted`: the person refused every key the contact announces, so
 *   nothing can be sent.
 */
export function heldKeysNotice(state: ConversationEncryptionState): Notice | null {
  if (hasDowngradedKey(state)) return 'downgraded'
  if (state.kind === 'encrypted' && (state.waiting ?? 0) > 0) return waitsOnlyForTrustData(state) ? 'pendingPartial' : 'partial'
  if (state.kind === 'unsupported' && state.needsDecision) return waitsOnlyForTrustData(state) ? 'pendingAll' : 'all'
  if (state.kind === 'rejected' && state.distrusted) return 'distrusted'
  return null
}

/** Explains in the conversation why a contact's keys are held, with a way to review them. */
export function HeldKeysBanner({ state, peerName, onReview }: HeldKeysBannerProps) {
  const { t } = useTranslation()
  const notice = heldKeysNotice(state)
  if (!notice) return null

  // When every key is held, no strategy may be in use. Keep the method
  // that requested the decision and ignore other methods' device history.
  const group = (notice === 'partial' || notice === 'all') &&
    (state.kind === 'encrypted' || state.kind === 'unsupported')
    ? state.groups?.find(g => state.protocolId ? g.protocolId === state.protocolId : g.inUse)
    : undefined
  const reasons = new Set(group?.identities.flatMap(identity =>
    identity.notUsedReason === 'awaiting-decision' && identity.decisionReason ? [identity.decisionReason] : []))

  return (
    <div
      role="alert"
      className="mx-1 mt-1 mb-2 flex items-start gap-2 px-3 py-2 rounded-lg border border-yellow-500/30 bg-yellow-500/10"
    >
      <AlertTriangle className="size-4 text-fluux-yellow flex-shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0">
        <p className="text-sm text-fluux-text leading-snug">
          {reasons.size ? (
            <>
              <bdi>{peerName}</bdi>
              {[...reasons].map(reason => (
                <span key={reason} className="block">{t(`contacts.encryption.notUsedReason.${reason}`)}</span>
              ))}
              <span className="block">{t(notice === 'all'
                ? 'contacts.encryption.needsDecisionDescription'
                : 'contacts.encryption.receivesNoMessages')}</span>
            </>
          ) : t(`chat.encryption.heldKeys.${notice}`, { name: peerName })}
        </p>
        {onReview && (
          <button
            type="button"
            onClick={onReview}
            className="flex items-center gap-1.5 mt-2 px-3 py-1 text-xs font-medium bg-fluux-hover text-fluux-text hover:bg-fluux-active rounded transition-colors"
          >
            <ShieldCheck className="size-3.5" />
            {t('chat.encryption.heldKeys.review')}
          </button>
        )}
      </div>
    </div>
  )
}
