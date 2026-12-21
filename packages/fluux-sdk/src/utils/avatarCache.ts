/**
 * Avatar cache using IndexedDB for efficient binary storage
 * See {@link cacheAvatar} for key validation and the uncached display fallback.
 * JID → hash mappings are also stored to enable restoration on app restart
 */

import { avatarCacheState, invalidateAllAvatarVersions, withAvatarIdentity, type AvatarVersion } from './avatarState'
import { clearAllUnansweredLookups } from './unansweredLookups'
import { getBareJid } from '../core/jid'
import { openIndexedDB } from './idbConnection'

const DB_NAME = 'fluux-avatar-cache'
const DB_VERSION = 5
const STORE_NAME = 'avatars'
const HASH_STORE_NAME = 'avatar-hashes'
const NO_AVATAR_STORE_NAME = 'no-avatar-jids'
const PEP_FORBIDDEN_STORE_NAME = 'pep-forbidden-domains'

/**
 * Default TTL for "no avatar" cache entries (24 hours in milliseconds)
 * After this time, we'll re-check if the JID has an avatar
 */
const NO_AVATAR_TTL_MS = 24 * 60 * 60 * 1000
const AVATAR_RETRY_TTL_MS = 5 * 60 * 1000

// Transient error backoff is volatile. Missing replies use the separate
// timeout history in unansweredLookups.ts, not definitive avatar absence.
const avatarRetryAfter = new Map<string, { until: number; hash?: string }>()

/**
 * Default TTL for PEP-forbidden domain cache entries (7 days in milliseconds).
 * Domains that return 'forbidden' or 'service-unavailable' for PEP avatar
 * requests are cached so we skip PEP and go directly to vCard-temp.
 */
const PEP_FORBIDDEN_TTL_MS = 7 * 24 * 60 * 60 * 1000

interface CachedAvatar {
  hash: string // Primary key; see cacheAvatar for key semantics
  data: Blob // Image blob
  mimeType: string // e.g., "image/png"
  timestamp: number // When cached
}

export type AvatarEntityType = 'contact' | 'room' | 'occupant'

export interface AvatarHashMapping {
  jid: string // JID (primary key)
  hash: string // References a CachedAvatar key
  type: AvatarEntityType
}

export interface RoomOccupantAvatarHashMapping {
  occupantId: string
  hash: string
}

export type RoomOccupantAvatarHashesByRoom =
  Map<string, Map<string, string>>

const OCCUPANT_HASH_KEY_PREFIX = 'muc-occupant:'

/**
 * XEP-0421 occupant identifiers are opaque and only stable within one room.
 * Encode both components so an identifier can never collide with a JID mapping
 * or with the same opaque value issued by another room.
 */
function occupantHashMappingKey(roomJid: string, occupantId: string): string {
  return `${OCCUPANT_HASH_KEY_PREFIX}${encodeURIComponent(getBareJid(roomJid))}:${encodeURIComponent(occupantId)}`
}

function parseOccupantHashMappingKey(
  key: string
): { roomJid: string; occupantId: string } | null {
  if (!key.startsWith(OCCUPANT_HASH_KEY_PREFIX)) return null
  const encoded = key.slice(OCCUPANT_HASH_KEY_PREFIX.length)
  const separator = encoded.indexOf(':')
  if (separator < 0) return null
  try {
    return {
      roomJid: decodeURIComponent(encoded.slice(0, separator)),
      occupantId: decodeURIComponent(encoded.slice(separator + 1)),
    }
  } catch {
    return null
  }
}

/**
 * Entry tracking a JID that has been confirmed to have no avatar
 * Used to prevent repeated queries for JIDs without avatars
 */
interface NoAvatarEntry {
  jid: string // JID (primary key)
  timestamp: number // When this was recorded
  type: AvatarEntityType // 'contact' or 'room'
  /** The announced hash this absence answers. An entry without one answers no announcement. */
  hash?: string
}

/**
 * Entry tracking a domain whose server blocks PEP avatar access.
 * Used to skip PEP requests and go directly to vCard-temp.
 */
