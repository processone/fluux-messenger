/** Whether the address is a ws:// or wss:// URL; URI schemes match in any letter case. */
export function isWebSocketAddress(address: string): boolean {
  return /^wss?:\/\//i.test(address)
}
