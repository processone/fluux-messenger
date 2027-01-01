import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, LockKeyhole, LockKeyholeOpen, ShieldAlert } from 'lucide-react'
import { getStorageScopeJid, useXMPPContext, type OmemoRoomDevices, type OmemoRoomDeviceIssue } from '@fluux/sdk'
import { setRoomOmemo, type RoomProtocol, type useRoomOmemoPolicy } from '@/e2ee/roomOmemoPolicy'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { platform } from '@/platform'
import { ModalShell } from './ModalShell'
import { ConfirmDialog } from './ConfirmDialog'

const issueLabels = {
  'list-unavailable': 'chat.encryption.omemoDeviceListUnavailable',
  'no-devices': 'chat.encryption.omemoNoActiveDevices',
  'all-refused': 'chat.encryption.omemoNoTrustedDevices',
  'trust-required': 'contacts.encryption.keyTrust.unknown',
  downgrade: 'chat.encryption.omemoDowngraded',
  unreachable: 'chat.encryption.omemoNoReachableDevices',
  'device-limit': 'contacts.encryption.notUsedReason.over-limit',
  'protocol-mismatch': 'rooms.omemoMismatch',
  'legacy-id-collision': 'chat.encryption.omemoLegacyDeviceIdCollision',
} as const satisfies Record<OmemoRoomDeviceIssue['code'], string>

interface Props {
  account: string
  room: string
  policy: ReturnType<typeof useRoomOmemoPolicy>
  connected: boolean
  revision: number
  onReady: (ready: boolean) => void
  onShowProfile?: (jid: string) => void
}

const retryDelays = [5_000, 15_000, 45_000]

function canRetryDiscovery(result: OmemoRoomDevices): boolean {
  if (result.status !== 'blocked') return false
  if (result.reason === 'coverage') {
    return result.issues.length > 0 && result.issues.every(({ code }) =>
      code === 'no-devices' || code === 'list-unavailable' || code === 'unreachable')
  }
  return result.reason === 'unavailable' || result.reason === 'stale'
}

