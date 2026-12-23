import { authenticatedPart, b64encode, type OmemoMessage } from '@fluux/omemo'

/**
 * Names one OMEMO 2 delivery to this device, so that a copy of it under other stanza ids can be
 * recognised. Built only from the sender's key and what the message's MAC covers, so a server
 * cannot give a replayed message another name. An empty message is not shown and has no name.
 */
export async function replayKey(msg: OmemoMessage, ownId: number, ownJid: string, senderFingerprint: string): Promise<string | undefined> {
  const part = msg.payload && authenticatedPart(msg, ownId, ownJid)
  if (!part) return undefined
  const material = JSON.stringify(['omemo:2', senderFingerprint, b64encode(part)])
  return b64encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material))))
}
