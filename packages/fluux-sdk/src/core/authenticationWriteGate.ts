// SASL, its inline FAST or stream resumption, and the legacy <resume/>.
const CREDENTIAL_WRITE = /^<(authenticate|auth|response|resume)[\s/>]/

/**
 * Asks `assertPermitted` at the moment a credential reaches the socket: xmpp.js awaits token
 * calculation after the credentials callback, so a check made there can be outdated by the send.
 */
export function gateAuthenticationWrites(
  xmppClient: { write?: (data: string) => Promise<unknown> },
  assertPermitted: () => void,
): void {
  const write = xmppClient.write?.bind(xmppClient)
  if (!write) return
  xmppClient.write = async data => {
    if (CREDENTIAL_WRITE.test(data)) assertPermitted()
    return write(data)
  }
}
