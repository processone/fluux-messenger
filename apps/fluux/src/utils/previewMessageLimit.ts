/**
 * Most messages a read-only preview (search result context, message request)
 * renders. Those views use the non-virtualized list, so every message is a
 * mounted row. Measured with one-line messages, 300 rows opened a preview
 * in about 0.4 to 0.8 s on WebKit; longer messages cost more.
 */
export const PREVIEW_MESSAGE_LIMIT = 300
