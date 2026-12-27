import type { ConnectOptions, ConnectionMethod } from '../types'

export type ConnectionCredentials = Pick<ConnectOptions,
  'jid' | 'password' | 'resource' | 'lang' | 'disableSmKeepalive' | 'rememberSession'>

export interface RequestedServer {
  readonly address: string
  readonly kind: 'websocket' | 'tcp' | 'host'
}

/** The endpoint selected by discovery or the proxy, before per-attempt security parameters. */
export interface ResolvedTransport {
  readonly server: string
  readonly connectionMethod: ConnectionMethod
}

export interface ConnectionSession {
  // Shared by all attempts so an accepted password change also reaches a transport fallback.
  readonly credentials: ConnectionCredentials
  readonly requestedServer: RequestedServer
  transport: ResolvedTransport
}

const EXPLICIT_SCHEME = /^(?:tcp|tls|wss?):\/\//i

/**
 * The server address with a leading `tcp://`, `tls://`, `ws://` or `wss://`
 * scheme in lowercase; any other text is returned unchanged.
 *
 * URI schemes are case-insensitive (RFC 3986, section 3.1), and a phone keyboard
 * may capitalize the first letter of a typed address. Every later check of the
 * scheme, here and in the native proxy, compares lowercase text.
 */
export function normalizeServerScheme(server: string): string {
  const scheme = EXPLICIT_SCHEME.exec(server)?.[0]
  return scheme ? scheme.toLowerCase() + server.slice(scheme.length) : server
}

/** `server` has already passed through {@link normalizeServerScheme}, once, in Connection.connect. */
export function createServerRequest(server: string, domain: string): RequestedServer {
  const address = server || domain
  const kind = address.startsWith('ws://') || address.startsWith('wss://') ? 'websocket'
    : address.startsWith('tcp://') || address.startsWith('tls://') ? 'tcp' : 'host'
  return { address, kind }
}
