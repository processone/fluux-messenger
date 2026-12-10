import { NS_MAM } from '../core/namespaces'
import type { ConnectionState } from './connectionStore'

/**
 * Selectors for connectionStore.
 *
 * @example
 * ```tsx
 * import { connectionSelectors } from '@fluux/sdk'
 * import { useConnectionStore } from '@fluux/sdk/react'
 *
 * const archiveSupport = useConnectionStore(connectionSelectors.archiveSupport)
 * ```
 */
export const connectionSelectors = {
  /**
   * Whether the server keeps a message archive (XEP-0313).
   * `undefined` until server discovery has answered, so a caller can tell
   * "not known yet" from "no archive".
   */
  archiveSupport: (state: ConnectionState): boolean | undefined =>
    state.serverInfo?.features?.includes(NS_MAM),
}