export function RoomOmemoControl({ account, room, policy, connected, revision, onReady, onShowProfile }: Props) {
  const { t } = useTranslation()
  const { client } = useXMPPContext()
  // Room protection is offered on desktop only. Phones register OMEMO for one-to-one
  // chats, but private room text has not been qualified there.
  const registered = useEncryptionSettingsStore(s => s.omemoEnabled && s.omemoRegistered) && platform().shell === 'desktop'
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const [draft, setDraft] = useState<RoomProtocol>()
  const required = policy !== 'off'
  const protocol = policy === 'legacy' || policy === 'omemo2' ? policy : required ? undefined : draft
  const preview = required ? undefined : draft
  const available = connected && registered && policy !== 'unknown'
  const inspect = available && (open || required)

  // Key the result to this inspection so a retry or reconnect immediately closes the send gate.
  const request = useMemo(() => ({ inspect, account, room, client, attempt, revision, policy, preview }),
    [inspect, account, room, client, attempt, revision, policy, preview])
  const [report, setReport] = useState<{ request: typeof request; result: OmemoRoomDevices; members: readonly string[] }>()
  const current = report?.request === request ? report : undefined
  const result = current?.result
  useEffect(() => {
    if (!request.inspect) return
    const { client, room, account } = request
    let cancelled = false
    let off: (() => void) | undefined
    let stop: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let retries = 0
    const refresh = () => retry(n => n + 1)
    function reportResult(result: OmemoRoomDevices, members: readonly string[] = []) {
      if (cancelled) return
      setReport({ request, result, members })
      // Only retry discovery for an already protected room. Keep sending paused
      // until the full membership and device checks succeed again.
      if (request.policy !== 'off' && canRetryDiscovery(result) && retries < retryDelays.length) {
        timer = setTimeout(check, retryDelays[retries])
        retries += 1
      }
    }
    async function discover() {
      const manager = client.e2ee
      if (!manager || manager.getAccountJid() !== account) {
        reportResult({ status: 'blocked', reason: 'disabled' })
        return
      }
      const members = await client.rooms.resolveOmemoRecipients(room)
      if (cancelled) return
      const snapshot = await manager.resolveOmemoRoomDevices(members, request.preview)
      if (cancelled) return
      if (manager !== client.e2ee || (members.status === 'ready' && !members.isCurrent()) ||
          (snapshot.status === 'ready' && (snapshot.account !== account || snapshot.roomJid !== room || !snapshot.isCurrent()))) {
        reportResult({ status: 'blocked', reason: 'stale' })
        return
      }
      const jids = members.status === 'ready' ? members.jids : []
      // Subscribe after discovery so its own updates cannot trigger a loop.
      off = client.subscribe('room:omemo-recipients', event => {
        if (event.roomJid === room && event.status === 'blocked' && event.reason === 'stale') refresh()
      })
      stop = manager.onConversationSecurityChanged(peer => {
        if (!peer || jids.includes(peer)) refresh()
      })
      reportResult(snapshot, jids)
    }
    function check() {
      if (cancelled) return
      off?.()
      stop?.()
      off = undefined
      stop = undefined
      void discover().catch(() => reportResult({ status: 'blocked', reason: 'unavailable' }))
    }
    check()
    return () => { cancelled = true; clearTimeout(timer); off?.(); stop?.() }
  }, [request])

  const coverage = result?.status === 'ready' ? result : undefined
  const devices = coverage?.devices ?? []
  const mixed = devices.some(d => d.version !== devices[0].version)
  const ready = available && devices.length > 0 && !mixed && (!protocol || devices[0].version === protocol)
  useEffect(() => { onReady(required && ready) }, [required, ready, onReady])
  const checking = inspect && !result
  const version = (v: 'legacy' | 'omemo2') => t(`settings.encryption.omemoDevices.protocol.${v}`)
  const status = !required ? t('settings.encryption.overview.stateOff')
    : checking ? t('settings.encryption.omemoDevices.loading')
    : ready ? version(devices[0].version) : t('chat.encryption.blocked')
  const Icon = !required ? LockKeyholeOpen : ready ? LockKeyhole : ShieldAlert
  const issues = result?.status === 'blocked' && result.reason === 'coverage' ? result.issues : []
  const peers = current?.members.filter(jid => jid !== account) ?? []
  const members = new Set([...peers, ...devices.map(d => d.jid), ...issues.map(i => i.jid), ...(coverage?.excluded.map(d => d.jid) ?? [])])
  const covered = peers.filter(jid => !issues.some(issue => issue.jid === jid)).length
  const change = (enabled: boolean, selected?: RoomProtocol) => {
    setConfirm(false)
    if (getStorageScopeJid() !== account) return setFailed(true)
    try {
      setRoomOmemo(account, room, enabled, selected)
      setDraft(undefined)
      setFailed(false)
    } catch { setFailed(true) }
  }
  const turnOff = t('settings.encryption.omemoDevices.turnOff')
  return <>
    <button type="button" aria-haspopup="dialog" onClick={() => { setDraft(undefined); setOpen(true) }}
      className="mx-3 mb-1 flex max-w-[95%] items-center gap-2 rounded-md px-2 py-1 text-xs text-fluux-muted hover:bg-fluux-hover">
      <Icon aria-hidden className="size-4 shrink-0" />
      <span aria-live="polite">{required && ready ? status : 'OMEMO · ' + status}</span>
      <ChevronRight aria-hidden className="size-3 rtl:rotate-180" />
    </button>
    {open && <ModalShell title="OMEMO" dialogLabel="OMEMO" onClose={() => setOpen(false)} initialFocus="panel"
      width="max-w-md" panelClassName="flex max-h-[80vh] flex-col">
      <div className="min-h-0 overflow-y-auto px-4 py-3 text-sm text-fluux-text">
        <p className="break-all font-medium">{room}</p>
        <p className="mt-1 text-fluux-muted">{t('rooms.omemoInfo')}</p>
        <label className="mt-3 flex flex-wrap items-center justify-between gap-2">
          {t('rooms.omemoProtocol')}
          <select className="max-w-full rounded-md border border-fluux-border bg-fluux-bg px-2 py-1"
            disabled={!available} value={protocol ?? 'auto'}
            onChange={event => {
              const value = event.target.value
              const selected = value === 'legacy' || value === 'omemo2' ? value : undefined
              if (required) change(true, selected)
              else setDraft(selected)
            }}>
            <option value="auto">{t('rooms.omemoAuto')}</option>
            <option value="omemo2">{version('omemo2')}</option>
            <option value="legacy">{version('legacy')}</option>
          </select>
        </label>
        <div role="status" className="mt-3">
          {failed || policy === 'unknown' ? t('contacts.encryption.unavailableNowTitle')
            : !connected ? t('settings.encryption.omemoDevices.offline')
            : !registered && platform().shell !== 'desktop' ? t('contacts.encryption.unavailableNowTitle')
            : !registered ? t('settings.categories.encryption') + ' → ' + t('settings.encryption.omemo.label')
            : checking ? t('settings.encryption.omemoDevices.loading')
            : mixed ? t('rooms.omemoMixed')
            : !ready ? issues.length ? t('chat.encryption.blocked') : t('rooms.omemoIncomplete')
            : null}
        </div>
        {(coverage || issues.length > 0) && <p className="mt-2 font-medium">
          {t('rooms.members')} · {covered}/{peers.length}
          {coverage && <> · {t('contacts.encryption.keyTrust.verified')} {devices.filter(d => d.trust === 'verified').length}/{devices.length}</>}
        </p>}
        <ul className="divide-y divide-fluux-border">
          {[...members].map(jid => <li key={jid} className="py-2">
            <div className="flex items-center justify-between gap-2">
              <bdi className="min-w-0 break-all font-medium">{jid}</bdi>
              {jid !== account && onShowProfile && <button type="button" className="shrink-0 text-xs text-fluux-brand hover:underline"
                onClick={() => { setOpen(false); onShowProfile(jid) }}>{t('sidebar.viewProfile')}</button>}
            </div>
            {!coverage && issues.length > 0 && !issues.some(issue => issue.jid === jid) && <span className="text-xs text-fluux-muted">{t('contacts.encryption.wouldReceiveMessages')}</span>}
            {devices.filter(d => d.jid === jid).map(d => <p key={d.version + d.deviceId} className="text-xs text-fluux-muted">
              {version(d.version)} · {t('settings.encryption.omemoDevices.deviceId', { id: d.deviceId })} · {t(d.trust === 'verified' ? 'contacts.encryption.keyTrust.verified' : d.trust === 'first-use' ? 'contacts.encryption.tofu' : 'contacts.encryption.keyTrust.tofu')}
            </p>)}
            {coverage?.excluded.filter(d => d.jid === jid).map(d => <p key={d.deviceId} className="text-xs">
              {t('settings.encryption.omemoDevices.deviceId', { id: d.deviceId })} · {t('contacts.encryption.receivesNoMessages')} · {t('contacts.encryption.keyTrust.untrusted')}
            </p>)}
            {issues.filter(i => i.jid === jid).map(i => <p key={i.code + i.deviceId} className="text-xs">
              {i.deviceId && t('settings.encryption.omemoDevices.deviceId', { id: i.deviceId })} {
                i.code === 'trust-required' && i.decisionReason
                  ? t(`contacts.encryption.notUsedReason.${i.decisionReason}`)
                  : t(issueLabels[i.code])
              }
            </p>)}
          </li>)}
        </ul>
      </div>
      <div className="flex flex-wrap justify-end gap-3 border-t border-fluux-border p-3 text-sm">
        {available && <button type="button" disabled={checking} onClick={() => retry(n => n + 1)}>{t('chat.retry')}</button>}
        <button type="button" className="rounded-md bg-fluux-brand px-3 py-2 text-white disabled:opacity-50"
          disabled={required ? policy === 'unknown' : !ready} onClick={() => required ? setConfirm(true) : change(true, protocol)}>
          {required ? turnOff : t('settings.encryption.omemo.label')}
        </button>
      </div>
    </ModalShell>}
    {confirm && <ConfirmDialog title="OMEMO" variant="warning" message={t('rooms.omemoDisable')}
      confirmLabel={turnOff} onCancel={() => setConfirm(false)} onConfirm={() => change(false)} />}
  </>
}
