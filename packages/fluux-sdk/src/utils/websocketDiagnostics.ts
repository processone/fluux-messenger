const WEBSOCKET_SCHEME = /^wss?:\/\//i
const ENDPOINT_SCHEME = /^(?:wss?|https):\/\//i
const INVALID_ENDPOINT = 'WebSocket URL'

/** Identity of a known WebSocket endpoint, including HTTPS links from XEP-0156. */
export function webSocketEndpointForDiagnostics(endpoint: string): string {
  const value = endpoint.replace(/[\t\r\n]/g, '').trim()
  if (!ENDPOINT_SCHEME.test(value)) return INVALID_ENDPOINT
  // URL parsers can otherwise treat the first path segment as a missing authority.
  const authority = value.replace(ENDPOINT_SCHEME, '').split(/[/?#\\]/, 1)[0]
  if (!authority) return INVALID_ENDPOINT
  try {
    return new URL(value).origin
  } catch {
    return INVALID_ENDPOINT
  }
}

/** An unclassified target may be a host or a TCP/TLS URI, not a WebSocket. */
export function endpointForDiagnostics(endpoint: string): string {
  return WEBSOCKET_SCHEME.test(endpoint.trim()) ? webSocketEndpointForDiagnostics(endpoint) : endpoint
}

/** Keep context before an unsafe URL echo. Transport errors may quote URLs with literal spaces. */
export function redactWebSocketUrls(message: string, activeEndpoint?: string): string {
  // HTTPS belongs to this check only when it names the attempt's WebSocket route.
  const httpsOrigin = activeEndpoint && /^https:\/\//i.test(activeEndpoint.trim())
    ? webSocketEndpointForDiagnostics(activeEndpoint)
    : undefined
  // URL parsers remove tabs, CR and LF even between the authority and path.
  const candidates = httpsOrigin ? /\b(?:wss?|https):\/\/(?:\S|[\t\r\n])*/gi : /\bwss?:\/\/(?:\S|[\t\r\n])*/gi
  for (const match of message.matchAll(candidates)) {
    const token = match[0].replace(/["'),;.>]+$/, '')
    const safe = webSocketEndpointForDiagnostics(token)
    if (!WEBSOCKET_SCHEME.test(token) && safe !== httpsOrigin) continue
    if (safe === token) continue
    // Whitespace and quotes do not reliably mark the end of private URL data.
    return message.slice(0, match.index) + safe
  }
  return message
}
