import { validateBareJid, type OmemoRoomDevice, type OmemoRoomDeviceIssue, type OmemoRoomDevices, type OmemoRoomRecipients } from '@fluux/sdk'
import { canonicalOwner, decisionReason, isHeldByDowngrade, type OwnerTrust } from './deviceTrust'

type Members = Extract<OmemoRoomRecipients, { status: 'ready' }>
type Excluded = Pick<OmemoRoomDevice, 'jid' | 'deviceId'>
type Coverage = { devices: OmemoRoomDevice[]; excluded: Excluded[]; issues: OmemoRoomDeviceIssue[] }
export const ROOM_CONCURRENCY = 4

/** Keep response order stable without launching every legacy bundle IQ at once. */
export async function boundedMap<T, R>(items: readonly T[], limit: number, read: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length <= limit) return Promise.all(items.map(item => read(item)))
  const results: R[] = []
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next++
      try {
        results[index] = await read(items[index])
      } catch (error) {
        next = items.length
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, worker))
  return results
}

/** A refusal follows the fingerprint. A key awaiting a decision cannot silently disappear. */
export function ownerCoverage(jid: string, state: OwnerTrust, ownDevice: number | undefined,
  reachable: ReadonlySet<number>, limit: number, protocol?: OmemoRoomDevice['version']): Coverage {
  const result: Coverage = { devices: [], excluded: [], issues: [] }
  if (protocol && ownDevice !== undefined && !state.lists?.[protocol]?.includes(ownDevice)) {
    result.issues.push({ jid, deviceId: ownDevice, code: 'protocol-mismatch' })
  }
  const ids = state.ids.filter(id => id !== ownDevice)
  if (ids.length > limit) {
    result.issues.push({ jid, code: 'device-limit' })
    return result
  }
  for (const deviceId of ids) {
    const device = state.devices[deviceId]
    const decision = device.fingerprint && state.keys[device.fingerprint]?.decision
    if (device.legacyRefusal || decision === 'untrusted') {
      result.excluded.push({ jid, deviceId })
    } else if (decision === 'held' || device.holdFirstKey || device.pendingReturn) {
      result.issues.push({ jid, deviceId, code: 'trust-required', decisionReason: decisionReason(device, decision === 'held') })
    } else if (isHeldByDowngrade(state, deviceId)) {
      result.issues.push({ jid, deviceId, code: 'downgrade' })
    } else if (protocol && !state.lists?.[protocol]?.includes(deviceId)) {
      result.issues.push({ jid, deviceId, code: 'protocol-mismatch' })
    } else if (!reachable.has(deviceId)) {
      result.issues.push({ jid, deviceId, code: 'unreachable' })
    } else {
      result.devices.push({ jid, deviceId, version: protocol ?? device.version ?? 'omemo2', trust: decision || 'first-use' })
    }
  }
  if (ownDevice === undefined && !result.devices.length && !result.issues.length) {
    result.issues.push({ jid, code: ids.length ? 'all-refused' : 'no-devices' })
  }
  return result
}

function collisions(devices: readonly OmemoRoomDevice[]): OmemoRoomDeviceIssue[] {
  const counts = new Map<number, number>()
  for (const { version, deviceId } of devices) {
    if (version === 'legacy') counts.set(deviceId, (counts.get(deviceId) ?? 0) + 1)
  }
  return devices.filter(d => d.version === 'legacy' && (counts.get(d.deviceId) ?? 0) > 1)
    .map(({ jid, deviceId }) => ({ jid, deviceId, code: 'legacy-id-collision' }))
}

/** Bound PEP fan-out and preserve membership order regardless of response order. */
export async function resolveCoverage(members: Members, own: string, current: () => boolean,
  discover: (jid: string) => Promise<Coverage & { checkCurrent?: () => void }>): Promise<OmemoRoomDevices> {
  const jids = [...new Set(members.jids.map(canonicalOwner))]
  if (members.account !== own || !jids.includes(own) || jids.length !== members.jids.length ||
      members.jids.some(jid => jid.includes('/') || jid !== jid.trim() || !validateBareJid(jid).valid)) {
    return { status: 'blocked', reason: 'invalid-response' }
  }
  const results = await boundedMap(jids, ROOM_CONCURRENCY, discover)
  const checks = results.flatMap(r => r.checkCurrent ? [r.checkCurrent] : [])
  const isCurrent = () => {
    if (!current()) return false
    try {
      for (const check of checks) check()
      return true
    } catch { return false }
  }
  if (!isCurrent()) return { status: 'blocked', reason: 'stale' }
  const devices = results.flatMap(r => r.devices)
  const issues = [...results.flatMap(r => r.issues), ...collisions(devices)]
  if (issues.length) return { status: 'blocked', reason: 'coverage', issues }
  if (!devices.length) return { status: 'blocked', reason: 'no-recipients' }
  const excluded = results.flatMap(r => r.excluded)
  return Object.freeze({
    status: 'ready', roomJid: members.roomJid, account: own, isCurrent,
    devices: Object.freeze(devices.map(d => Object.freeze(d))),
    excluded: Object.freeze(excluded.map(d => Object.freeze(d))),
  })
}
