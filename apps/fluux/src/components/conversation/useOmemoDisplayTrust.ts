import { useEffect, useState } from 'react'
import type { MessageSecurityContext, useXMPPContext } from '@fluux/sdk'

type Client = ReturnType<typeof useXMPPContext>['client']

type Trust = MessageSecurityContext['trust']

export function useOmemoDisplayTrust(client: Client, context: MessageSecurityContext | undefined): Trust | undefined {
  const device = context?.authenticatedDevice
  const protocol = context?.protocolId
  const baked = context?.trust
  const jid = device?.jid
  const deviceId = device?.deviceId
  const fingerprint = device?.fingerprint
  const active = !!protocol?.startsWith('omemo:') && !!jid && !!deviceId && !!fingerprint && baked !== 'rejected'
  const key = active ? JSON.stringify([protocol, baked, jid, deviceId, fingerprint]) : ''
  const [result, setResult] = useState<{ key: string; client: Client; trust: Trust }>()

  useEffect(() => {
    if (!active || !protocol || !baked || !jid || !deviceId || !fingerprint) return
    let stopped = false
    let generation = 0
    let detach = () => {}
    const refresh = () => {
      const manager = client.e2ee
      const request = ++generation
      setResult({ key, client, trust: 'untrusted' })
      if (!manager) return
      const lookup = async (): Promise<Trust> => {
        if (jid === manager.getAccountJid() && fingerprint === await manager.getOwnFingerprint(protocol)) return baked
        return manager.getMessageTrust({ protocolId: protocol, trust: baked, authenticatedDevice: { jid, deviceId, fingerprint } })
      }
      void lookup().then(trust => {
        if (!stopped && generation === request && client.e2ee === manager) setResult({ key, client, trust })
      }).catch(() => {})
    }
    const attach = () => {
      detach()
      detach = client.e2ee?.onConversationSecurityChanged(peer => {
        if (!peer || peer === jid) refresh()
      }) ?? (() => {})
      refresh()
    }
    const ready = client.subscribe('e2ee:manager-ready', attach)
    const status = client.subscribe('connection:status', () => {
      if (!client.e2ee) attach()
    })
    attach()
    return () => { stopped = true; generation++; detach(); ready(); status() }
  }, [active, baked, client, deviceId, fingerprint, jid, key, protocol])

  if (!active) return baked
  return result?.key === key && result.client === client ? result.trust : 'untrusted'
}
