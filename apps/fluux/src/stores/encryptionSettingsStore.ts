import { create } from 'zustand'
import { buildScopedStorageKey, getStorageScopeJid, setSavedSealing, type E2EEErrorKind } from '@fluux/sdk'
import { knownSealedAccountIdentity, loadMobileOmemoOptIn, persistMobileOmemoOptIn } from '@/e2ee/sealedAccountIdentity'
import { platform } from '@/platform'

/**
 * Typed snapshot of why E2EE plugin registration failed — mirrors
 * `E2EEPluginError`'s `kind`/`code` pair so the settings UI can react to
 * specific causes (e.g. `pep-unsupported`) without string-matching
 * error messages.
 */
export interface E2EERegistrationFailure {
  kind: E2EEErrorKind
  code: string
}

/** Opt-in preferences are scoped per account: publishing an identity requires consent. */
interface EncryptionSettingsState {
  openpgpEnabled: boolean
  setOpenpgpEnabled: (enabled: boolean) => void
  omemoEnabled: boolean
  setOmemoEnabled: (enabled: boolean) => void
  omemoRegistered: boolean
  omemoRegistrationError: E2EERegistrationFailure | null
  setOmemoRegistration: (registered: boolean, failure?: E2EERegistrationFailure) => void
  /**
   * Incremented each time a plugin finishes registering. Used as a reactive
   * dependency in `useConversationEncryptionState` so the probe effect
   * re-runs reliably after async plugin init — avoiding the race between
   * `status === 'online'` and `registerE2EEPlugins` completing.
   */
  pluginRegisteredAt: number
  notifyPluginRegistered: () => void
  /**
   * Why the last `registerE2EEPlugins` attempt failed, or `null` when
   * registration never failed (or succeeded since). Lets the settings UI
   * surface a specific explanation immediately instead of waiting for the
   * key-generation poll to time out. Cleared on successful registration
   * and whenever the user flips the toggle (a new attempt starts fresh).
   */
  registrationError: E2EERegistrationFailure | null
  notifyPluginRegistrationFailed: (failure: E2EERegistrationFailure) => void
  /**
   * A retry of the OpenPGP setup started from Settings, from its start until it settles, and then
   * why it failed if it did. Settings can close and open again while it runs, so the attempt holds
   * this, not the panel.
   */
  keyRetry: KeyRetry | null
  rehydrate: () => void
}

export interface KeyRetry {
  account: string
  /** The E2EE manager the attempt runs on; another manager means another session. */
  manager: object
  /** OpenPGP is registering again. Whether the device already holds a key is not known yet. */
  registering: boolean
  /** Why the settled attempt failed, as a translation key; the next attempt replaces it. */
  failed?: string
}

const STORAGE_KEY_BASE = 'fluux-e2ee-openpgp-enabled'
const OMEMO_STORAGE_KEY_BASE = 'fluux-e2ee-omemo-enabled'

function omemoPreferenceKey(account = getStorageScopeJid()): string | undefined {
  const identity = account && knownSealedAccountIdentity(account)
  return identity ? buildScopedStorageKey(OMEMO_STORAGE_KEY_BASE, identity) : undefined
}

export function forgetOmemoOptIn(account: string): void {
  const key = omemoPreferenceKey(account)
  if (key) localStorage.removeItem(key)
}

export function loadOmemoEnabled(account = getStorageScopeJid()): boolean {
  if (platform().shell === 'mobile') {
    const identity = account && knownSealedAccountIdentity(account)
    if (!identity) throw new Error('No canonical mobile OMEMO account')
    return loadMobileOmemoOptIn(identity)
  }
  const key = omemoPreferenceKey(account)
  return !!key && localStorage.getItem(key) === '1'
}

export async function saveOmemoEnabled(account: string, enabled: boolean, checkAccount: () => void): Promise<void> {
  checkAccount()
  if (platform().shell !== 'mobile') {
    useEncryptionSettingsStore.getState().setOmemoEnabled(enabled)
    return
  }
  await persistMobileOmemoOptIn(account, enabled, checkAccount)
  checkAccount()
  useEncryptionSettingsStore.setState({ omemoEnabled: enabled, omemoRegistrationError: null })
}