interface PepForbiddenDomainEntry {
  domain: string // Domain (primary key)
  timestamp: number // When this was recorded
}

let dbPromise: Promise<IDBDatabase> | null = null

/**
 * In-memory pool of active blob URLs, keyed by avatar hash.
 * Ensures deduplication (same hash = same blob URL) and enables
 * proper cleanup via URL.revokeObjectURL().
 */
const blobUrlPool = new Map<string, string>()

/**
 * Lazily shared snapshot of durable XEP-0421 bindings.
 *
 * Room joins complete independently, so each `mucJoined` callback asks for one
 * room. Sharing the grouped snapshot here turns an autojoin burst into one
 * IndexedDB read without coupling the cache layer to join ordering. Successful
 * writes update the loaded snapshot below; clearing avatar data drops it.
 */
let occupantMappingsByRoomPromise:
  Promise<RoomOccupantAvatarHashesByRoom> | null = null

/**
 * In-memory set of domains known to block PEP avatar access.
 * Populated from IndexedDB on load, updated on new forbidden responses.
 * Enables synchronous checks to skip PEP requests entirely.
 */
const pepForbiddenDomains = new Set<string>()

/**
 * Check if IndexedDB is available in the current environment
 */
function isIndexedDBAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

/**
 * Get or initialize the IndexedDB database
 */
function getDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise

  // Silently fail in environments without IndexedDB (e.g., tests)
  if (!isIndexedDBAvailable()) {
    return Promise.reject(new Error('IndexedDB not available'))
  }

  // A failed or closed connection is dropped so a later call reopens it.
  const forget = () => {
    if (dbPromise === opening) dbPromise = null
  }
  const opening = openIndexedDB(DB_NAME, DB_VERSION, {
    onClosed: forget,
    upgrade: (db, _oldVersion, transaction) => {
      // Avatar blob store (v1)
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'hash' })
      }
      // JID → hash mapping store (v2)
      if (!db.objectStoreNames.contains(HASH_STORE_NAME)) {
        const hashStore = db.createObjectStore(HASH_STORE_NAME, { keyPath: 'jid' })
        hashStore.createIndex('type', 'type', { unique: false })
      }
      // No-avatar JIDs store (v3) - negative cache
      // Read only by JID, so it carries no index.
      if (!db.objectStoreNames.contains(NO_AVATAR_STORE_NAME)) {
        db.createObjectStore(NO_AVATAR_STORE_NAME, { keyPath: 'jid' })
      } else {
        const noAvatarStore = transaction.objectStore(NO_AVATAR_STORE_NAME)
        if (noAvatarStore.indexNames.contains('type')) noAvatarStore.deleteIndex('type')
      }
      // PEP-forbidden domains store (v4) - domain-level negative cache
      if (!db.objectStoreNames.contains(PEP_FORBIDDEN_STORE_NAME)) {
        db.createObjectStore(PEP_FORBIDDEN_STORE_NAME, { keyPath: 'domain' })
      }
    },
  })
  dbPromise = opening
  void opening.catch(forget)
  return opening
}

function isLocalAvatarKey(hash: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hash)
}

/** Whether a row for `hash` is stored, read without taking a write lock. */
async function isStored(hash: string): Promise<boolean> {
  try {
    const db = await getDB()
    return await new Promise<boolean>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).count(hash)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result > 0)
    })
  } catch {
    return false
  }
}

