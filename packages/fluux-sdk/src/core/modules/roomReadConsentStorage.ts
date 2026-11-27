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

