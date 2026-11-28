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
const ATTEMPT_WAIT_MS = 1000

// An open connection is a native lifetime witness, including in webviews without
// Web Locks. A probe must not close it on versionchange: only its owner ends it.
export function holdConsentAttempt(name: string, onLost: () => void): Promise<() => Promise<boolean>> {
  return new Promise((resolve, reject) => {
    let waiting = true
    let created = false
    const timeout = setTimeout(() => {
      waiting = false
      reject(new Error('Room consent ownership unavailable'))
    }, ATTEMPT_WAIT_MS)
    try {
      const request = indexedDB.open(name)
      request.onupgradeneeded = event => {
        if (!waiting) request.transaction?.abort()
        else created = event.oldVersion === 0
      }
      request.onerror = () => { waiting = false; clearTimeout(timeout); reject(request.error) }
      request.onsuccess = () => {
        clearTimeout(timeout)
        const db = request.result
        if (!waiting) {
          db.close()
          // A new database may have committed before its success callback reached
          // this expired opener; an existing witness can still have a live owner.
          if (created) void consentAttemptIdle(name)
          return
        }
        waiting = false
        activeAttempts.add(name)
        db.onclose = () => { activeAttempts.delete(name); onLost() }
        resolve(() => { activeAttempts.delete(name); db.close(); return consentAttemptIdle(name) })
      }
    } catch (error) { waiting = false; clearTimeout(timeout); reject(error) }
  })
}

export function consentAttemptIdle(name: string): Promise<boolean> {
  // Native deletions cannot be cancelled. Do not queue duplicate probes behind
  // a connection this realm already knows is live.
  if (activeAttempts.has(name)) return Promise.resolve(false)
  return new Promise(resolve => {
    // Another context's blocked deletion can hide every callback for this request.
    // A deadline is uncertainty, never evidence that its owner has gone.
    const timeout = setTimeout(() => resolve(false), ATTEMPT_WAIT_MS)
    const finish = (idle: boolean) => { clearTimeout(timeout); resolve(idle) }
    try {
      const request = indexedDB.deleteDatabase(name)
      request.onblocked = () => finish(false)
      request.onerror = () => finish(false)
      request.onsuccess = () => finish(true)
    } catch { finish(false) }
  })
}
