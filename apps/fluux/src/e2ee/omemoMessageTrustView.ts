import { useCallback, useSyncExternalStore } from 'react'
import type { E2EEManager, MessageSecurityContext } from '@fluux/sdk'
import { OMEMO_ID } from './omemoProtocolPreference'

type Trust = MessageSecurityContext['trust']
type Device = NonNullable<MessageSecurityContext['authenticatedDevice']>
type Answer = Trust | 'local' | null
interface Entry {
  device: Device
  answer: Answer
  generation: number
  listeners: Set<() => void>
}

const entries = new Map<string, Entry>()
let manager: E2EEManager | null = null
let detach = () => {}
const notify = (entry: Entry) => { for (const listener of entry.listeners) listener() }

function refresh(key: string, entry: Entry): void {
  const current = manager
  const plugin = current?.getPlugin(OMEMO_ID)
  const generation = ++entry.generation
  if (!current || !plugin) {
    if (entry.answer !== null) { entry.answer = null; notify(entry) }
    return
  }
  const lookup = async (): Promise<Answer> => {
    if (entry.device.jid === current.getAccountJid() &&
      entry.device.fingerprint === await current.getOwnFingerprint(OMEMO_ID)) return 'local'
    return current.getMessageTrust({ protocolId: OMEMO_ID, trust: 'tofu', authenticatedDevice: entry.device })
  }
  void lookup().then(answer => {
    if (manager !== current || current.getPlugin(OMEMO_ID) !== plugin || entries.get(key) !== entry || entry.generation !== generation) return
    if (entry.answer !== answer) { entry.answer = answer; notify(entry) }
  }).catch(() => {})
}

export function setOmemoMessageTrustManager(next: E2EEManager | null): void {
  if (manager === next) return
  detach()
  manager = next
  detach = next?.onConversationSecurityChanged(peer => {
    for (const [key, entry] of entries) if (!peer || entry.device.jid === peer) refresh(key, entry)
  }) ?? (() => {})
  for (const [key, entry] of entries) {
    entry.generation++
    if (entry.answer !== null) { entry.answer = null; notify(entry) }
    refresh(key, entry)
  }
}

export function useOmemoMessageTrust(context: MessageSecurityContext | undefined): Trust | undefined {
  const device = context?.authenticatedDevice
  const jid = device?.jid
  const deviceId = device?.deviceId
  const fingerprint = device?.fingerprint
  const active = context?.protocolId === OMEMO_ID && context.trust !== 'rejected' && !!jid && !!deviceId && !!fingerprint
  const key = active ? JSON.stringify([OMEMO_ID, jid, fingerprint]) : ''
  const subscribe = useCallback((listener: () => void) => {
    if (!key || !jid || !deviceId || !fingerprint) return () => {}
    let entry = entries.get(key)
    if (!entry) {
      entry = { device: { jid, deviceId, fingerprint }, answer: null, generation: 0, listeners: new Set() }
      entries.set(key, entry)
    }
    entry.listeners.add(listener)
    if (entry.listeners.size === 1) refresh(key, entry)
    const subscribed = entry
    return () => {
      subscribed.listeners.delete(listener)
      if (!subscribed.listeners.size && entries.get(key) === subscribed) {
        subscribed.generation++
        entries.delete(key)
      }
    }
  }, [deviceId, fingerprint, jid, key])
  const snapshot = useCallback(() => entries.get(key)?.answer ?? null, [key])
  const answer = useSyncExternalStore(subscribe, snapshot, () => null)
  if (!context || !active) return context?.trust
  if (answer === 'local') return context.trust
  return answer ?? (context.trust === 'verified' ? 'tofu' : context.trust)
}
