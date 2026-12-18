import { create } from 'zustand'
import type { E2EEManager } from '@fluux/sdk'

export const OMEMO_ID = 'omemo:2'
const PGP_ID = 'openpgp'
type Protocol = typeof OMEMO_ID | typeof PGP_ID
interface Selection { current: Protocol; previous?: Protocol }

const isProtocol = (value: unknown): value is Protocol => value === OMEMO_ID || value === PGP_ID
const storageKey = (account: string, peer: string) => `fluux:encryption-method:${JSON.stringify([account, peer])}`

function load(key: string): Selection | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!stored || typeof stored !== 'object' || !('current' in stored) || !isProtocol(stored.current)) return undefined
    return { current: stored.current, ...('previous' in stored && isProtocol(stored.previous) && stored.previous !== stored.current ? { previous: stored.previous } : {}) }
  } catch {
    return undefined
  }
}

const useSelections = create<{ selections: Record<string, Selection | undefined> }>(() => ({ selections: {} }))

function save(key: string, selection: Selection) {
  try { localStorage.setItem(key, JSON.stringify(selection)) } catch { /* The notice still works for this session. */ }
  useSelections.setState(({ selections }) => ({ selections: { ...selections, [key]: selection } }))
}

export function recordProtocolSelection(account: string, peer: string, current: string) {
  if (!isProtocol(current)) return
  const key = storageKey(account, peer)
  const last = useSelections.getState().selections[key] ?? load(key)
  if (last?.current === current) return
  save(key, { current, previous: last?.current })
}

export function useProtocolSwitch(account: string, peer: string): Selection | undefined {
  const key = storageKey(account, peer)
  const selected = useSelections((state) => state.selections[key])
  return selected ?? load(key)
}

export function dismissProtocolSwitch(account: string, peer: string) {
  const key = storageKey(account, peer)
  const selected = useSelections.getState().selections[key] ?? load(key)
  if (selected) save(key, { current: selected.current })
}

export function installOmemoProtocolPreference(manager: E2EEManager, accountIsCurrent: () => boolean) {
  manager.setStrategyPinPolicy(async (target, candidates) => {
    if (target.kind !== 'direct' || !accountIsCurrent()) return null
    const pgp = candidates.find(({ descriptor }) => descriptor.id === PGP_ID)
    const omemo = candidates.find(({ descriptor }) => descriptor.id === OMEMO_ID)
    if (!omemo && !pgp) return null
    let chosen: Protocol = omemo ? OMEMO_ID : PGP_ID
    let requireVerifiedRecipient = false
    if (pgp && omemo) {
      const [pgpKeys, omemoDevices] = await Promise.all([
        pgp.listPeerIdentities?.(target.peer).catch(() => undefined),
        omemo.listPeerIdentities?.(target.peer).catch(() => undefined),
      ])
      const verifiedRecipient = ({ trust, usedForEncryption }: { trust: string; usedForEncryption: boolean }) =>
        trust === 'verified' && usedForEncryption
      if (!pgpKeys || pgpKeys.some(verifiedRecipient)) {
        if (omemoDevices?.some(verifiedRecipient)) requireVerifiedRecipient = true
        else chosen = PGP_ID
      }
    }
    if (!accountIsCurrent() || !manager.getPlugin(chosen)) return null
    return requireVerifiedRecipient ? { id: chosen, requireVerifiedRecipient } : chosen
  })
}