async function contentAvatarHash(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function matchesAvatarKey(hash: string, bytes: ArrayBuffer): Promise<boolean> {
  return isLocalAvatarKey(hash) || await contentAvatarHash(bytes) === hash.toLowerCase()
}

function decodeAvatarBytes(base64: string): ArrayBuffer {
  const binary = atob(base64)
  return Uint8Array.from(binary, byte => byte.charCodeAt(0)).buffer
}

async function restoreCachedAvatar(db: IDBDatabase, avatar: CachedAvatar): Promise<string | null> {
  if (!await matchesAvatarKey(avatar.hash, await avatar.data.arrayBuffer())) {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      transaction.objectStore(STORE_NAME).delete(avatar.hash)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    return null
  }

  const existing = blobUrlPool.get(avatar.hash)
  if (existing) return existing
  const url = URL.createObjectURL(avatar.data)
  blobUrlPool.set(avatar.hash, url)
  return url
}

/**
 * Get a cached avatar using the key validation policy in {@link cacheAvatar}.
 * Invalid persisted entries are deleted before a URL can be exposed; pooled
 * URLs have already passed validation and can be reused without rehashing.
 * @returns Blob URL if cached and valid, null otherwise
 */
export async function getCachedAvatar(hash: string): Promise<string | null> {
  // Return existing blob URL if already created for this hash
  const existing = blobUrlPool.get(hash)
  if (existing) return existing

  try {
    const db = await getDB()
    const avatar = await new Promise<CachedAvatar | undefined>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.get(hash)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result as CachedAvatar | undefined)
    })
    return avatar ? await restoreCachedAvatar(db, avatar) : null
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get cached avatar:', error)
    }
    return null
  }
}

/**
 * Cache an avatar after checking its key against the decoded image bytes.
 * SHA-1 keys are compared case-insensitively. UUID-shaped keys identify locally
 * keyed avatars and bypass content verification so they remain restorable.
 * Mismatched bytes never enter IndexedDB or the shared URL pool, and do not
 * replace an existing valid entry. The returned data URI lets the caller display
 * the received image without sharing it with other entities announcing the hash.
 *
 * @param hash - SHA-1 hash of the avatar or a locally generated UUID
 * @param base64 - Base64-encoded image data
 * @param mimeType - MIME type (e.g., "image/png")
 * @returns Blob URL for accepted data, or an uncached data URI on a key mismatch
 */
export async function cacheAvatar(
  hash: string,
  base64: string,
  mimeType: string
): Promise<string> {
  const bytes = decodeAvatarBytes(base64)
  if (!await matchesAvatarKey(hash, bytes)) return `data:${mimeType};base64,${base64}`
  return storeVerifiedAvatar(hash, bytes, mimeType)
}

/** No display URL is produced for bytes that do not match an advertised content hash. */
export async function cacheMatchedAvatar(
  hashes: readonly string[], base64: string, mimeType: string,
): Promise<{ hash: string; url: string } | null> {
  let bytes: ArrayBuffer
  try {
    bytes = decodeAvatarBytes(base64)
  } catch {
    return null
  }
  if (!bytes.byteLength) return null
  const hash = await contentAvatarHash(bytes)
  if (!hashes.includes(hash)) return null
  return { hash, url: await storeVerifiedAvatar(hash, bytes, mimeType) }
}

async function storeVerifiedAvatar(hash: string, bytes: ArrayBuffer, mimeType: string): Promise<string> {
  if (blobUrlPool.has(hash) && !isLocalAvatarKey(hash) && await isStored(hash)) {
    // A SHA-1 key names its bytes and they just matched it, so an entry that is already
    // stored and pooled is this very image: rewriting it would only churn a write and
    // revoke a URL that mounted avatars are showing. The pool is read again after the
    // lookup, since a refresh or revoke may have replaced the URL while it ran.
    const pooled = blobUrlPool.get(hash)
    if (pooled) return pooled
  }
  const existingUrl = blobUrlPool.get(hash)
  if (existingUrl) {
    URL.revokeObjectURL(existingUrl)
    blobUrlPool.delete(hash)
  }

  const blob = new Blob([bytes], { type: mimeType })
  try {
    const db = await getDB()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const avatar: CachedAvatar = {
        hash,
        data: blob,
        mimeType,
        timestamp: Date.now(),
      }
      const request = store.put(avatar)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to cache avatar:', error)
    }
  }

  // Create blob URL, track in pool, and return
  const url = URL.createObjectURL(blob)
  blobUrlPool.set(hash, url)
  return url
}

/**
 * Clear all cached avatars
 */
