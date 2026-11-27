import { openIndexedDB } from '../../utils/idbConnection'

export async function withConsentStorage<T>(action: () => T, onTransactionStart?: () => void): Promise<T> {
  const db = await openIndexedDB('fluux-room-read-coordination', 1, {
    upgrade: db => { db.createObjectStore('consent') },
    onClosed: () => {},
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      // Transactions order commits, not the user's earlier choice. Room edit
      // revisions reject superseded opt-ins before this synchronous commit.
      const transaction = db.transaction('consent', 'readwrite')
      onTransactionStart?.()
      let result: T
      let failure: unknown
      transaction.objectStore('consent').get('turn').onsuccess = () => {
        try { result = action() } catch (error) { failure = error; transaction.abort() }
      }
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Room consent transaction aborted'))
    })
  } finally { db.close() }
}

const activeAttempts = new Set<string>()

// An open connection is a native lifetime witness, including in webviews without
// Web Locks. A probe must not close it on versionchange: only its owner ends it.
export function holdConsentAttempt(name: string, onLost: () => void): Promise<() => Promise<boolean>> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      activeAttempts.add(name)
      db.onclose = () => { activeAttempts.delete(name); onLost() }
      resolve(() => { activeAttempts.delete(name); db.close(); return consentAttemptIdle(name) })
    }
  })
}

export function consentAttemptIdle(name: string): Promise<boolean> {
  // Native deletions cannot be cancelled. Do not queue duplicate probes behind
  // a connection this realm already knows is live.
  if (activeAttempts.has(name)) return Promise.resolve(false)
  return new Promise(resolve => {
    try {
      const request = indexedDB.deleteDatabase(name)
      request.onblocked = () => resolve(false)
      request.onerror = () => resolve(false)
      request.onsuccess = () => resolve(true)
    } catch { resolve(false) }
  })
}
