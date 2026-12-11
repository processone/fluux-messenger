export const emojiSearchCacheName = 'fluux-emoji-search'

export function isCacheableEmojiPack(response: Response) {
  // Some static hosts serve an HTML fallback with status 200 for a missing asset.
  return response.status === 200
    && /^application\/json\b/i.test(response.headers.get('content-type') ?? '')
}