export async function clearAllAvatars(): Promise<void> {
  try {
    const db = await getDB()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.clear()

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to clear avatar cache:', error)
    }
  }
}

// =============================================================================
// Avatar Hash Mapping Functions (JID → hash)
// =============================================================================

/**
 * Save a JID → hash mapping for avatar restoration
 */
export async function saveAvatarHash(
  jid: string, hash: string, type: AvatarEntityType,
  version: AvatarVersion = avatarCacheState.capture(jid),
): Promise<void> {
  if (version.jid !== jid) version = withAvatarIdentity(avatarCacheState.capture(jid), version)
  await version.write(() => writeAvatarHash(jid, hash, type, version))
}

async function writeAvatarHash(jid: string, hash: string, type: AvatarEntityType, version: AvatarVersion): Promise<void> {
  try {
    const db = await getDB()
    if (!version.current()) return
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(HASH_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(HASH_STORE_NAME)
      const mapping: AvatarHashMapping = { jid, hash, type }
      const request = store.put(mapping)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })

    if (type === 'occupant' && occupantMappingsByRoomPromise) {
      const parsed = parseOccupantHashMappingKey(jid)
      if (parsed) {
        const byRoom = await occupantMappingsByRoomPromise
        if (!version.current()) return
        const roomMappings = byRoom.get(parsed.roomJid)
        if (roomMappings) {
          roomMappings.set(parsed.occupantId, hash)
        } else {
          byRoom.set(parsed.roomJid, new Map([[parsed.occupantId, hash]]))
        }
      }
    }
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to save avatar hash mapping:', error)
    }
  }
}

export async function deleteAvatarHash(jid: string, version = avatarCacheState.invalidate(jid)): Promise<void> {
  await version.write(() => removeAvatarHash(jid, version))
}

async function removeAvatarHash(jid: string, version: AvatarVersion): Promise<void> {
  try {
    const db = await getDB()
    if (!version.current()) return
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(HASH_STORE_NAME, 'readwrite')
      transaction.objectStore(HASH_STORE_NAME).delete(jid)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    })
  } catch (error) {
    if (isIndexedDBAvailable()) console.warn('Failed to delete avatar hash mapping:', error)
  }
}

/**
 * Get the avatar hash for a JID
 */
export async function getAvatarHash(jid: string): Promise<string | null> {
  try {
    const db = await getDB()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(HASH_STORE_NAME, 'readonly')
      const store = transaction.objectStore(HASH_STORE_NAME)
      const request = store.get(jid)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const result = request.result as AvatarHashMapping | undefined
        resolve(result?.hash ?? null)
      }
    })
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get avatar hash:', error)
    }
    return null
  }
}

/**
 * Read all avatar hash mappings, optionally filtered by type.
 *
 * Unlike the public compatibility wrapper below, this returns `null` when the
 * IndexedDB read fails so memoized callers can distinguish a transient failure
 * from a genuinely empty store.
 */
export async function tryGetAllAvatarHashes(
  type?: AvatarEntityType
): Promise<AvatarHashMapping[] | null> {
  try {
    const db = await getDB()
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(HASH_STORE_NAME, 'readonly')
      const store = transaction.objectStore(HASH_STORE_NAME)

      let request: IDBRequest
      if (type) {
        const index = store.index('type')
        request = index.getAll(type)
      } else {
        request = store.getAll()
      }

      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        resolve(request.result as AvatarHashMapping[])
      }
    })
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to get avatar hash mappings:', error)
    }
    return null
  }
}

/**
 * Get all avatar hash mappings, optionally filtered by type.
 *
 * Keep returning an empty array on storage errors for existing callers.
 */
export async function getAllAvatarHashes(
  type?: AvatarEntityType
): Promise<AvatarHashMapping[]> {
  return (await tryGetAllAvatarHashes(type)) ?? []
}

/**
 * Persist the avatar hash advertised for one XEP-0421 identity.
 *
 * This deliberately stores a room-scoped opaque key rather than treating the
 * occupant-id as a JID. The avatar blob itself remains globally deduplicated by
 * hash in the avatars store.
 */
