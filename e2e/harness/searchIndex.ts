import { expect, type Page } from '@playwright/test'

/**
 * Budget for a search test's precondition that its target is indexed. Index writes run one at a
 * time per account, so the target waits behind the demo's seeded history (seeded through the arrival
 * path, one index write per message). That can take tens of seconds on a loaded WebKit runner; the
 * 5 s poll default failed there.
 */
export const SEARCH_INDEX_WAIT_MS = 90_000

/** Stored search document fields (`DocEntry` in packages/fluux-sdk/src/utils/searchIndex.ts). */
type IndexedFields = Partial<Record<'conversationId' | 'messageId' | 'occupantId' | 'stanzaId' | 'body', string>>

interface IndexedMatch {
  fields: IndexedFields
  bodyIncludes?: string
}

interface IndexedWait {
  timeout?: number
}

// Search reads the committed index once per query, so a query typed before its target is indexed
// finds nothing and does not refresh when indexing catches up.
async function expectIndexed(page: Page, match: IndexedMatch, target: string, { timeout = SEARCH_INDEX_WAIT_MS }: IndexedWait = {}) {
  await expect.poll(() => page.evaluate(async ({ fields, bodyIncludes }) => {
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
        const store = tx.objectStore('search-docs')
        const docs = fields.conversationId === undefined
          ? store.getAll()
          : store.index('conversationId').getAll(fields.conversationId)
        tx.oncomplete = () => {
          db.close()
          resolve(docs.result.some(doc =>
            Object.entries(fields).every(([key, value]) => doc[key] === value)
            && (bodyIncludes === undefined || (typeof doc.body === 'string' && doc.body.includes(bodyIncludes)))))
        }
        tx.onabort = () => { db.close(); reject(tx.error) }
      }
    })
  }, match), {
    message: `precondition: ${target} must be indexed before searching`,
    timeout,
  }).toBe(true)
}

export async function expectIndexedBody(page: Page, text: string) {
  await expectIndexed(page, { fields: {}, bodyIncludes: text }, `a message containing "${text}"`)
}

/** Each given field must equal the stored document's, the body included; expectIndexedBody matches part of a body. */
export async function expectIndexedDocument(page: Page, fields: IndexedFields, wait: IndexedWait = {}) {
  await expectIndexed(page, { fields }, `a message with ${JSON.stringify(fields)}`, wait)
}
