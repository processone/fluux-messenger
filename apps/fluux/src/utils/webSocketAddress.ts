export function normalizeWebSocketAddress(address: string): string | null {
  const scheme = /^wss?:\/\//i.exec(address)?.[0]
  return scheme ? scheme.toLowerCase() + address.slice(scheme.length) : null
}