export async function saveRoomOccupantAvatarHash(
  roomJid: string,
  occupantId: string,
  hash: string,
  version: AvatarVersion = avatarCacheState.capture(occupantHashMappingKey(roomJid, occupantId)),
): Promise<void> {
  await saveAvatarHash(
    occupantHashMappingKey(roomJid, occupantId),
    hash,
    'occupant',
    version,
  )
}

/** Return every persisted occupant-id→hash binding for one room. */
export async function getRoomOccupantAvatarHashes(
  roomJid: string
): Promise<RoomOccupantAvatarHashMapping[]> {
  if (!occupantMappingsByRoomPromise) {
    const snapshotPromise = tryGetAllAvatarHashes('occupant').then((mappings) => {
      if (mappings === null) {
        // Do not turn a transient IndexedDB failure into a session-long empty
        // snapshot. The current caller falls back, while the next join retries.
        if (occupantMappingsByRoomPromise === snapshotPromise) {
          occupantMappingsByRoomPromise = null
        }
        return new Map()
      }
      return groupRoomOccupantAvatarHashes(mappings)
    })
    occupantMappingsByRoomPromise = snapshotPromise
  }
  const mappingsByRoom = await occupantMappingsByRoomPromise
  const roomMappings = mappingsByRoom.get(getBareJid(roomJid))
  return roomMappings
    ? [...roomMappings].map(([occupantId, hash]) => ({ occupantId, hash }))
    : []
}

/**
 * Group persisted XEP-0421 avatar aliases from one hash-store read.
 *
 * Blob URL refresh runs across every joined room, so grouping once avoids one
 * full IndexedDB index read and one full scan per room.
 */
export function groupRoomOccupantAvatarHashes(
  mappings: readonly AvatarHashMapping[]
): RoomOccupantAvatarHashesByRoom {
  const byRoom: RoomOccupantAvatarHashesByRoom = new Map()
  for (const mapping of mappings) {
    if (mapping.type !== 'occupant') continue
    const parsed = parseOccupantHashMappingKey(mapping.jid)
    if (!parsed) continue
    const roomMappings = byRoom.get(parsed.roomJid)
    if (roomMappings) {
      roomMappings.set(parsed.occupantId, mapping.hash)
    } else {
      byRoom.set(
        parsed.roomJid,
        new Map([[parsed.occupantId, mapping.hash]])
      )
    }
  }
  return byRoom
}

/**
 * Seed the shared occupant snapshot from a broader hash-store read.
 *
 * Blob URL refresh already reads every mapping, so reusing that result avoids
 * a second grouping while preserving a snapshot that another caller loaded.
 */
export async function seedRoomOccupantAvatarHashes(
  mappings: readonly AvatarHashMapping[] | null
): Promise<RoomOccupantAvatarHashesByRoom> {
  if (!occupantMappingsByRoomPromise && mappings !== null) {
    occupantMappingsByRoomPromise = Promise.resolve(
      groupRoomOccupantAvatarHashes(mappings)
    )
  }
  // `null` denotes a failed read. Reuse an existing good snapshot if present,
  // but never memoize an empty replacement for the failed read.
  return occupantMappingsByRoomPromise ?? new Map()
}

/**
 * Clear all avatar hash mappings
 */
export async function clearAllAvatarHashes(): Promise<void> {
  await invalidateAllAvatarVersions()
  try {
    const db = await getDB()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(HASH_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(HASH_STORE_NAME)
      const request = store.clear()

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
    occupantMappingsByRoomPromise = null
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to clear avatar hash mappings:', error)
    }
  }
}

// =============================================================================
// No-Avatar Negative Cache Functions
// =============================================================================

/**
 * The negative cache entry still in force for a JID, if any.
 * Expired entries are removed as they are read.
 */
