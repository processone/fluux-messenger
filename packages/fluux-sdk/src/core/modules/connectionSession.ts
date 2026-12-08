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

export function createServerRequest(server: string, domain: string): RequestedServer {
  const address = server || domain
  const kind = address.startsWith('ws://') || address.startsWith('wss://') ? 'websocket'
    : address.startsWith('tcp://') || address.startsWith('tls://') ? 'tcp' : 'host'
  return { address, kind }
}
