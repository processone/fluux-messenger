import { parse } from 'ltx'

const mam = 'urn:xmpp:mam:2'
const rsm = 'http://jabber.org/protocol/rsm'

type Walk = 'interrupt' | 'continuous' | 'resume'

type Page = {
  before: string
  after?: string
  first: string | null
  last: string | null
  delivered: string[]
  finished: boolean
}

/** Intercept only the lab's selected queries. Keep ejabberd's IDs and fin intact. */
export class MamPageReplay {
  readonly pages: Page[] = []
  private readonly queries = new Map<string, {
    iq: string
    before: string
    after?: string
    results: { id: string; frame: string }[]
  }>()
  pageLimit: 1 | 2 = 2
  interruptNext = false

  private automatic: false | Walk = false
  private paused = false
  interruptedQuery?: string
  private continuation?: string

  startWalk(mode: Walk) {
    this.automatic = mode
    this.interruptedQuery = undefined
    this.continuation = undefined
  }

  resumeDelivery() {
    this.paused = false
  }

  request(frame: string): string {
    if (!frame.startsWith('<iq') || !frame.includes(mam)) return frame
    const iq = parse(frame)
    const query = iq.getChild('query', mam)
    const set = query?.getChild('set', rsm)
    if (!query || !set) return frame
    if (this.automatic) {
      // Model a server with a small page limit. Never choose the direction,
      // timestamp or cursor on the client's behalf.
      const fields = query.getChild('x', 'jabber:x:data')?.getChildren('field')
      const peer = fields?.find(field => field.attrs.var === 'with')?.getChildText('value')
      const max = set.getChild('max')
      if (peer !== 'legacy@localhost' || !max || Number(max.getText()) < 2) return frame
      max.children = [String(this.pageLimit)]
    } else if (set.getChildText('max') !== '2' || !set.getChild('before')) return frame
    this.queries.set(query.attrs.queryid, {
      iq: iq.attrs.id, before: set.getChildText('before') ?? '',
      after: set.getChildText('after') ?? undefined, results: [],
    })
    return this.automatic ? iq.toString() : frame
  }

  intercept(frame: string, send: (frame: string) => void): boolean {
    // XEP-0198 counts a contiguous prefix of all handled stanzas. Drop
    // everything after the cut and let the server replay the suffix.
    if (this.paused) return true
    if (!this.queries.size || !frame.includes(mam)) return false
    const stanza = parse(frame)
    const result = stanza.getChild('result', mam)
    if (result) {
      const query = this.queries.get(result.attrs.queryid)
      if (!query) return false
      const inner = result.getChild('forwarded')!.getChild('message')!
      query.results.push({ id: inner.attrs.id, frame })
      if (this.automatic === 'resume') {
        send(frame)
        if (!this.interruptedQuery && query.after && query.after === this.continuation) {
          this.interruptedQuery = result.attrs.queryid
          this.paused = true
        }
      }
      return true
    }
    const set = stanza.getChild('fin', mam)?.getChild('set', rsm)
    if (!set) return false
    for (const [id, query] of this.queries) {
      if (query.iq !== stanza.attrs.id) continue
      this.queries.delete(id)
      if (this.automatic === 'interrupt' && query.after && !this.interruptedQuery) {
        if (query.after === this.continuation) {
          this.interruptedQuery = id
          this.interruptNext = true
        } else this.continuation ??= set.getChildText('last') ?? undefined
      }
      const page: Page = {
        ...(query.after && { after: query.after }),
        before: query.before, first: set.getChildText('first'), last: set.getChildText('last'),
        delivered: [], finished: !this.interruptNext,
      }
      this.interruptNext = false
      if (this.automatic === 'resume') {
        if (query.after && page.last) this.continuation ??= page.last
        page.delivered = query.results.map(entry => entry.id)
      } else {
        for (const entry of query.results.reverse()) {
          send(entry.frame)
          page.delivered.push(entry.id)
          if (!page.finished) break
        }
      }
      if (page.finished) send(frame)
      this.pages.push(page)
      return true
    }
    return false
  }
}