async function readNoAvatar(jid: string, ttlMs: number): Promise<{ hash?: string } | null> {
  const version = avatarCacheState.capture(jid)
  const retry = avatarRetryAfter.get(jid)
  if (retry !== undefined) {
    if (Date.now() < retry.until) return retry
    avatarRetryAfter.delete(jid)
  }
  try {
    const db = await getDB()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(NO_AVATAR_STORE_NAME, 'readonly')
      const store = transaction.objectStore(NO_AVATAR_STORE_NAME)
      const request = store.get(jid)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const result = request.result as NoAvatarEntry | undefined
        if (!result) {
          resolve(null)
          return
        }
        // Check if the entry is still valid (not expired)
        const age = Date.now() - result.timestamp
        if (age > ttlMs) {
          // Entry expired, delete it and return null
          void version.write(async () => {
            await new Promise<void>((done, fail) => {
              const cleanup = db.transaction(NO_AVATAR_STORE_NAME, 'readwrite')
              const entries = cleanup.objectStore(NO_AVATAR_STORE_NAME)
              const latest = entries.get(jid)
              latest.onsuccess = () => {
                if (latest.result?.timestamp === result.timestamp && latest.result?.hash === result.hash) entries.delete(jid)
              }
              cleanup.oncomplete = () => done()
              cleanup.onerror = () => fail(cleanup.error)
            })
          }).catch(() => {})
          resolve(null)
        } else {
          resolve(result)
        }
      }
    })
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to check no-avatar cache:', error)
    }
    return null
  }
}

/**
 * Check whether avatar queries should wait for a negative cache entry to expire.
 * Includes confirmed absence and short, volatile backoff after a failed query.
 *
 * @param jid - The JID to check
 * @param ttlMs - Time-to-live in milliseconds (default: 24 hours)
 */
export async function hasNoAvatar(jid: string, ttlMs: number = NO_AVATAR_TTL_MS): Promise<boolean> {
  return (await readNoAvatar(jid, ttlMs)) !== null
}

/**
 * Check whether a negative cache entry already answers an announced avatar hash.
 *
 * Presence repeats an unchanged XEP-0153 hash on every status change and in every
 * room its sender occupies, so a repeated hash is not evidence that the avatar
 * changed. Only an entry recorded for that same hash counts.
 *
 * @param jid - The JID the announcement is about
 * @param hash - The announced avatar hash
 * @param ttlMs - Time-to-live in milliseconds (default: 24 hours)
 */
export async function hasNoAvatarForHash(
  jid: string,
  hash: string,
  ttlMs: number = NO_AVATAR_TTL_MS,
): Promise<boolean> {
  return (await readNoAvatar(jid, ttlMs))?.hash === hash
}

export function getNoAvatarWriteToken(jid: string): symbol {
  return avatarCacheState.capture(jid).token
}

/**
 * Record confirmed avatar absence or a transient query failure.
 *
 * @param jid - The queried JID
 * @param type - Whether this is a 'contact', a 'room' or an anonymous 'occupant'
 * @param outcome - Only definitive absence is persisted; transient failures back off in memory
 * @param token - Captured owner version or legacy write token; later evidence voids stale writes
 * @param hash - The announced avatar hash the query answered, if any
 */
export async function markNoAvatar(
  jid: string,
  type: AvatarEntityType,
  outcome: 'definitive' | 'transient',
  token: symbol | AvatarVersion = getNoAvatarWriteToken(jid),
  hash?: string,
): Promise<void> {
  const version = (typeof token === 'symbol' ? avatarCacheState.capture(jid) : token).absence()
  if (typeof token === 'symbol' && version.token !== token) return
  await version.write(() => writeNoAvatar(jid, type, outcome, version, hash))
}

async function writeNoAvatar(jid: string, type: AvatarEntityType, outcome: 'definitive' | 'transient', version: AvatarVersion, hash?: string): Promise<void> {
  if (outcome === 'transient') {
    avatarRetryAfter.set(jid, { until: Date.now() + AVATAR_RETRY_TTL_MS, hash })
    return
  }
  avatarRetryAfter.delete(jid)
  const expiresAt = Date.now() + NO_AVATAR_TTL_MS
  try {
    const db = await getDB()
    if (!version.current()) return
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(NO_AVATAR_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(NO_AVATAR_STORE_NAME)
      const entry: NoAvatarEntry = {
        jid,
        timestamp: Date.now(),
        type,
        ...(hash !== undefined && { hash }),
      }
      const request = store.put(entry)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    if (version.current()) avatarRetryAfter.set(jid, { until: expiresAt, hash })
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to mark JID as no-avatar:', error)
    }
  }
}

