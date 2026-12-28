import { expect, type Page } from '@playwright/test'

/**
 * Budget for a search test's precondition that its target is indexed. Index writes run one at a
 * time per account, so the target waits behind the demo's seeded history (seeded through the arrival
 * path, one index write per message). That can take tens of seconds on a loaded WebKit runner.
 */
export const SEARCH_INDEX_WAIT_MS = 90_000

// Search reads the committed index once per query, so a query typed before its target is indexed
// finds nothing and does not refresh when indexing catches up.
export async function expectIndexedBody(page: Page, text: string) {
  await expect.poll(() => page.evaluate(async needle => {
    const name = 'fluux-search-index'
    // Opening a database that does not exist yet would create it without the app's stores.
    if (!(await indexedDB.databases()).some(db => db.name === name)) return false
    return new Promise<boolean>((resolve, reject) => {
      const open = indexedDB.open(name)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        if (!db.objectStoreNames.contains('search-docs')) {
          db.close()
          resolve(false)
          return
        }
        const tx = db.transaction('search-docs', 'readonly')
        const docs = tx.objectStore('search-docs').getAll()
        tx.oncomplete = () => {
          db.close()
          resolve(docs.result.some(doc => typeof doc.body === 'string' && doc.body.includes(needle)))
        }
        tx.onabort = () => { db.close(); reject(tx.error) }
      }
    })
  }, text), {
    message: `precondition: a message containing "${text}" must be indexed before searching`,
    timeout: SEARCH_INDEX_WAIT_MS,
  }).toBe(true)
}
