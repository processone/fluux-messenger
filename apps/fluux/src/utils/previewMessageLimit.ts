/**
 * Most messages a read-only preview (search result context, message request)
 * renders. Those views use the non-virtualized list, so every message is a
 * mounted row; 300 keeps opening and Load earlier presses under about a
 * second on WebKit while still showing a useful stretch of conversation.
 */
export const PREVIEW_MESSAGE_LIMIT = 300