/**
 * Remove a JID from the no-avatar cache
 * Call this when we discover the JID now has an avatar
 *
 * @param jid - The JID to remove from the cache
 */
export async function clearNoAvatar(jid: string, version = avatarCacheState.invalidate(jid)): Promise<void> {
  await version.write(() => removeNoAvatar(jid, version))
}

async function removeNoAvatar(jid: string, version: AvatarVersion): Promise<void> {
  avatarRetryAfter.delete(jid)
  try {
    const db = await getDB()
    if (!version.current()) return
    // Presence repeats an unchanged avatar hash on every status change in every room,
    // so most clears find nothing: look first, without a write lock, and only delete a row that exists.
    const stored = await new Promise<boolean>((resolve, reject) => {
      const request = db.transaction(NO_AVATAR_STORE_NAME, 'readonly').objectStore(NO_AVATAR_STORE_NAME).count(jid)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result > 0)
    })
    if (!stored || !version.current()) return
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(NO_AVATAR_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(NO_AVATAR_STORE_NAME)
      const request = store.delete(jid)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    // Only log if IndexedDB is available (skip in test environments)
    if (isIndexedDBAvailable()) {
      console.warn('Failed to clear no-avatar entry:', error)
    }
  }
}

/**
 * Clear all no-avatar entries and unanswered avatar lookup history.
 */
export async function clearAllNoAvatarEntries(): Promise<void> {
  await invalidateAllAvatarVersions()
  await clearAllUnansweredLookups()
  avatarRetryAfter.clear()
  try {
    const db = await getDB()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(NO_AVATAR_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(NO_AVATAR_STORE_NAME)
      const request = store.clear()

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to clear no-avatar entries:', error)
    }
  }
}

// =============================================================================
// PEP-Forbidden Domain Cache Functions
// =============================================================================

/**
 * Check if a domain is known to block PEP avatar access (synchronous).
 * Returns true if the domain previously returned 'forbidden' or
 * 'service-unavailable' for PEP avatar requests.
 */
export function isPepForbiddenDomain(domain: string): boolean {
  return pepForbiddenDomains.has(domain)
}

/**
 * Mark a domain as blocking PEP avatar access.
 * Adds to in-memory Set and persists to IndexedDB.
 */
export async function markPepForbiddenDomain(domain: string): Promise<void> {
  pepForbiddenDomains.add(domain)

  try {
    const db = await getDB()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(PEP_FORBIDDEN_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(PEP_FORBIDDEN_STORE_NAME)
      const entry: PepForbiddenDomainEntry = {
        domain,
        timestamp: Date.now(),
      }
      const request = store.put(entry)

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to persist PEP-forbidden domain:', error)
    }
  }
}

/**
 * Load PEP-forbidden domains from IndexedDB into the in-memory Set.
 * Expired entries (older than TTL) are removed during load.
 * Call once at startup before avatar fetches begin.
 */
export async function loadPepForbiddenDomains(ttlMs: number = PEP_FORBIDDEN_TTL_MS): Promise<void> {
  try {
    const db = await getDB()
    const transaction = db.transaction(PEP_FORBIDDEN_STORE_NAME, 'readwrite')
    const store = transaction.objectStore(PEP_FORBIDDEN_STORE_NAME)
    const entries: PepForbiddenDomainEntry[] = await new Promise((resolve, reject) => {
      const request = store.getAll()
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result as PepForbiddenDomainEntry[])
    })

    const cutoff = Date.now() - ttlMs
    for (const entry of entries) {
      if (entry.timestamp < cutoff) {
        // Expired — remove from IndexedDB
        store.delete(entry.domain)
      } else {
        pepForbiddenDomains.add(entry.domain)
      }
    }
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to load PEP-forbidden domains:', error)
    }
  }
}

