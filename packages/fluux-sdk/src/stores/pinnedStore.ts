import { createStore } from 'zustand/vanilla'
import { buildScopedStorageKey, getStorageScopeJid } from '../utils/storageScope'
import { getBareJid } from '../core/jid'
import type { PinnedConversation } from '../core/types/pinned'

const STORAGE_KEY = 'fluux:pinned-conversations'

interface StoredPins {
  pins: PinnedConversation[]
  /** Edits made here that the server has not acknowledged. */
  dirty: boolean
  /** The list last known to be on the server: what unsent edits are measured against. */
  base?: PinnedConversation[]
}

/**
 * Pinned conversation shortcuts of the connected account
 * (docs/XEP-PINNED_CONVERSATIONS.md).
 *
 * `pins` is the ordered list the app bar shows. Every local change applies at
 * once, is kept in a local copy so a restart or a server that refuses still
 * has it, and marks the list `dirty` until the sync side effect has published
 * it. Nothing is published before `synced`: an answered first read.
 *
 * @category Stores
 */
export interface PinnedState {
  pins: PinnedConversation[]
  /** Local edits the server has not taken yet. */
  dirty: boolean
  /** The list last known to be on the server; unsent edits are the difference from it. */
  base: PinnedConversation[]
  /** True once a read of the server node was answered in this session. */
  synced: boolean
  /** True when the server refused the node: pins stay on this device. */
  refused: boolean
  pin: (jid: string, kind: PinnedConversation['kind']) => void
  unpin: (jid: string) => void
  /** Move one place toward the start (-1) or the end (1). */
  move: (jid: string, direction: -1 | 1) => void
  /** Put the pin at a zero-based index of the current list. */
  moveTo: (jid: string, index: number) => void
  /** Load the local copy of the signed-in account's pins. */
  hydrate: () => void
  /** Adopt the server's list: not an edit, so not dirty. */
  applyRemote: (pins: PinnedConversation[]) => void
  /**
   * Take in a server list while unsent edits may exist: keep both devices'
   * additions and removals. Dirty only when the result differs from the server's list.
   */
  reconcile: (server: PinnedConversation[]) => void
  /** The server holds no list: this device's pins become what it is seeded with. */
  seed: () => void
  markPublished: (published: PinnedConversation[]) => void
  /** Mark the list as not yet on the server, so it is published. */
  markDirty: () => void
  setSynced: (synced: boolean) => void
  setRefused: (refused: boolean) => void
  reset: () => void
}

const initial = { pins: [] as PinnedConversation[], dirty: false, base: [] as PinnedConversation[], synced: false, refused: false }

/**
 * Merge unsent local edits into a newer server list. `base` is the list the
 * edits started from: what `local` added over it is kept, what it removed
 * stays removed, and everything else follows the server. When the server did
 * not change, `local` is returned whole so a pure reorder survives.
 */
export function mergePins(base: PinnedConversation[], local: PinnedConversation[], server: PinnedConversation[]): PinnedConversation[] {
  if (samePins(base, server)) return local
  const inBase = new Set(base.map((p) => p.jid))
  const inLocal = new Set(local.map((p) => p.jid))
  const removed = new Set([...inBase].filter((jid) => !inLocal.has(jid)))
  const kept = server.filter((p) => !removed.has(p.jid))
  const present = new Set(kept.map((p) => p.jid))
  return [...kept, ...local.filter((p) => !inBase.has(p.jid) && !present.has(p.jid))]
}

function read(key: string): StoredPins | undefined {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<StoredPins>
    if (!Array.isArray(parsed.pins)) return undefined
    const seen = new Set<string>()
    const pins = parsed.pins.filter((p): p is PinnedConversation => {
      const ok = !!p && typeof p.jid === 'string' && (p.kind === 'chat' || p.kind === 'room') && !seen.has(p.jid)
      if (ok) seen.add(p.jid)
      return ok
    })
    const dirty = parsed.dirty === true
    // A copy saved before the baseline was kept: a clean one was the server's list; a dirty one has none.
    const base = Array.isArray(parsed.base) ? parsed.base.filter((p): p is PinnedConversation => !!p && typeof p.jid === 'string' && (p.kind === 'chat' || p.kind === 'room')) : dirty ? [] : pins
    return { pins, dirty, base }
  } catch {
    return undefined
  }
}

