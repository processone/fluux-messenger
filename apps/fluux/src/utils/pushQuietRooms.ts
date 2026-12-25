const CACHE_NAME = 'fluux-settings'
const CACHE_KEY = '/fluux-quiet-rooms'
let pendingWrite = Promise.resolve()

async function readStored(cache: Cache): Promise<string[]> {
  try {
    const stored = JSON.parse(await (await cache.match(CACHE_KEY))?.text() ?? '[]') as unknown
    return Array.isArray(stored) ? stored.filter((jid): jid is string => typeof jid === 'string') : []
  } catch {
    return []
  }
}

/**
 * Mirror the rooms set to Off for the service worker, which cannot read the
 * stores. `known` is every room the app currently has; `quiet` the Off ones.
 * A room the app does not have yet (a reload before bookmarks arrive) keeps the
 * state last written, so a slow start never makes an Off room's push loud.
 * Writes are serialized within this page.
 */
export async function persistPushQuietRooms(known: Iterable<string>, quiet: Iterable<string>): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  const knownSet = new Set(known)
  const quietSet = new Set(quiet)
  pendingWrite = pendingWrite.then(async () => {
    const cache = await caches.open(CACHE_NAME)
    const kept = (await readStored(cache)).filter(jid => !knownSet.has(jid))
    const next = [...new Set([...kept, ...quietSet])].sort()
    if (next.length === 0) await cache.delete(CACHE_KEY)
    else await cache.put(CACHE_KEY, new Response(JSON.stringify(next)))
  }).catch(() => {})
  await pendingWrite
}

/** Forget every Off room, for sign-out. */
export async function clearPushQuietRooms(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  pendingWrite = pendingWrite.then(async () => {
    await (await caches.open(CACHE_NAME)).delete(CACHE_KEY)
  }).catch(() => {})
  await pendingWrite
}

/** Whether a push `from` (bare or occupant JID) names a room set to Off. */
export async function isQuietRoomPush(from: string | undefined): Promise<boolean> {
  if (!from) return false
  try {
    const bare = from.split('/', 1)[0]
    return (await readStored(await caches.open(CACHE_NAME))).includes(bare)
  } catch {
    return false
  }
}