function loadOmemoEnabledForDisplay(): boolean {
  try { return loadOmemoEnabled() } catch { return false }
}

export const anyEncryptionEnabled = (state: Pick<EncryptionSettingsState, 'openpgpEnabled' | 'omemoEnabled'>): boolean =>
  state.openpgpEnabled || state.omemoEnabled

export function encryptionEnabledForMessage(state: Pick<EncryptionSettingsState, 'openpgpEnabled' | 'omemoEnabled'>, protocolId?: string): boolean {
  if (protocolId === 'omemo:2') return state.omemoEnabled
  if (protocolId === 'openpgp') return state.openpgpEnabled
  return anyEncryptionEnabled(state)
}

function getScopedKey(): string {
  return buildScopedStorageKey(STORAGE_KEY_BASE)
}

function loadOpenpgpEnabled(): boolean {
  try {
    const scopedKey = getScopedKey()
    let raw = localStorage.getItem(scopedKey)
    // Migration: copy from base key if scoped key is empty
    if (raw === null && scopedKey !== STORAGE_KEY_BASE) {
      const legacy = localStorage.getItem(STORAGE_KEY_BASE)
      if (legacy !== null) {
        localStorage.setItem(scopedKey, legacy)
        localStorage.removeItem(STORAGE_KEY_BASE)
        raw = legacy
      }
    }
    return raw === '1'
  } catch {
    return false
  }
}

export const useEncryptionSettingsStore = create<EncryptionSettingsState>((set) => ({
  openpgpEnabled: loadOpenpgpEnabled(),
  setOpenpgpEnabled: (enabled) => {
    try {
      localStorage.setItem(getScopedKey(), enabled ? '1' : '0')
    } catch {
      // localStorage unavailable — still update in-memory state so the
      // rest of the session behaves consistently.
    }
    setSavedSealing(enabled)
    set({ openpgpEnabled: enabled, registrationError: null })
  },
  omemoEnabled: loadOmemoEnabledForDisplay(),
  setOmemoEnabled: (enabled) => {
    const key = omemoPreferenceKey()
    if (!key) throw new Error('No canonical OMEMO account')
    localStorage.setItem(key, enabled ? '1' : '0')
    set({ omemoEnabled: enabled, omemoRegistrationError: null })
  },
  omemoRegistered: false,
  omemoRegistrationError: null,
  setOmemoRegistration: (registered, failure) => set({
    omemoRegistered: registered,
    omemoRegistrationError: failure ?? null,
  }),
  pluginRegisteredAt: 0,
  notifyPluginRegistered: () =>
    set((s) => ({ pluginRegisteredAt: s.pluginRegisteredAt + 1, registrationError: null })),
  registrationError: null,
  notifyPluginRegistrationFailed: (failure) => set({ registrationError: failure }),
  keyRetry: null,
  rehydrate: () => {
    const openpgpEnabled = loadOpenpgpEnabled()
    const omemoEnabled = loadOmemoEnabledForDisplay()
    setSavedSealing(openpgpEnabled)
    set({ openpgpEnabled, omemoEnabled, omemoRegistered: false, omemoRegistrationError: null })
  },
}))

/**
 * Imperative read — for non-React code paths like `registerE2EEPlugins`
 * that run on the `online` event and need the current preference without
 * subscribing.
 */
export function isOpenpgpEnabled(): boolean {
  return useEncryptionSettingsStore.getState().openpgpEnabled
}

/** Before registration, the UI may not have rehydrated this account yet. */
export function requiresOpenpgpCheck(account: string): boolean {
  if (getStorageScopeJid() === account && isOpenpgpEnabled()) return true
  const saved = localStorage.getItem(buildScopedStorageKey(STORAGE_KEY_BASE, account))
  return (saved ?? localStorage.getItem(STORAGE_KEY_BASE)) === '1'
}

export function refreshOmemoEnabled(): void {
  useEncryptionSettingsStore.setState({ omemoEnabled: loadOmemoEnabledForDisplay() })
}

export function rehydrateEncryptionSettings(): void {
  useEncryptionSettingsStore.getState().rehydrate()
}