/**
 * Clear all PEP-forbidden domain entries (in-memory and IndexedDB).
 */
export async function clearAllPepForbiddenDomains(): Promise<void> {
  pepForbiddenDomains.clear()

  try {
    const db = await getDB()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(PEP_FORBIDDEN_STORE_NAME, 'readwrite')
      const store = transaction.objectStore(PEP_FORBIDDEN_STORE_NAME)
      const request = store.clear()

      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  } catch (error) {
    if (isIndexedDBAvailable()) {
      console.warn('Failed to clear PEP-forbidden domains:', error)
    }
  }
}

/**
 * Revoke all tracked avatar blob URLs.
 * Call on disconnect or when clearing all avatar data.
 */
export function revokeAllBlobUrls(): void {
  for (const url of blobUrlPool.values()) {
    URL.revokeObjectURL(url)
  }
  blobUrlPool.clear()
}

/**
 * Re-create avatar blob URLs from IndexedDB with {@link getCachedAvatar}'s
 * validation policy, omitting invalid entries.
 * Call after events that invalidate blob URLs (e.g., WebKit reclaiming
 * memory during sleep). Returns a map of hash → fresh blob URL.
 */
export async function refreshAllBlobUrls(): Promise<Map<string, string>> {
  // Revoke the existing blob URLs before recreating them. On a real OS
  // sleep-wake WebKit may already have reclaimed them, but on an ordinary SM
  // resumption (a network blip) they are still live — clearing without revoking
  // would orphan them and leak decoded-image memory on every resumption.
  revokeAllBlobUrls()

  const freshUrls = new Map<string, string>()
  try {
    const db = await getDB()
    const transaction = db.transaction(STORE_NAME, 'readonly')
    const store = transaction.objectStore(STORE_NAME)
    const allAvatars: CachedAvatar[] = await new Promise((resolve, reject) => {
      const request = store.getAll()
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result as CachedAvatar[])
    })

    for (const avatar of allAvatars) {
      const url = await restoreCachedAvatar(db, avatar)
      if (url) freshUrls.set(avatar.hash, url)
    }
  } catch {
    // Silently fail — avatars will show fallback initials
  }
  return freshUrls
}

/**
 * Reset the blob URL pool without revoking URLs.
 * For test isolation only.
 */
export function _resetBlobUrlPoolForTesting(): void {
  blobUrlPool.clear()
}

/**
 * Diagnostic counter of SM resumptions that triggered an avatar blob-URL refresh.
 * Lets the opt-in memory probe correlate blob-pool growth against resume count —
 * a flat pool size across many resumes confirms the SM-resume leak class is gone.
 */
let avatarResumeCount = 0

/** Current number of live avatar blob URLs. Diagnostic only. */
export function getBlobUrlPoolSize(): number {
  return blobUrlPool.size
}

/** Record one SM resumption that triggered a blob-URL refresh. Diagnostic only. */
export function bumpAvatarResumeCount(): void {
  avatarResumeCount++
}

/** Number of SM resumptions seen this session. Diagnostic only. */
export function getAvatarResumeCount(): number {
  return avatarResumeCount
}

/**
 * Reset the PEP-forbidden domains set.
 * For test isolation only.
 * @internal
 */
export function _resetPepForbiddenDomainsForTesting(): void {
  pepForbiddenDomains.clear()
}

/**
 * Reset the database instance.
 * For test isolation only.
 * @internal
 */
export function _resetDBForTesting(): void {
  dbPromise = null
  occupantMappingsByRoomPromise = null
}

/**
 * Clear all avatar data (blobs, hash mappings, and no-avatar entries)
 */
export async function clearAllAvatarData(): Promise<void> {
  revokeAllBlobUrls()
  await Promise.all([
    clearAllAvatars(),
    clearAllAvatarHashes(),
    clearAllNoAvatarEntries(),
    clearAllPepForbiddenDomains(),
  ])
}
