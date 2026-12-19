import { xml, type Element } from '@xmpp/client'
import { b64decode, b64encode, type Bundle, type OmemoMessage } from '@fluux/omemo'
import { NS_LEGACY_OMEMO } from './namespaces'

function child(el: Element, name: string): Element {
  const children = el.getChildren(name, NS_LEGACY_OMEMO)
  if (children.length !== 1) throw new Error(`expected one legacy OMEMO ${name}`)
  return children[0]
}

export function wireId(value: string | undefined, max = 0x7fff_ffff): number {
  const id = Number(value)
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(id) || id > max) {
    throw new Error('invalid legacy OMEMO id')
  }
  return id
}

export function buildLegacyBundle(bundle: Bundle): Element {
  return xml('bundle', { xmlns: NS_LEGACY_OMEMO },
    xml('signedPreKeyPublic', { signedPreKeyId: String(bundle.spkId) }, b64encode(bundle.spk)),
    xml('signedPreKeySignature', {}, b64encode(bundle.spkSig)),
    xml('identityKey', {}, b64encode(bundle.ik)),
    xml('prekeys', {}, ...bundle.preKeys.map(({ id, key }) =>
      xml('preKeyPublic', { preKeyId: String(id) }, b64encode(key)))),
  )
}

export function parseLegacyBundle(el: Element): Bundle {
  if (!el.is('bundle', NS_LEGACY_OMEMO)) throw new Error('unexpected legacy OMEMO bundle')
  const spk = child(el, 'signedPreKeyPublic')
  return {
    ik: b64decode(child(el, 'identityKey').text()),
    spk: b64decode(spk.text()),
    spkId: wireId(spk.attrs.signedPreKeyId, 0xffff_ffff),
    spkSig: b64decode(child(el, 'signedPreKeySignature').text()),
    preKeys: child(el, 'prekeys').getChildren('preKeyPublic', NS_LEGACY_OMEMO).map((key) => ({
      id: wireId(key.attrs.preKeyId, 0xffff_ffff), key: b64decode(key.text()),
    })),
  }
}

export function buildLegacyEncrypted(msg: OmemoMessage): Element {
  if (!msg.iv) throw new Error('missing legacy OMEMO IV')
  return xml('encrypted', { xmlns: NS_LEGACY_OMEMO },
    xml('header', { sid: String(msg.sid) },
      ...msg.keys.map(({ rid, kex, data }) => xml('key',
        kex ? { rid: String(rid), prekey: 'true' } : { rid: String(rid) }, b64encode(data))),
      xml('iv', {}, b64encode(msg.iv)),
    ),
    ...(msg.payload ? [xml('payload', {}, b64encode(msg.payload))] : []),
  )
}

export function parseLegacyEncrypted(el: Element, ownJid: string, ownId: number): OmemoMessage {
  if (!el.is('encrypted', NS_LEGACY_OMEMO)) throw new Error('unexpected legacy OMEMO message')
  const header = child(el, 'header')
  const payloads = el.getChildren('payload', NS_LEGACY_OMEMO)
  if (payloads.length > 1) throw new Error('duplicate legacy OMEMO payload')
  const keys = header.getChildren('key', NS_LEGACY_OMEMO).map((key) => {
    const rid = wireId(key.attrs.rid)
    const flag = key.attrs.prekey
    if (flag !== undefined && !['true', 'false', '1', '0'].includes(flag)) throw new Error('invalid legacy OMEMO prekey flag')
    return { jid: ownJid, rid, kex: flag === 'true' || flag === '1', data: b64decode(key.text()) }
  })
  if (keys.filter(({ rid }) => rid === ownId).length > 1) throw new Error('ambiguous legacy OMEMO recipient')
  return {
    sid: wireId(header.attrs.sid), keys, iv: b64decode(child(header, 'iv').text()),
    ...(payloads[0] ? { payload: b64decode(payloads[0].text()) } : {}),
  }
}

/** Other recipients and XMPP envelope metadata do not identify the copy opened on this device. */
export async function legacyReplayKey(msg: OmemoMessage, ownId: number, senderFingerprint: string): Promise<string | undefined> {
  const key = msg.keys.find(({ rid }) => rid === ownId)
  if (!key || !msg.iv || !msg.payload) return undefined
  const material = JSON.stringify([
    senderFingerprint, msg.sid, key.rid, key.kex, b64encode(key.data), b64encode(msg.iv), b64encode(msg.payload),
  ])
  return b64encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material))))
}
