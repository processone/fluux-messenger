/**
 * buildCopyText — formats a multi-message clipboard selection as date-grouped text.
 *
 * Pure (no DOM) so it can serve BOTH copy paths identically:
 *  - the mounted-DOM path (`useMessageCopyFormatter`), which reads metadata from
 *    `data-message-*` attributes, and
 *  - the store-backed path, which reconstructs the metadata from the in-memory
 *    message array for the virtualized list (whose windowed DOM lacks the date
 *    separators the DOM path reads).
 *
 * Each group starts with a full date in the reader's locale (rather than a
 * relative label like Today, which would lose meaning after pasting). Each
 * message is written as "From HH:MM\nbody". Returns null when fewer than two
 * messages carry text — single-message selections fall back to the browser's
 * native copy.
 *
 * `body` is the caller-derived clipboard text. `deriveCopyBody` in
 * `copyMessageBody.ts` owns that derivation contract; this formatter only decides
 * what is empty and how lines are laid out.
 */
import { format, parseISO } from 'date-fns'

export interface CopyMessageMeta {
  id: string
  from: string
  time: string
  body: string
  /** Date-separator key ('yyyy-MM-dd'), or '' when unknown (uses the fallback). */
  date: string
}

export function buildCopyText(
  messages: CopyMessageMeta[],
  opts: { fallbackDate?: string; locale?: string } = {},
): string | null {
  // Only messages that carry text participate; a single message is left to the
  // native browser copy. Whitespace-only counts as absent — a message that would
  // contribute nothing but a blank line must not appear in the transcript at all.
  // Callers derive `body` through `deriveCopyBody`; this function deliberately
  // remains unaware of the source message kind.
  const withBody = messages.filter((m) => m.body.trim().length > 0)
  if (withBody.length <= 1) return null

  // Fallback date for messages that carry none: caller-provided, else the earliest
  // dated message, else today. The `new Date()` branch is only reached when NOTHING
  // is dated and no fallback was given (kept deterministic in tests by those inputs).
  const dated = withBody.map((m) => m.date).filter((d) => d.length > 0)
  const earliestDate = dated.length ? dated.reduce((a, b) => (b < a ? b : a)) : undefined
  const fallbackDate = opts.fallbackDate ?? earliestDate ?? format(new Date(), 'yyyy-MM-dd')

  const byDate = new Map<string, CopyMessageMeta[]>()
  for (const msg of withBody) {
    const key = msg.date || fallbackDate
    const bucket = byDate.get(key)
    if (bucket) bucket.push(msg)
    else byDate.set(key, [msg])
  }

  const headingFormat = new Intl.DateTimeFormat(opts.locale ? [opts.locale, 'en-US'] : 'en-US', { dateStyle: 'full' })
  const lines: string[] = []
  const sortedDates = [...byDate.keys()].sort()
  sortedDates.forEach((dateStr, dateIndex) => {
    if (dateIndex > 0) lines.push('')
    let header: string
    try {
      header = headingFormat.format(parseISO(dateStr))
    } catch {
      header = dateStr
    }
    lines.push(`— ${header} —`)
    for (const msg of byDate.get(dateStr)!) {
      if (msg.from && msg.time) lines.push(`${msg.from} ${msg.time}`)
      lines.push(msg.body)
    }
  })
  return lines.join('\n')
}
