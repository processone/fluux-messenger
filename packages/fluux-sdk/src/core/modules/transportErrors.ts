/**
 * Helpers for surfacing transport-level (TLS / TCP) connection failures relayed
 * by the Rust proxy bridge.
 *
 * When the upstream TLS handshake or TCP connect fails, the proxy encodes a
 * stable class in the WebSocket close reason as `"… tls-error <class>"`
 * (e.g. `certificate-expired`). This mirrors the `stream-error <condition>`
 * encoding handled by `streamErrors.ts`. These pure helpers recover the class
 * and turn it into a clear message, and expose a single classifier the app uses
 * to pick localized error UX.
 *
 * Note: genuine TLS-class detection is desktop-only (the proxy). On web the
 * browser hides cert detail behind an opaque close, so `extractTransportErrorClass`
 * returns `null` there and callers keep their generic message.
 */

/** Coarse connection-error kind the UI maps to localized error UX. */
export type ConnectionErrorKind =
  | 'connection-policy'
  | 'tls-certificate'
  | 'tls-other'
  | 'connection-refused'
  | 'timeout'
  | 'auth'
  | 'unknown'

const CONNECTION_ERROR_KINDS = new Set<unknown>([
  'connection-policy', 'tls-certificate', 'tls-other', 'connection-refused', 'timeout', 'auth', 'unknown',
])

function isConnectionErrorKind(value: unknown): value is ConnectionErrorKind {
  return CONNECTION_ERROR_KINDS.has(value)
}

/** Connection failure whose category does not depend on its display message. */
export class ConnectionError extends Error {
  /**
   * Only the person can change the outcome, so reconnection ends rather than repeating it. Read as a
   * property, never by class: each SDK entry point bundles its own class and a minifier renames it.
   */
  readonly settled: boolean

  constructor(message: string, readonly kind: ConnectionErrorKind, options?: ErrorOptions & { settled?: boolean }) {
    super(message, options)
    this.name = 'ConnectionError'
    this.settled = options?.settled === true
  }
}

/** Clear, actionable wording for each transport class we expect to relay. */
const TRANSPORT_ERROR_MESSAGES: Record<string, string> = {
  'minimum-level': 'Minimum connection level was not met. No sign-in data was sent. Retry or edit the endpoint without lowering your minimum.',
  'certificate-expired':
    "The server's security certificate has expired. (certificate-expired)",
  'certificate-name-mismatch':
    "The server's security certificate was issued for a different host. (certificate-name-mismatch)",
  'certificate-untrusted':
    "The server's security certificate is not trusted (self-signed or unknown issuer). (certificate-untrusted)",
  'certificate-changed':
    "The server's certificate does not match the saved trust for this account. (certificate-changed)",
  'certificate-retry-leaf':
    'The server did not present the certificate just reviewed. Connect again to check the current certificate. (certificate-retry-leaf)',
  certificate:
    "The server's security certificate could not be verified. (certificate)",
  timeout: 'The server did not respond in time. (timeout)',
  refused: 'The server refused the connection. (refused)',
}

/**
 * Extract a transport-error class from a bridge close reason or connection
 * error message. Recognizes the proxy's `"… tls-error <class>"` /
 * `"… tls-error: <class>"` encodings, including when wrapped in a verbose
 * WebSocket-close message. Returns the lower-cased class, or `null`.
 */
export function extractTransportErrorClass(text: string): string | null {
  const match = text.match(/tls-error[:\s]+([a-z][a-z-]*)/i)
  return match ? match[1].toLowerCase() : null
}

/**
 * Turn a connection error that encodes a transport class into a clear message.
 * Returns `null` when no transport class is present, so callers keep their
 * existing (transport-level) message unchanged.
 */
export function humanizeTransportError(text: string): string | null {
  const cls = extractTransportErrorClass(text)
  if (!cls) return null
  const detail = TRANSPORT_ERROR_MESSAGES[cls]
  return detail ?? `The connection failed at the transport layer: ${cls}.`
}

/** Auth-failure detection (bad credentials). */
function isAuthErrorText(text: string): boolean {
  const lower = text.toLowerCase()
  return lower.includes('not-authorized') || lower.includes('authentication failed')
}

/**
 * Prefer a structured category. Text parsing supports unstructured errors from
 * xmpp.js, native bridge close reasons, and older SDK consumers.
 */
export function classifyConnectionError(value: unknown): ConnectionErrorKind {
  // SDK entry points are separate bundles, so their Error constructors can differ.
  if (value && typeof value === 'object' && 'kind' in value && isConnectionErrorKind(value.kind)) return value.kind
  const error = value instanceof Error ? value.message : typeof value === 'string' ? value : ''
  if (!error) return 'unknown'
  if (error.toLowerCase().includes('minimum connection level') || extractTransportErrorClass(error) === 'minimum-level') return 'connection-policy'
  const cls = extractTransportErrorClass(error)
  if (cls) {
    if (cls.startsWith('certificate')) return 'tls-certificate'
    if (cls === 'timeout') return 'timeout'
    if (cls === 'refused') return 'connection-refused'
    return 'tls-other'
  }
  if (isAuthErrorText(error)) return 'auth'
  return 'unknown'
}
