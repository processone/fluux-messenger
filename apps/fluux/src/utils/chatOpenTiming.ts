import { type DiagnosticEvent, chatStore, generateUUID, pinnedStore, subscribeDiagnostics } from '@fluux/sdk'

const OPEN_LIMIT_MS = 15_000

type Click = {
  id: string
  source: 'sidebar' | 'pin-bar'
  pinned: boolean
  at: number
  wallTime: number
}

type Detail = NonNullable<Extract<DiagnosticEvent, { kind: 'chat-open-stage' }>['detail']>
type Step = Detail & { ms: number | null }

type Open = {
  steps: Step[]
  stepStart: number | null
  marker?: Detail
  click: Click
  activation: number
  sequence: number
  chat: number
  cacheStart: number | null
  cacheMs: number | null
  contextStart: number | null
  contextMs: number | null
  archiveStart: number | null
  archiveMs: number | null
  archivePending: boolean
  released: number | null
  residentWindowUnchanged: boolean
  firstResident: number | null
  header: number | null
  content: number | null
}

type Outcome = 'shown' | 'superseded' | 'cancelled' | 'timeout'

function intersects(rect: DOMRect, clip: Pick<DOMRect, 'top' | 'left' | 'bottom' | 'right'>): boolean {
  return rect.width > 0 && rect.height > 0 && rect.top < clip.bottom && rect.bottom > clip.top &&
    rect.left < clip.right && rect.right > clip.left
}

const elapsed = (end: number | null, start: number | null) =>
  end === null || start === null ? null : Math.round(end - start)

