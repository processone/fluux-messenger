import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Smartphone, Trash2 } from 'lucide-react'
import { useConnection, useXMPPContext, getBareJid } from '@fluux/sdk'
import type { OmemoPeerIdentity, OmemoPlugin } from '@fluux/omemo-plugin'
import { OMEMO_ID } from '@/e2ee/omemoProtocolPreference'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import {
  pepAccessFor,
  readOwnDeviceLists,
  removeOwnDevices,
  type DeviceListProtocol,
  type DeviceListRead,
  type OwnDevice,
  type OwnDeviceLists,
} from '@fluux/omemo-plugin/devices'
import { SettingsSection } from '@/components/ui/SettingsSection'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ResetSessionButton } from '@/components/ResetSessionButton'
import { useToastStore } from '@/stores/toastStore'

const PROTOCOLS: readonly DeviceListProtocol[] = ['omemo2', 'legacy']

/** The decisions offered for an own device, with the label of each button. */
const DECISION_LABELS = {
  'accept-downgrade': 'contacts.encryption.acceptDowngradeButton',
  tofu: 'settings.encryption.omemoDevices.trust',
  untrusted: 'settings.encryption.omemoDevices.dontTrust',
} as const
type OwnDeviceDecision = keyof typeof DECISION_LABELS

type LoadState = { kind: 'loading' } | { kind: 'loaded'; lists: OwnDeviceLists; identities: OmemoPeerIdentity[]; legacyIdentities: OmemoPeerIdentity[]; localId: number | null } | { kind: 'failed' }
type OwnDeviceRow = OwnDevice & { identity?: OmemoPeerIdentity }
type Removal = { protocol: DeviceListProtocol; device: OwnDeviceRow; account: string; refuse: boolean }

/** The 64 hex characters of a key in groups of 8, so they can be compared by eye. */
function groupFingerprint(fp: string): string[] {
  return fp.match(/.{1,8}/g) ?? [fp]
}