function write(state: Pick<PinnedState, 'pins' | 'dirty' | 'base'>): void {
  try {
    localStorage.setItem(buildScopedStorageKey(STORAGE_KEY), JSON.stringify({ pins: state.pins, dirty: state.dirty, base: state.base } satisfies StoredPins))
  } catch { /* storage unavailable: the list stays in memory */ }
}

export function samePins(a: PinnedConversation[], b: PinnedConversation[]): boolean {
  return a.length === b.length && a.every((p, i) => p.jid === b[i].jid && p.kind === b[i].kind)
}

export const pinnedStore = createStore<PinnedState>()((set, get) => {
  const edit = (pins: PinnedConversation[]) => {
    if (samePins(pins, get().pins)) return
    const next = { pins, dirty: true, base: get().base }
    write(next)
    set({ pins, dirty: true })
  }
  return {
    ...initial,
    pin: (jid, kind) => {
      const bare = getBareJid(jid)
      if (get().pins.some((p) => p.jid === bare)) return
      edit([...get().pins, { jid: bare, kind }])
    },
    unpin: (jid) => edit(get().pins.filter((p) => p.jid !== getBareJid(jid))),
    move: (jid, direction) => {
      const index = get().pins.findIndex((p) => p.jid === jid)
      if (index >= 0) get().moveTo(jid, index + direction)
    },
    moveTo: (jid, index) => {
      const pins = get().pins
      const from = pins.findIndex((p) => p.jid === jid)
      if (from < 0 || index < 0 || index >= pins.length) return
      const next = pins.slice()
      const [moved] = next.splice(from, 1)
      next.splice(index, 0, moved)
      edit(next)
    },
    hydrate: () => {
      const stored = read(buildScopedStorageKey(STORAGE_KEY))
      set({ ...initial, pins: stored?.pins ?? [], dirty: stored?.dirty ?? false, base: stored?.base ?? [] })
    },
    applyRemote: (pins) => {
      write({ pins, dirty: false, base: pins })
      set({ pins, dirty: false, base: pins })
    },
    reconcile: (server) => {
      const { pins, dirty, base } = get()
      if (!dirty) {
        if (!samePins(pins, server) || !samePins(base, server)) get().applyRemote(server)
        return
      }
      const merged = mergePins(base, pins, server)
      const next = { pins: merged, dirty: !samePins(merged, server), base: server }
      write(next)
      set(next)
    },
    seed: () => {
      const next = { pins: get().pins, dirty: get().pins.length > 0, base: [] as PinnedConversation[] }
      write(next)
      set(next)
    },
    // Clean only when nothing changed while the publish was in flight.
    markPublished: (published) => {
      if (!samePins(published, get().pins)) {
        // An edit landed during the publish: the server now holds `published`, so measure from it.
        write({ pins: get().pins, dirty: true, base: published })
        set({ base: published })
        return
      }
      write({ pins: published, dirty: false, base: published })
      set({ dirty: false, base: published })
    },
    markDirty: () => {
      write({ pins: get().pins, dirty: true, base: get().base })
      set({ dirty: true })
    },
    setSynced: (synced) => set({ synced }),
    setRefused: (refused) => set({ refused }),
    reset: () => set({ ...initial }),
  }
})

/** Forget the pins kept on this device, for one account or every account. */
export function clearPinnedLocalData(jid: string | null, allAccounts: boolean): void {
  const current = getStorageScopeJid()
  if (allAccounts || !jid || !current || getBareJid(jid) === getBareJid(current)) pinnedStore.getState().reset()
  try {
    if (allAccounts) {
      for (const key of Object.keys(localStorage)) if (key === STORAGE_KEY || key.startsWith(`${STORAGE_KEY}:`)) localStorage.removeItem(key)
    } else if (jid) {
      localStorage.removeItem(buildScopedStorageKey(STORAGE_KEY, jid))
    } else {
      localStorage.removeItem(buildScopedStorageKey(STORAGE_KEY))
      localStorage.removeItem(STORAGE_KEY)
    }
  } catch { /* storage unavailable */ }
}
