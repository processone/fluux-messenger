import { parseAesgcmUri } from '@fluux/sdk'
import { xml, type Element } from '@xmpp/client'

const OOB = 'jabber:x:oob'

export const isCorrectionMarker = (child: Element): boolean => child.is('replace', 'urn:xmpp:message-correct:0')

/**
 * The children the legacy text must represent. An edit's marker is not one of them: legacy
 * clients read it beside the envelope, which `needsOuterCorrection` asks the SDK to provide.
 */
export const withoutCorrectionMarker = (children: Element[]): Element[] => children.filter(child => !isCorrectionMarker(child))

function uploadUrl(uri: string): string | undefined {
  if (!/^aesgcm:\/\/[^/\\?#\s]+(?:[/?][^\\#\s]*)?#[\da-fA-F]{88}$/.test(uri)) return
  try {
    const { httpsUrl } = parseAesgcmUri(uri)
    const url = new URL(httpsUrl)
    if (!url.username && !url.password) return httpsUrl
  } catch {
    // Invalid media references are not download targets.
  }
}

/** XEP-0454 carries only the URI. Never silently discard a caption or another protected action. */
export function legacyBody(children: Element[]): string | undefined {
  const [body, oob, metadata] = children
  if (body?.name !== 'body' || body.children.some(part => typeof part !== 'string')) return
  const text = body.text()
  if (children.length === 1) return text
  if (children.length > 3 || !oob.is('x', OOB) || (metadata && !metadata.is('file', 'urn:xmpp:file:metadata:0'))) return
  const urls = oob.getChildren('url')
  if (urls.length !== 1) return
  const uri = urls[0].text()
  const url = uploadUrl(uri)
  if (url && (!text || text === url)) return uri
}

export function splitLegacyMedia(children: Element[], caption: string) {
  const [body, oob] = children
  const uri = oob?.getChildText('url')
  const url = uri && uploadUrl(uri)
  if (!url || body.name !== 'body' || body.children.some(part => typeof part !== 'string')) return
  const text = body.text()
  if (text !== caption && text !== caption + '\n' + url) return
  const file = [xml('body', {}, url), ...children.slice(1)]
  if (legacyBody(file) !== uri) return
  return { file, caption: [xml('body', {}, caption)] }
}

/** Restore the SDK attachment shape without putting the secret fragment in the display body.
 * The optional inline JPEG preview (XEP-0454 §3) is not needed to download the file. */
export function legacyContent(text: string): Element[] {
  const [uri, preview, extra] = text.split('\n', 3)
  const url = uploadUrl(uri)
  if (url && extra === undefined &&
      (preview === undefined || /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(preview))) {
    return [xml('body', {}, url), xml('x', { xmlns: OOB }, xml('url', {}, uri))]
  }
  return [xml('body', {}, text)]
}
