import type { GapInterval, Message, RoomMessage } from '../../core/types'
import { isNoLocalStore } from '../../core/types/message-internal'
import * as cache from '../../utils/messageCache'
import { indexMessages } from '../../utils/searchIndex'
import { captureStorageScope } from '../../utils/storageScope'
import { splitGapsAroundDatePage, type GapList } from './mamGap'
import { compareExact, exactPosition } from './readState'

/** Store a detached date page without attaching it to the currently open timeline. */
export async function saveDateLookupPage(
  kind: 'chat' | 'room',
  id: string,
  messages: (Message | RoomMessage)[],
  reachesLive: boolean,
  isCurrent: () => boolean,
  updateGaps: (transition: (held: GapList) => GapList) => void,
  writeRows: () => Promise<boolean>,
  admitChatRows?: (beforeCommit: (admitted: Message[]) => boolean) => Promise<Message[] | null>,
  verifiedAnchor?: Message,
  writesRetractionsBeforeAdmission = false,
): Promise<boolean> {
  const scope = captureStorageScope()
  const stillCurrent = () => scope.isCurrent() && isCurrent()
  const first = messages[0]
  const last = messages.at(-1)
  if (!first || !last) return true
  // A no-store row cannot be made a durable landing target.
  if (messages.some(isNoLocalStore) || !stillCurrent()) return false
  const [older, newer, identities] = await Promise.all([
    cache.readMessages(kind, id, { before: first.timestamp, limit: 1 }),
    cache.readMessages(kind, id, { after: last.timestamp, limit: 1 }),
    // Match the same identity tiers as a cache upsert, including a sender's
    // optimistic copy that has not received its archive ID yet.
    cache.resolveMessagesForIndex(first === last ? [first] : [first, last], scope.jid).catch(() => null),
  ])
  if (older.status !== 'ok' || newer.status !== 'ok' || !identities || !stillCurrent()) return false
  const heldFirst = identities[0]?.cached
  const heldLast = identities.at(-1)?.cached
  const lower = older.value.at(-1)
  const upper = newer.value[0]
  const positionOnlyStart = (admitted: (Message | RoomMessage)[]) => verifiedAnchor && !admitted.some(row =>
    row.type === 'chat' && row.ownArchiveId === verifiedAnchor.ownArchiveId && row.ownArchiveBy === verifiedAnchor.ownArchiveBy)
    ? verifiedAnchor.timestamp : undefined
  const recordSeams = (admitted: (Message | RoomMessage)[]) => {
    if (!stillCurrent()) return false
    const bottom = admitted[0]
    const top = admitted.at(-1)
    if (!bottom || !top) return true
    const verifiedStart = positionOnlyStart(admitted)
    const lowerBoundary = verifiedStart ?? bottom.timestamp
    const gaps: GapInterval[] = []
    if (lower && (bottom !== first || !heldFirst) && (!verifiedStart || +lower.timestamp < +lowerBoundary)) {
      gaps.push({ start: +lower.timestamp, end: +lowerBoundary, startId: lower.stanzaId, endId: verifiedStart ? undefined : bottom.stanzaId })
    }
    if ((top !== last || !heldLast) && !reachesLive) gaps.push({ start: +top.timestamp, end: upper && +upper.timestamp, startId: top.stanzaId, endId: upper?.stanzaId })
    // Record seams before exposing the admitted rows. An aborted write can leave a conservative gap.
    if (gaps.length > 0) updateGaps(held => [...held, ...gaps])
    return true
  }
  if (admitChatRows && writesRetractionsBeforeAdmission) {
    // The retraction ledger can materialize a tombstone before the page commits.
    // Keep this seam conservative until admission exposes the actual page edges.
    updateGaps(held => [...held, { start: +(lower?.timestamp ?? verifiedAnchor?.timestamp ?? first.timestamp),
      end: upper && +upper.timestamp, startId: lower?.stanzaId, endId: upper?.stanzaId }])
  }
  const admitted = admitChatRows
    ? await admitChatRows(recordSeams)
    : recordSeams(messages) && await writeRows() ? messages : null
  if (!admitted || !stillCurrent()) return false
  const bottom = admitted[0]
  const top = admitted.at(-1)
  if (bottom && top) {
    const verifiedStart = positionOnlyStart(admitted)
    const marker = verifiedAnchor?.ownArchiveId
    let edge: Message | undefined
    if (verifiedStart && +verifiedStart === +top.timestamp && marker && scope.jid) {
      // Identity reconciliation can keep an earlier timestamp than the archive input.
      const candidates = await Promise.all(admitted.map(async row => {
        if (row.type !== 'chat' || !row.ownArchiveId || row.ownArchiveBy !== scope.jid) return
        const saved = await cache.readChatMessageByArchiveId(id, row.ownArchiveId)
        if (saved?.ownArchiveId === row.ownArchiveId && saved.ownArchiveBy === scope.jid &&
          +saved.timestamp === +verifiedStart) return saved
      }))
      if (!stillCurrent()) return false
      for (const saved of candidates) {
        if (saved && (!edge || compareExact(exactPosition(edge, 'chat'), exactPosition(saved, 'chat')) < 0)) edge = saved
      }
    }
    const bound = edge?.ownArchiveId
    updateGaps(held => splitGapsAroundDatePage(held, verifiedStart ? { timestamp: verifiedStart } : bottom, top)
      .map(gap => marker && bound && gap.start === +top.timestamp ? { ...gap, landingEdge: { marker, through: bound } } : gap))
    void indexMessages(admitted, {}, scope.jid).catch(error => console.warn('[searchIndex] Date lookup indexing failed:', error))
  }
  if (admitted !== messages) messages.splice(0, messages.length, ...admitted)
  return true
}
