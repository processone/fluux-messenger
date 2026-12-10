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
   * `undefined` while the server's features are unknown, so a caller can tell
   * "not known yet" from "no archive". After a page reload, the information the
   * previous page saved answers before this connection's discovery does.
   */
  archiveSupport: (state: ConnectionState): boolean | undefined =>
    state.serverInfo?.features?.includes(NS_MAM),
}