/** Desktop Dev only. Keep the mapping in memory; the local log gets numbers and fixed labels. */
export function installChatOpenTiming(): void {
  const session = generateUUID()
  const chatLabels = new Map<string, number>()
  let click: Click | null = null
  let open: Open | null = null
  let sequence = 0
  let frame = 0
  let deadline = 0

  // The provider runs sequentially. Stop each step at the next transition,
  // including when the activation stops waiting for an outstanding IQ.
  function endStep(target: Open, at: number) {
    const step = target.steps.at(-1)
    if (step && target.stepStart !== null) step.ms = Math.round(at - target.stepStart)
    target.stepStart = null
  }

  function finish(outcome: Outcome) {
    if (!open) return
    const result = open
    endStep(result, performance.now())
    open = null
    cancelAnimationFrame(frame)
    clearTimeout(deadline)
    console.info('[ChatOpenTiming] ' + JSON.stringify({
      session,
      open: result.sequence,
      chat: result.chat,
      entry: result.click.source,
      pinned: result.click.pinned,
      clickTimeMs: result.click.wallTime,
      outcome,
      headerMs: elapsed(result.header, result.click.at),
      firstContentMs: elapsed(result.content, result.click.at),
      cacheMs: result.cacheMs === null ? null : Math.round(result.cacheMs),
      readContextMs: result.contextMs === null ? null : Math.round(result.contextMs),
      archiveProviderMs: result.archiveMs === null ? null : Math.round(result.archiveMs),
      archivePending: result.archivePending || result.archiveStart !== null,
      ...(result.steps.length > 0 && { archiveSteps: result.steps }),
      ...(result.marker && { marker: result.marker.result, markerLabel: result.marker.cursor, pointerLabel: result.marker.pointer }),
      activationMs: elapsed(result.released, result.click.at),
      firstResidentMs: elapsed(result.firstResident, result.click.at),
      // A new resident window can arrive from cache or archive after activation; that wait is not rendering.
      renderMs: result.residentWindowUnchanged ? elapsed(result.content, result.released) : null,
    }))
  }

  function observeFrame() {
    if (!open) return
    if (document.visibilityState !== 'visible') {
      frame = requestAnimationFrame(observeFrame)
      return
    }
    // Row wrappers can intersect the viewport when only a divider is visible.
    const thread = Array.from(document.querySelectorAll<HTMLElement>('main [data-conversation-thread], main [data-opening-chat]'))
      .find(node => (node.dataset.conversationThread ?? node.dataset.openingChat) === open?.click.id &&
        !node.closest('[inert], [aria-hidden="true"]'))
    const viewport = { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight }
    const header = thread?.querySelector('header h2')
    if (header && header.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false &&
      intersects(header.getBoundingClientRect(), viewport)) {
      open.header ??= performance.now()
      const list = thread?.querySelector('[data-message-list]')
      if (list) {
        const box = list.getBoundingClientRect()
        const clip = {
          top: Math.max(box.top, viewport.top), left: Math.max(box.left, viewport.left),
          bottom: Math.min(box.bottom, viewport.bottom), right: Math.min(box.right, viewport.right),
        }
        if (clip.top < clip.bottom && clip.left < clip.right && Array.from(list.querySelectorAll('.message-hover-surface'))
          .some(row => row.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false &&
            intersects(row.getBoundingClientRect(), clip))) {
          open.content = performance.now()
          finish('shown')
          return
        }
      }
    }
    frame = requestAnimationFrame(observeFrame)
  }

  document.addEventListener('click', event => {
    if (!event.isTrusted || event.button !== 0 || event.detail === 0 || !(event.target instanceof Element)) return
    const target = event.target.closest<HTMLElement>('[data-conv-id], [data-pin-jid]')
    const id = target?.dataset.convId ?? target?.dataset.pinJid
    if (!id) return
    const state = chatStore.getState()
    if (state.conversations.get(id)?.type !== 'chat' || state.activeConversationId === id) return
    const now = performance.now()
    const at = event.timeStamp > 0 && event.timeStamp <= now ? event.timeStamp : now
    const captured: Click = {
      id, source: target?.dataset.convId ? 'sidebar' : 'pin-bar', at, wallTime: Math.round(Date.now() - (now - at)),
      pinned: pinnedStore.getState().pins.some(pin => pin.kind === 'chat' && pin.jid === id),
    }
    click = captured
    // Native input can drain microtasks between capture and React's delegated listener.
    window.setTimeout(() => { if (click === captured) click = null }, 0)
  }, { capture: true })

  chatStore.subscribe((state, previous) => {
    if (!open || open.released === null) return
    const id = open.click.id
    const rows = state.messages.get(id)
    if (rows !== previous.messages.get(id)) open.residentWindowUnchanged = false
    if (open.firstResident === null && state.activeConversationId === id && rows?.length) open.firstResident = performance.now()
  })

  subscribeDiagnostics(event => {
    if (event.kind !== 'chat-open-stage') return
    const at = performance.now()
    if (event.stage === 'start') {
      const target = chatStore.getState().activationTarget
      finish(target ? 'superseded' : 'cancelled')
      if (!click || click.id !== target) return
      let chat = chatLabels.get(click.id)
      if (chat === undefined) {
        chat = chatLabels.size + 1
        chatLabels.set(click.id, chat)
      }
      open = {
        steps: [], stepStart: null,
        click, activation: event.activation, sequence: ++sequence, chat,
        cacheStart: null, cacheMs: null, contextStart: null, contextMs: null,
        archiveStart: null, archiveMs: null, archivePending: false,
        released: null, residentWindowUnchanged: false, firstResident: null, header: null, content: null,
      }
      click = null
      frame = requestAnimationFrame(observeFrame)
      deadline = window.setTimeout(() => finish('timeout'), OPEN_LIMIT_MS)
      return
    }
    if (!open || event.activation !== open.activation) return
    if (event.detail || event.stage === 'archive-end' || event.stage === 'context-end') endStep(open, at)
    if (event.detail?.phase === 'marker') {
      open.marker = event.detail
    } else if (event.detail) {
      open.steps.push({ ...event.detail, ms: null })
      open.stepStart = at
    }
    switch (event.stage) {
      case 'cache-start': open.cacheStart = at; break
      case 'cache-end':
        if (open.cacheStart !== null) open.cacheMs = (open.cacheMs ?? 0) + at - open.cacheStart
        open.cacheStart = null
        break
      case 'context-start': open.contextStart = at; break
      case 'context-end':
        if (open.contextStart !== null) open.contextMs = at - open.contextStart
        if (open.archiveStart !== null) {
          open.archivePending = true
          open.archiveMs = (open.archiveMs ?? 0) + at - open.archiveStart
          open.archiveStart = null
        }
        break
      case 'archive-start': open.archiveStart = at; break
      case 'archive-end':
        if (open.archiveStart !== null) open.archiveMs = (open.archiveMs ?? 0) + at - open.archiveStart
        open.archiveStart = null
        break
      case 'activate':
        open.released = at
        open.residentWindowUnchanged = !!chatStore.getState().messages.get(open.click.id)?.length
        if (open.residentWindowUnchanged) open.firstResident = at
        break
      case 'cancel': finish('cancelled'); break
    }
  }, { kinds: ['chat-open-stage'] })
}
