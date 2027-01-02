import { useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Shield, ShieldAlert, ShieldCheck, ShieldOff, ShieldX } from 'lucide-react'
import type { IdentityTrustDecision, PeerIdentity } from '@fluux/sdk'
import { waitsOnlyForTrustData, type ContactKeyGroup, type ConversationEncryptionState } from '@/hooks/useConversationEncryptionState'
import { trustVisual } from '@/e2ee/trustVisual'
import { encryptionUnavailableCopy, type EncryptionUnavailableReason } from '@/e2ee/encryptionSendError'
import { OMEMO_ID } from '@/e2ee/omemoProtocolPreference'
import { ResetSessionButton } from '@/components/ResetSessionButton'

export interface SecurityTabProps {
  state: ConversationEncryptionState
  /** A trust decision the person chose on one key's row. The SDK listed it in that key's `allowedDecisions`. */
  onDecide: (protocolId: string, identity: PeerIdentity, decision: IdentityTrustDecision) => void
  /** Replace the session with one device. Offered for identities whose `canResetSession` is set. */
  onResetSession: (protocolId: string, identity: PeerIdentity) => Promise<void>
  onDisableEncryption: () => void
  onEnableEncryption: () => void
}

export function SecurityTab({
  state,
  onDecide,
  onResetSession,
  onDisableEncryption,
  onEnableEncryption,
}: SecurityTabProps) {
  const { t } = useTranslation()
  const detailsRef = useRef<HTMLDivElement>(null)
  const lastFocusedRef = useRef<Element | null>(null)

  // A key check replaces the controls, and removing the focused one drops focus to the page behind the dialog.
  // Keep it in the details, where Tab reaches what replaces it. A dialog in front owns focus until it closes.
  useLayoutEffect(() => {
    if (lastFocusedRef.current?.isConnected !== false || document.activeElement !== document.body) return
    const details = detailsRef.current
    const frontModal = [...document.querySelectorAll('[data-modal="true"]')].at(-1)
    if (!frontModal || frontModal.contains(details)) details?.focus({ preventScroll: true })
  })

  return (
    <div ref={detailsRef} onFocus={(event) => { lastFocusedRef.current = event.target }} role="group" aria-label={t('contacts.securityDetailsTitle')} tabIndex={-1} className="no-focus-ring px-4 py-4 md:px-6 md:py-5">
      <div className="space-y-3 max-w-md mx-auto">
        {state.kind === 'checking' && (
          <>
            <ExplanationPanel
              icon={<Loader2 className="size-5 text-fluux-muted animate-spin flex-shrink-0" />}
              title={t('chat.encryption.checking')}
              tone="neutral"
            />
            {state.listError && <ListError retry={state.listError.retry} />}
          </>
        )}

        {state.kind === 'blocked' && (
          <ExplanationPanel
            icon={<ShieldAlert className={`size-5 ${trustVisual('keyChanged').colorClass} flex-shrink-0`} />}
            title={t('chat.encryption.blocked')}
            tone="warning"
          />
        )}

        {state.kind === 'rejected' && (
          <>
            <ExplanationPanel
              icon={<ShieldX className={`size-5 ${trustVisual('rejected').colorClass} flex-shrink-0`} />}
              title={t(state.distrusted ? 'contacts.encryption.distrustedTitle' : 'contacts.encryption.rejectedTitle')}
              description={rejectedExplanation(state, t)}
              tone="danger"
            />
            {state.listError && <ListError retry={state.listError.retry} />}
            {!state.distrusted && !state.groups?.some((group) => group.identities.length > 0) && (
              <div className="space-y-2">
                {state.reasons.map((r, i) => (
                  <div key={i} className="rounded-lg bg-fluux-bg/40 px-3 py-2">
                    <div className="text-xs font-medium text-fluux-text">
                      {t(`chat.encryption.rejectionCode.${r.code}`)}
                    </div>
                    <code className="block text-xs font-mono text-fluux-muted mt-0.5 break-all">
                      {r.detail}
                    </code>
                  </div>
                ))}
              </div>
            )}
            {state.groups && <IdentityGroups groups={state.groups} onDecide={onDecide} onResetSession={onResetSession} />}
          </>
        )}

        {state.kind === 'listUnavailable' && (
          <>
            <ListError reason={state.reason} retry={state.retry} />
            {state.listError && <ListError retry={state.listError.retry} />}
            {state.groups && <IdentityGroups groups={state.groups} onDecide={onDecide} onResetSession={onResetSession} />}
          </>
        )}

        {state.kind === 'unsupported' && state.listError && <ListError retry={state.listError.retry} />}

        {state.kind === 'unsupported' && !state.listError && (
          <>
            <ExplanationPanel
              icon={<ShieldOff className="size-5 text-fluux-muted flex-shrink-0" />}
              {...unsupportedExplanation(state, t)}
              tone="neutral"
            />
            {state.groups && <IdentityGroups groups={state.groups} onDecide={onDecide} onResetSession={onResetSession} />}
          </>
        )}

        {state.kind === 'keyLocked' && (
          <>
            <ExplanationPanel
              icon={<ShieldAlert className="size-5 text-fluux-muted flex-shrink-0" />}
              title={t('chat.encryption.keyLocked')}
              description={t('chat.encryption.keyLockedTooltip')}
              tone="neutral"
            />
            {state.listError && <ListError retry={state.listError.retry} />}
            {state.groups && <IdentityGroups groups={state.groups} locked onDecide={onDecide} onResetSession={onResetSession} />}
          </>
        )}

        {state.kind === 'plaintextForced' && (
          <>
            <ExplanationPanel
              icon={<ShieldOff className="size-5 text-fluux-muted flex-shrink-0" />}
              title={t('contacts.encryption.disabledByYouTitle')}
              description={t('contacts.encryption.disabledByYouDescription')}
              tone="neutral"
            />
            {state.loading && <ExplanationPanel icon={<Loader2 className="size-5 text-fluux-muted animate-spin flex-shrink-0" />} title={t('chat.encryption.checking')} tone="neutral" />}
            {state.listError && <ListError retry={state.listError.retry} />}
            {state.groups && <IdentityGroups groups={state.groups} plaintext onDecide={onDecide} onResetSession={onResetSession} />}
            <button
              type="button"
              onClick={onEnableEncryption}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-fluux-bg hover:bg-fluux-hover text-fluux-text border border-fluux-border rounded-lg transition-colors text-sm min-h-[44px]"
            >
              <Shield className="size-4" />
              {t('chat.encryption.enableEncryption')}
            </button>
          </>
        )}

        {state.kind === 'disabled' && (
          <ExplanationPanel
            icon={<ShieldOff className="size-5 text-fluux-muted flex-shrink-0" />}
            title={t('contacts.encryption.unavailableNowTitle')}
            description={t('contacts.encryption.unavailableNowDescription')}
            tone="neutral"
          />
        )}

        {state.kind === 'encrypted' && (
          <>
            <ExplanationPanel
              icon={
                state.trust === 'verified' ? (
                  <ShieldCheck className={`size-5 ${trustVisual('verified').colorClass} flex-shrink-0`} />
                ) : (
                  <Shield className="size-5 text-fluux-muted flex-shrink-0" />
                )
              }
              title={
                state.trust === 'verified'
                  ? t('contacts.encryption.verified')
                  : t('contacts.encryption.tofu')
              }
              description={state.partlyVerified ? t('chat.encryption.unverifiedKeysetTooltip') : undefined}
              tone={state.trust === 'verified' ? 'success' : 'neutral'}
            />

            {state.listError && <ListError retry={state.listError.retry} />}
            <IdentityGroups groups={state.groups ?? []} onDecide={onDecide} onResetSession={onResetSession} />

            <button
              type="button"
              onClick={onDisableEncryption}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-fluux-bg hover:bg-fluux-hover text-fluux-muted border border-fluux-border rounded-lg transition-colors text-sm min-h-[44px]"
            >
              <ShieldOff className="size-4" />
              {t('contacts.encryption.disableForContact')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** What happens to messages when no key can receive them, or nothing while a check that decides it could not finish. */
function rejectedExplanation(
  state: Extract<ConversationEncryptionState, { kind: 'rejected' }>,
  t: (key: string) => string,
): string | undefined {
  if (state.distrusted) return t('contacts.encryption.distrustedDescription')
  if (state.listError) return undefined
  // OMEMO stays chosen and refuses to send, whether or not a key of theirs was ever known.
  if (state.groups?.some((group) => group.inUse && group.protocolId === OMEMO_ID)) return t('contacts.encryption.omemoUnreachableDescription')
  return t(state.plaintextBlocked ? 'contacts.encryption.plaintextBlockedDescription' : 'contacts.encryption.rejectedDescription')
}

/**
 * What happens to messages when no method can encrypt to the contact: they go
 * out unencrypted, the send policy refuses that, every key waits for the user's
 * decision, or every key waits for trust data of an earlier version or of the
 * account's other devices, which needs no decision.
 */
function unsupportedExplanation(
  state: Extract<ConversationEncryptionState, { kind: 'unsupported' }>,
  t: (key: string) => string,
): { title: string; description: string } {
  if (!state.needsDecision) {
    return {
      title: t('contacts.encryption.notAvailableTitle'),
      description: t(state.plaintextBlocked ? 'contacts.encryption.plaintextBlockedDescription' : 'contacts.encryption.notAvailableDescription'),
    }
  }
  if (waitsOnlyForTrustData(state)) {
    return { title: t('contacts.encryption.trustPendingTitle'), description: t('contacts.encryption.trustPendingDescription') }
  }
  return { title: t('contacts.encryption.needsDecisionTitle'), description: t('contacts.encryption.needsDecisionDescription') }
}

function ListError({ retry, reason }: { retry?: () => void; reason?: EncryptionUnavailableReason }) {
  const { t } = useTranslation()
  const copy = encryptionUnavailableCopy(reason)
  return (
    <>
      <ExplanationPanel
        icon={<ShieldAlert className={`size-5 ${trustVisual('keyChanged').colorClass} flex-shrink-0`} />}
        title={t(copy.title)}
        description={copy.description ? t(copy.description) : undefined}
        tone="warning"
      />
      {retry && <button
        type="button"
        onClick={retry}
        className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-fluux-bg hover:bg-fluux-hover text-fluux-text border border-fluux-border rounded-lg transition-colors text-sm min-h-[44px]"
      >
        {t('contacts.encryption.tryAgain')}
      </button>}
    </>
  )
}

/** Every method's keys for the contact, whatever the conversation's own state. */
function IdentityGroups({
  groups,
  locked = false,
  plaintext = false,
  onDecide,
  onResetSession,
}: {
  groups: ContactKeyGroup[]
  /** The own key is locked: sending needs an unlock first. */
  locked?: boolean
  plaintext?: boolean
  onDecide: SecurityTabProps['onDecide']
  onResetSession: SecurityTabProps['onResetSession']
}) {
  return (
    <>
      {groups.map((group) => (
        <IdentityGroup key={group.protocolId} group={group} showInUse={groups.length > 1} locked={locked} plaintext={plaintext} onDecide={onDecide} onResetSession={onResetSession} />
      ))}
    </>
  )
}

interface IdentityGroupProps {
  group: ContactKeyGroup
  /** Mark the method in use; only useful when the contact has more than one method. */
  showInUse: boolean
  locked: boolean
  plaintext: boolean
  onDecide: SecurityTabProps['onDecide']
  onResetSession: SecurityTabProps['onResetSession']
}

/** One encryption method's keys for the contact, one row per key. */
function IdentityGroup({ group, showInUse, locked, plaintext, onDecide, onResetSession }: IdentityGroupProps) {
  const { t } = useTranslation()
  return (
    <section aria-label={group.displayName} className="space-y-2">
      <h3 className="flex items-center gap-2 px-1 text-xs font-medium text-fluux-muted">
        {group.displayName}
        {showInUse && group.inUse && (
          <span className="rounded bg-fluux-bg/60 px-1.5 py-0.5 text-[11px] text-fluux-text">
            {t('contacts.encryption.methodInUse')}
          </span>
        )}
      </h3>
      {group.retry && <ListError retry={group.retry} />}
      {group.identities.map((identity) => (
        <IdentityRow key={identity.id} protocolId={group.protocolId} identity={identity} inUse={group.inUse} locked={locked} plaintext={plaintext} onDecide={onDecide} onResetSession={onResetSession} />
      ))}
    </section>
  )
}

function IdentityRow({
  protocolId,
  identity,
  inUse,
  locked,
  plaintext,
  onDecide,
  onResetSession,
}: {
  protocolId: string
  identity: PeerIdentity
  /** False for a method the conversation would not use now. */
  inUse: boolean
  /** The own key is locked, so no message is sent until it is unlocked. */
  locked: boolean
  plaintext: boolean
  onDecide: SecurityTabProps['onDecide']
  onResetSession: SecurityTabProps['onResetSession']
}) {
  const { t } = useTranslation()
  const visual = trustVisual(identity.trust)
  const omemo = protocolId === OMEMO_ID
  const inactive = omemo && 'inactiveSince' in identity && identity.inactiveSince !== undefined
  const decisions = omemo ? identity.allowedDecisions.filter((decision) => decision !== 'tofu') : identity.allowedDecisions
  return (
    <div className="rounded-lg bg-fluux-bg/40 px-3 py-2 space-y-1.5" data-testid="identity-row">
      <div className="flex items-center justify-between gap-2">
        <span className={`text-xs font-medium ${visual.colorClass}`}>
          {/* A key waiting for trust data of an earlier version or of the
              account's other devices needs no decision yet: say what it waits for. */}
          {identity.notUsedReason === 'trust-pending'
            ? t('contacts.encryption.trustPendingTitle')
            : t(`contacts.encryption.keyTrust.${identity.trust}`)}
        </span>
        {(identity.label || (omemo && identity.version)) && <span className="text-xs text-fluux-muted truncate">
          {[identity.label, omemo && (identity.version === 'legacy' || identity.version === 'omemo2')
            ? t(`settings.encryption.omemoDevices.protocol.${identity.version}`) : undefined].filter(Boolean).join(' · ')}
        </span>}
      </div>
      {identity.fingerprint && (
        <code className="block text-xs font-mono text-fluux-text break-all leading-relaxed">
          {formatFingerprint(identity.fingerprint)}
        </code>
      )}
      {(inactive || identity.usedForEncryption || !plaintext || identity.notUsedReason) && <div className="text-xs text-fluux-muted">
        {inactive ? t('settings.encryption.omemoDevices.inactive') : identity.usedForEncryption
          ? t(
              !inUse
                ? 'contacts.encryption.wouldReceiveMessages'
                : locked
                  ? 'contacts.encryption.receivesWhenUnlocked'
                  : 'contacts.encryption.receivesMessages',
            )
          : plaintext
            ? t(`contacts.encryption.notUsedReason.${identity.decisionReason ?? identity.notUsedReason}`)
            : `${t('contacts.encryption.receivesNoMessages')}${
                identity.notUsedReason ? `: ${t(`contacts.encryption.notUsedReason.${identity.decisionReason ?? identity.notUsedReason}`)}` : ''
              }`}
      </div>}
      {identity.problem && (
        <div className="text-xs">
          <div className="text-fluux-error">
            {t(`chat.encryption.rejectionCode.${identity.problem.code}`, { defaultValue: identity.problem.code })}
          </div>
          {identity.problem.detail && (
            <code className="block font-mono text-fluux-muted mt-0.5 break-all">{identity.problem.detail}</code>
          )}
        </div>
      )}
      {decisions.length > 0 && (
        <div className="flex flex-col gap-1.5 pt-1">
          {decisions.map((decision) => (
            <DecisionButton
              key={decision}
              decision={decision}
              verified={identity.trust === 'verified'}
              omemo={omemo}
              onClick={() => onDecide(protocolId, identity, decision)}
            />
          ))}
        </div>
      )}
      {identity.canResetSession && <ResetSessionButton detail={`#${identity.id}`} onReset={() => onResetSession(protocolId, identity)} />}
    </div>
  )
}

function DecisionButton({
  decision,
  verified,
  omemo,
  onClick,
}: {
  decision: IdentityTrustDecision
  verified: boolean
  omemo: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  const neutral = 'bg-fluux-bg hover:bg-fluux-hover text-fluux-text border border-fluux-border'
  const danger = 'bg-fluux-red/10 hover:bg-fluux-red/20 text-fluux-error border border-fluux-red'
  const config =
    decision === 'accept-downgrade'
      ? { icon: <ShieldAlert className="size-4" />, label: t('contacts.encryption.acceptDowngradeButton'), style: danger }
      : decision === 'verified'
      ? { icon: <ShieldCheck className="size-4" />, label: t(omemo ? 'settings.encryption.omemoDevices.trust' : 'contacts.encryption.verifyButton'), style: neutral }
      : decision === 'untrusted'
        ? { icon: <ShieldX className="size-4" />, label: t(omemo ? 'settings.encryption.omemoDevices.dontTrust' : 'contacts.encryption.distrustButton'), style: danger }
        : verified
          ? { icon: <ShieldOff className="size-4" />, label: t('contacts.encryption.removeVerification'), style: danger }
          : { icon: <Shield className="size-4" />, label: t('contacts.encryption.trustButton'), style: neutral }
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full flex items-center justify-center gap-2 px-4 py-2 rounded-lg transition-colors text-sm min-h-[44px] ${config.style}`}
    >
      {config.icon}
      {config.label}
    </button>
  )
}

interface ExplanationPanelProps {
  icon: React.ReactNode
  title: string
  description?: string
  tone: 'success' | 'neutral' | 'warning' | 'danger'
}

function ExplanationPanel({ icon, title, description, tone }: ExplanationPanelProps) {
  const bg =
    tone === 'success'
      ? 'bg-green-500/10'
      : tone === 'danger'
        ? 'bg-red-500/10'
        : tone === 'warning'
          ? 'bg-yellow-500/10'
          : 'bg-fluux-bg/40'
  const titleColor =
    tone === 'danger'
      ? 'text-fluux-error'
      : tone === 'warning'
        ? 'text-fluux-yellow'
        : 'text-fluux-text'
  return (
    <div className={`flex items-start gap-3 px-3 py-3 rounded-lg ${bg}`}>
      <div className="mt-0.5">{icon}</div>
      <div className="flex-1 min-w-0">
        <div className={`text-sm font-medium ${titleColor}`}>{title}</div>
        {description && (
          <p className="text-xs text-fluux-muted mt-1 leading-relaxed">{description}</p>
        )}
      </div>
    </div>
  )
}

export function formatFingerprint(fp: string): string {
  return fp.match(/.{1,4}/g)?.join(' ') ?? fp
}
