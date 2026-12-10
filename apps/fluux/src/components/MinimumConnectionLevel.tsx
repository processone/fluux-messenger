import { useId, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { connectionStore, useConnection, useXMPPContext, validateBareJid } from '@fluux/sdk'
import { platform } from '@/platform'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { useAvailableMinimumLevels, useNativeLevelsPending } from '@/utils/nativeMinimumLevels'
import { canonicalAccount, commitConnectionMinimum, connectionMinimumForDisplay, subscribeConnectionMinimum } from '@/utils/connectionMinimum'
import { minimumRefusal } from '@/utils/minimumRefusal'
import { TlsLevelHelp } from './TlsLevelHelp'

function useSavedMinimum(jid: string): number {
  return useSyncExternalStore(subscribeConnectionMinimum, () => connectionMinimumForDisplay(jid))
}

export function MinimumLevelSelect({ value, onChange, disabled = false }: {
  value: number
  onChange: (value: number) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const id = useId()
  const available = useAvailableMinimumLevels()
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="block text-sm font-medium text-fluux-text">{t('connectionMinimum.label')}</label>
      <select id={id} value={value} onChange={event => onChange(Number(event.target.value))} disabled={disabled}
        className="w-full rounded-lg border border-fluux-muted/30 bg-fluux-bg px-3 py-2 text-sm text-fluux-text disabled:opacity-50">
        {value === -1 && <option value={-1} disabled>{t('connectionMinimum.invalid')}</option>}
        {[0, 1, 2, 3].filter(level => level === 0 || level === value || available.includes(level)).map(level => <option key={level} value={level}>{level === 0 ? t('connectionMinimum.none') : level === 3 ? t('connectionMinimum.only') : t('connectionMinimum.atLeast', { level })}</option>)}
      </select>
      <p className="text-xs text-fluux-muted">{t('connectionMinimum.description')}</p>
      <TlsLevelHelp minimum />
    </div>
  )
}

/**
 * A refused save leaves the earlier level in force, unless the account address itself cannot hold
 * a level; the cause stays available for support.
 */
function MinimumNotSaved({ cause }: { cause: string }) {
  const { t } = useTranslation()
  return <div role="alert" className="text-sm text-fluux-error">
    <p>{t(minimumRefusal(cause) === 'account' ? 'connectionMinimum.accountAddress' : 'connectionMinimum.notSaved')}</p>
    <details className="break-words">
      <summary>{t('errorBoundary.technicalDetails')}</summary>
      <p>{cause}</p>
    </details>
  </div>
}

export function LoginMinimumConnectionLevel({ jid, disabled }: { jid: string; disabled: boolean }) {
  const value = useSavedMinimum(jid)
  const available = useMinimumSelectorAvailable(jid)
  const [error, setError] = useState('')
  if (!available) return null
  return <div>
    <MinimumLevelSelect value={value} disabled={disabled || !validateBareJid(jid.trim()).valid}
      onChange={value => {
        commitConnectionMinimum(jid, value).then(() => setError(''), failure => setError(String(failure)))
      }} />
    {error && <MinimumNotSaved cause={error} />}
  </div>
}

export function AccountMinimumConnectionLevel() {
  const { t } = useTranslation()
  const { jid, isConnected, isConnecting } = useConnection()
  const { client } = useXMPPContext()
  const [draft, setDraft] = useState<{ jid: string; value: number } | null>(null)
  const [error, setError] = useState('')
  // An attempt waiting for the native answer has sent nothing; the floor stays changeable.
  const nativeLevelsPending = useNativeLevelsPending()
  const busy = isConnecting && !nativeLevelsPending
  const saved = useSavedMinimum(jid ?? '')
  const available = useMinimumSelectorAvailable(jid ?? '')
  const value = draft?.jid === jid ? draft.value : saved
  if (!available) return null
  return <div className="px-4 py-3 space-y-3">
    <MinimumLevelSelect value={value} disabled={!jid || busy}
      onChange={value => { if (jid) setDraft({ jid, value }) }} />
    <button type="button" disabled={!jid || busy || value < 0 || value === saved}
      className="rounded-lg bg-fluux-brand px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
      onClick={() => {
        if (!jid || busy) return
        commitConnectionMinimum(jid, value).then(() => {
          setError('')
          // The save may finish after these settings closed or another account signed in: the SDK's
          // current account decides, and only the one that asked reconnects.
          const current = connectionStore.getState().jid
          if (current && canonicalAccount(current) === canonicalAccount(jid)) {
            setDraft(null)
            client.connection.reconnectForPolicyChange()
          }
        }, failure => setError(String(failure)))
      }}>{t(isConnected ? 'connectionMinimum.saveReconnect' : 'common.save')}</button>
    {error && <MinimumNotSaved cause={error} />}
  </div>
}

/**
 * Whether the selector belongs on a screen for an address. The web build never applies a
 * minimum to sign-in, so it never shows one, whatever its storage holds. Elsewhere Advanced
 * mode reveals it when the build lists a numbered level, and a saved level (1-3, invalid or
 * unreadable) keeps it visible so it can be changed explicitly even with Advanced mode off.
 */
export function minimumSelectorWanted(input: { web: boolean; advancedMode: boolean; levelsListed: boolean; saved: number }): boolean {
  if (input.web) return false
  return (input.advancedMode && input.levelsListed) || input.saved !== 0
}

/**
 * The rule above, kept true once met: turning Advanced mode off, or a cleared level, must not pull
 * the selector from under a person who just used it. It stays until the screen unmounts or the
 * address changes. Compared by the typed address, ignoring case and outer spaces; an unfinished address cannot be canonicalized.
 */
export function useMinimumSelectorAvailable(jid: string): boolean {
  const available = useAvailableMinimumLevels()
  const saved = useSavedMinimum(jid)
  const advancedMode = useAdvancedModeStore((s) => s.advancedMode)
  const wanted = minimumSelectorWanted({ web: platform().shell === 'web', advancedMode, levelsListed: available.length > 0, saved })
  const key = jid.trim().toLowerCase()
  const [revealedFor, setRevealedFor] = useState<string | null>(null)
  if (wanted && revealedFor !== key) setRevealedFor(key)
  return wanted || revealedFor === key
}