export function OmemoDevicesSection({ onTurnOff }: { onTurnOff?: () => void } = {}) {
  const { t } = useTranslation()
  const { status, jid } = useConnection()
  const { client } = useXMPPContext()
  const addToast = useToastStore((s) => s.addToast)
  const online = status === 'online' && !!jid
  const accountJid = jid ? getBareJid(jid) : ''

  const enabled = useEncryptionSettingsStore((state) => state.omemoEnabled)
  const registered = useEncryptionSettingsStore((state) => state.omemoRegistered)
  const manager = registered ? client.e2ee : null
  const plugin = manager?.getAccountJid() === accountJid ? manager?.getPlugin(OMEMO_ID) as OmemoPlugin | undefined : undefined
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [pending, setPending] = useState<Removal | null>(null)
  const [removing, setRemoving] = useState(false)
  const [deciding, setDeciding] = useState(false)
  // A reading that finishes after a newer one started, or after the account changed, is dropped.
  const readCounter = useRef(0)

  const load = useCallback(async () => {
    const mine = ++readCounter.current
    setState({ kind: 'loading' })
    try {
      const [lists, identities, localId] = await Promise.all([
        readOwnDeviceLists(pepAccessFor(client), accountJid),
        plugin?.listPeerIdentities(accountJid).catch(() => []) ?? [],
        plugin?.getLocalDeviceId().catch(() => null) ?? null,
      ])
      if (mine !== readCounter.current) return
      const legacyIdentities = await (plugin?.listLegacyOwnIdentities(lists.legacy.ok ? lists.legacy.devices : undefined).catch(() => []) ?? [])
      if (mine === readCounter.current) setState({ kind: 'loaded', lists, identities, legacyIdentities, localId })
    } catch {
      if (mine === readCounter.current) setState({ kind: 'failed' })
    }
  }, [client, accountJid, plugin])

  useEffect(() => {
    if (!online) {
      readCounter.current++
      return
    }
    void load()
    const unsubscribe = plugin && manager?.onConversationSecurityChanged((peer) => {
      if (peer === accountJid) void load()
    })
    return () => { readCounter.current++; unsubscribe?.() }
  }, [online, load, plugin, manager, accountJid])

  const confirmRemove = async () => {
    if (!pending || removing || !online || pending.account !== accountJid || pending.device.identity?.isThisDevice) return
    const { protocol, device, refuse } = pending
    if ((enabled || registered) &&
      (state.kind !== 'loaded' || state.localId === null || state.localId === device.id)) return
    const label = 'settings.encryption.omemoDevices'
    setRemoving(true)
    try {
      const pep = pepAccessFor(client)
      const guardedPep = { ...pep, publish: (...args: Parameters<typeof pep.publish>) => {
        if ((refuse && client.e2ee !== manager) || getBareJid(client.getJid() ?? '') !== accountJid) throw new Error('Account changed')
        return pep.publish(...args)
      } }
      const results = await Promise.allSettled(PROTOCOLS.map((version) =>
        removeOwnDevices(guardedPep, accountJid, version, [device.id], {
          fingerprint: device.fingerprint,
          otherVersion: version !== protocol,
        })))
      const unlisted = results.every(({ status }) => status === 'fulfilled')
      const partial = !unlisted && results.some((result) => result.status === 'fulfilled' && result.value.removed.length > 0)
        ? results.flatMap((result, index) => {
            if (result.status === 'fulfilled' && !result.value.removed.length) return []
            const status = result.status === 'fulfilled' ? 'unlisted' : 'unlistFailed'
            return [`${t(`${label}.protocol.${PROTOCOLS[index]}`)}: ${t(`${label}.${status}`)}`]
          }).join(' ')
        : undefined
      if (!refuse) {
        addToast(unlisted ? 'success' : 'error', partial ?? t(`${label}.${unlisted ? 'removed' : 'removeFailed'}`))
        return
      }
      const refused = device.fingerprint && plugin && client.e2ee === manager && getBareJid(client.getJid() ?? '') === accountJid
        ? await (protocol === 'legacy' ? plugin.refuseOwnFingerprint(device.fingerprint, {
            deviceId: device.id, label: device.label, ...(unlisted && { inactiveSince: Date.now() }),
          }) : plugin.refuseOwnFingerprint(device.fingerprint)).then(() => true, () => false)
        : false
      const result = partial ?? t(`${label}.${unlisted ? 'unlisted' : 'unlistFailed'}`)
      const trustResult = t(`${label}.${!device.fingerprint ? 'refusalNoFingerprint' : refused ? 'refused' : 'refusalFailed'}`)
      addToast(unlisted && (refused || !device.fingerprint) ? 'success' : 'error', `${result} ${trustResult}`)
    } finally {
      setRemoving(false)
      setPending(null)
      // Show what the account holds now, whether the removal went through or not.
      void load()
    }
  }

  const deviceName = (d: OwnDevice) => d.label || t('settings.encryption.omemoDevices.unnamed')

  const decide = async (protocol: DeviceListProtocol, identity: OmemoPeerIdentity, decision: OwnDeviceDecision) => {
    if (!plugin || !online || deciding || removing || identity.isThisDevice || !identity.allowedDecisions.includes(decision)) return
    setDeciding(true)
    try {
      if (decision !== 'accept-downgrade' && protocol === 'legacy' && identity.id === identity.fingerprint) {
        await plugin.setOwnFingerprintDecision(identity.fingerprint, decision, {
          deviceId: identity.deviceId, label: identity.label, inactiveSince: identity.inactiveSince,
        })
      } else {
        await plugin.setIdentityTrust(accountJid, identity.id, decision)
      }
    } catch {
      addToast('error', t('settings.encryption.omemoDevices.trustFailed'))
    } finally {
      setDeciding(false)
      void load()
    }
  }

  const renderList = (protocol: DeviceListProtocol, read: DeviceListRead, identities: OmemoPeerIdentity[], localId: number | null) => {
    const published = read.ok ? read.devices : []
    const rows: OwnDeviceRow[] = published.map((device) => {
      const known = identities.find((id) => id.deviceId === device.id && (id.isThisDevice || id.fingerprint === (device.fingerprint ?? '')))
      if (localId === device.id) {
        const local: OmemoPeerIdentity = { id: String(device.id), deviceId: device.id, fingerprint: device.fingerprint ?? '',
          isThisDevice: true, trust: 'unknown', usedForEncryption: false, allowedDecisions: [] }
        return { ...device, identity: known ?? local }
      }
      if (protocol === 'legacy' && device.fingerprint && plugin) {
        return { ...device, identity: known ? { ...known, inactiveSince: undefined } : {
          id: device.fingerprint, deviceId: device.id, fingerprint: device.fingerprint, label: device.label,
          trust: 'unknown', usedForEncryption: false, allowedDecisions: ['untrusted'],
        } }
      }
      return { ...device, identity: known }
    })
    for (const identity of identities) {
      const savedVersion = identity.version ?? 'omemo2'
      if (savedVersion === protocol && (identity.inactiveSince !== undefined || identity.isThisDevice) && !rows.some((row) => row.id === identity.deviceId && (protocol === 'omemo2' || row.fingerprint === identity.fingerprint))) {
        rows.push({ id: identity.deviceId, fingerprint: identity.fingerprint, label: identity.label, identity })
      }
    }
    const safeToUnlist = !(enabled || registered) || localId !== null
    return (
    <div key={protocol} className="space-y-2" data-testid={`omemo-list-${protocol}`}>
      <h4 className="text-sm font-medium text-fluux-text">
        {t(`settings.encryption.omemoDevices.protocol.${protocol}`)}
      </h4>
      {!read.ok && <p className="text-xs text-fluux-error">{t('settings.encryption.omemoDevices.listUnreadable')}</p>}
      {read.ok && rows.length === 0 && <p className="text-xs text-fluux-muted">{t('settings.encryption.omemoDevices.empty')}</p>}
      {rows.length > 0 && (
        <ul className="space-y-2">
          {rows.map((device) => (
            <li
              key={protocol === 'legacy' ? `${device.id}:${device.fingerprint ?? ''}` : device.id}
              className="flex items-start justify-between gap-3 p-3 fluux-card"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm text-fluux-text">
                  <Smartphone className="size-4 flex-shrink-0 text-fluux-muted" />
                  <span className="truncate">{device.identity?.isThisDevice ? t('settings.encryption.omemoDevices.thisDevice') : deviceName(device)}</span>
                </div>
                <p className="mt-0.5 text-xs text-fluux-muted">
                  {t('settings.encryption.omemoDevices.deviceId', { id: device.id })}
                </p>
                <p className="mt-1 text-xs font-mono text-fluux-muted">
                  {device.fingerprint
                    ? groupFingerprint(device.fingerprint).map((group, i) => (
                        // A line breaks only between groups, never inside one.
                        <Fragment key={i}>
                          {i > 0 && ' '}
                          <span className="whitespace-nowrap">{group}</span>
                        </Fragment>
                      ))
                    : t('settings.encryption.omemoDevices.noFingerprint')}
                </p>
                {device.identity?.inactiveSince !== undefined && (
                  <p className="mt-1 text-xs text-fluux-muted">{t('settings.encryption.omemoDevices.inactive')}</p>
                )}
                {device.identity && !device.identity.isThisDevice && (
                  <p className="mt-1 text-xs text-fluux-muted">{t(`contacts.encryption.keyTrust.${device.identity.trust}`)}</p>
                )}
                {plugin && device.identity?.canResetSession && (device.identity.version ?? 'omemo2') === protocol && (
                  <ResetSessionButton
                    detail={`${accountJid} · #${device.identity!.id}`}
                    disabled={removing || deciding}
                    onReset={() => plugin.resetSession(accountJid, device.identity!.id)}
                  />
                )}
                {device.identity?.notUsedReason === 'protocol-downgrade' && (
                  <p className="mt-1 text-xs text-fluux-error">
                    {`${t('contacts.encryption.receivesNoMessages')}: ${t('contacts.encryption.notUsedReason.protocol-downgrade')}`}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap justify-end gap-2 text-sm">
                {device.identity?.isThisDevice ? (
                  <button type="button" className="underline" disabled={removing || deciding} onClick={onTurnOff}>
                    {t('settings.encryption.omemoDevices.turnOff')}
                  </button>
                ) : (
                  <>
                    {device.identity && (Object.keys(DECISION_LABELS) as OwnDeviceDecision[]).filter((decision) =>
                      device.identity?.allowedDecisions.includes(decision)).map((decision) => (
                      <button key={decision} type="button" className="underline" disabled={deciding || removing}
                        onClick={() => device.identity && void decide(protocol, device.identity, decision)}>
                        {t(DECISION_LABELS[decision])}
                      </button>
                    ))}
                    {read.ok && safeToUnlist && device.identity?.inactiveSince === undefined && (
                      <button type="button"
                        onClick={() => setPending({ protocol, device, account: accountJid, refuse: !!plugin })}
                        disabled={removing || deciding}
                        aria-label={t('settings.encryption.omemoDevices.removeDevice', { name: deviceName(device) })}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-fluux-hover hover:bg-fluux-active rounded disabled:opacity-50"
                      >
                        <Trash2 className="size-3.5" />
                        {t('settings.encryption.omemoDevices.remove')}
                      </button>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
    )
  }

  const retryButton = (
    <button
      type="button"
      onClick={() => void load()}
      className="px-3 py-1.5 text-sm text-fluux-text bg-fluux-hover hover:bg-fluux-active rounded-lg transition-colors"
    >
      {t('settings.encryption.omemoDevices.retry')}
    </button>
  )

  let body
  if (!online) {
    body = <p className="text-xs text-fluux-muted">{t('settings.encryption.omemoDevices.offline')}</p>
  } else if (state.kind === 'loading') {
    body = <p className="text-xs text-fluux-muted">{t('settings.encryption.omemoDevices.loading')}</p>
  } else if (state.kind === 'failed') {
    body = (
      <div className="space-y-2">
        <p className="text-xs text-fluux-error">{t('settings.encryption.omemoDevices.loadFailed')}</p>
        {retryButton}
      </div>
    )
  } else {
    // readOwnDeviceLists reports a read failure per list, so a retry is offered for any list that failed.
    const unreadable = PROTOCOLS.some((p) => !state.lists[p].ok)
    body = (
      <div className="space-y-4">
        {PROTOCOLS.map((p) => renderList(p, state.lists[p], [
          ...state.identities,
          ...(p === 'legacy' ? state.legacyIdentities.map((identity) => ({ ...identity, version: 'legacy' as const })) : []),
        ], state.localId))}
        {unreadable && retryButton}
      </div>
    )
  }

  return (
    <>
      <SettingsSection
        title={t('settings.encryption.omemoDevices.title')}
        description={t(plugin ? 'settings.encryption.omemoDevices.activeDescription' : 'settings.encryption.omemoDevices.description')}
      >
        {body}
      </SettingsSection>
      {pending && pending.account === accountJid && (
        <ConfirmDialog
          title={t('settings.encryption.omemoDevices.removeTitle')}
          message={`${t(pending.refuse && pending.device.fingerprint ? 'settings.encryption.omemoDevices.removeAndRefuseMessage' : 'settings.encryption.omemoDevices.removeMessage', { name: deviceName(pending.device) })} ${t('settings.encryption.omemoDevices.removeAccessWarning')}`}
          confirmLabel={t('settings.encryption.omemoDevices.removeAction')}
          onConfirm={() => void confirmRemove()}
          busy={removing}
          onCancel={() => setPending(null)}
        />
      )}
    </>
  )
}
