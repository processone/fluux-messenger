import { afterEach, describe, it, expect, vi } from 'vitest'
import { fireEvent, render, renderHook } from '@testing-library/react'
import { useExpandedMessagesStore } from '@/stores/expandedMessagesStore'
import { CAPPED_PREDICTION_PREFIX_CHARS } from '@/utils/messageHeight/predictMessageTextHeight'
import { CollapsibleContent } from './CollapsibleContent'
import { useRowMetrics, pickWidthSampleEl, pickChromeSampleEl, ROW_METRICS_FALLBACK, MAX_CALIBRATIONS_PER_GEOMETRY } from './useRowMetrics'

afterEach(() => {
  vi.restoreAllMocks()
  useExpandedMessagesStore.getState().clear()
  document.body.replaceChildren()
})

/** A plain-text header row shaped like MessageBubble's: sender header, body wrapper, text. */
function appendHeaderRow(
  root: HTMLElement,
  { width, height, quote = false }: { width: () => number; height: () => number; quote?: boolean },
): { row: HTMLElement; text: HTMLElement } {
  const row = root.appendChild(document.createElement('div'))
  row.dataset.msgChrome = 'header'
  row.appendChild(document.createElement('div')).dataset.msgSender = ''
  if (quote) row.appendChild(document.createElement('button')).className = 'reply-quote-card'
  const text = row.appendChild(document.createElement('div')).appendChild(document.createElement('div'))
  text.dataset.msgText = ''
  text.style.fontSize = '18px'
  text.style.lineHeight = '24px'
  text.textContent = 'Hello'
  Object.defineProperty(text, 'clientWidth', { get: width })
  row.getBoundingClientRect = () => new DOMRect(0, 0, width(), height())
  return { row, text }
}

describe('useRowMetrics', () => {
  it('skips a saved first row for conversation-wide width and chrome sampling', () => {
    const view = render(<div>
      <div data-msg-saved-slot="" data-testid="saved-row">
        <div data-msg-column="">
          <div data-msg-chrome="header" data-testid="saved-chrome">
            <div data-msg-sender="">Emma</div>
            <div><div data-msg-text="" data-testid="saved-text">The checklist is ready.</div></div>
          </div>
        </div>
        <button type="button" aria-label="Remove from saved">Bookmark</button>
      </div>
      <div data-msg-column="" data-testid="ordinary-row">
        <div data-msg-chrome="header" data-testid="ordinary-chrome">
          <div data-msg-sender="">Emma</div>
          <div><div data-msg-text="" data-testid="ordinary-text">Keep this saved too.</div></div>
        </div>
      </div>
    </div>)
    expect(pickWidthSampleEl(view.container)).toBe(view.getByTestId('ordinary-text'))
    expect(pickChromeSampleEl(view.container, 'header')).toBe(view.getByTestId('ordinary-chrome'))
    view.getByTestId('ordinary-row').remove()
    expect(pickWidthSampleEl(view.container)).toBeNull()
    expect(pickChromeSampleEl(view.container, 'header')).toBeNull()
    view.getByTestId('saved-row').removeAttribute('data-msg-saved-slot')
    expect(pickWidthSampleEl(view.container)).toBe(view.getByTestId('saved-text'))
    expect(pickChromeSampleEl(view.container, 'header')).toBe(view.getByTestId('saved-chrome'))
  })

  it.each((['header', 'cont'] as const).flatMap(shape => [
    { shape, kind: 'many-line', longBody: Array.from({ length: 100 }, () => 'log line').join('\n'), fullHeight: 2200 },
    { shape, kind: 'uneven-prefix', longBody: ('x'.repeat(149) + '\n').repeat(19) + 'x'.repeat(150) + '\nx'.repeat(100), fullHeight: 2640 },
  ]))('skips $kind $shape text through collapse and expansion but samples short text', ({ shape, longBody, fullHeight }) => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    let contentHeight = 0
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => contentHeight)
    const root = document.createElement('div')
    document.body.append(root)
    const chromeKey = shape === 'header' ? 'header' : 'continuation'
    const chrome = ROW_METRICS_FALLBACK.chrome[chromeKey] + 4
    let body = longBody
    let textHeight = fullHeight
    let rowHeight = fullHeight + chrome
    const content = () => (
      <div data-msg-chrome={shape} ref={node => {
        if (node) node.getBoundingClientRect = () => new DOMRect(0, 0, 560, rowHeight)
      }}>
        {shape === 'header' && <div data-msg-sender="" />}
        <CollapsibleContent messageId={`long-${shape}`}>
          <div data-msg-text style={{ fontSize: 16, lineHeight: '22px' }} ref={node => {
            if (node) {
              Object.defineProperty(node, 'clientWidth', { value: 560, configurable: true })
              node.getBoundingClientRect = () => new DOMRect(0, 0, 560, textHeight)
            }
          }}>
            {body}
          </div>
        </CollapsibleContent>
      </div>
    )
    const view = render(content(), { container: root })
    const { result, unmount } = renderHook(() => useRowMetrics({ current: root }))
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(ROW_METRICS_FALLBACK.chrome[chromeKey])

    contentHeight = fullHeight
    rowHeight = 500 + 22 + chrome
    view.rerender(content())
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(ROW_METRICS_FALLBACK.chrome[chromeKey])

    fireEvent.click(view.getByRole('button'))
    expect(useExpandedMessagesStore.getState().isExpanded(`long-${shape}`)).toBe(true)
    rowHeight = fullHeight + 22 + chrome
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(ROW_METRICS_FALLBACK.chrome[chromeKey])

    fireEvent.click(view.getByRole('button'))
    expect(useExpandedMessagesStore.getState().isExpanded(`long-${shape}`)).toBe(false)
    rowHeight = 500 + 22 + chrome + 2
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(ROW_METRICS_FALLBACK.chrome[chromeKey])

    body = 'Short text'
    contentHeight = textHeight = 22
    rowHeight = 22 + chrome
    view.rerender(content())
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(chrome)

    body = longBody
    contentHeight = textHeight = fullHeight
    rowHeight = 500 + 22 + chrome + 2
    view.rerender(content())
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(chrome)
    unmount()
    view.unmount()
  })

  it.each(['header', 'cont'] as const)('skips %s text beyond the prediction prefix even below the height limit', shape => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.createElement('div')
    const row = root.appendChild(document.createElement('div'))
    row.dataset.msgChrome = shape
    if (shape === 'header') row.appendChild(document.createElement('div')).dataset.msgSender = ''
    const text = row.appendChild(document.createElement('div')).appendChild(document.createElement('div'))
    text.dataset.msgText = ''
    text.style.fontSize = '16px'
    text.style.lineHeight = '22px'
    text.textContent = 'x'.repeat(CAPPED_PREDICTION_PREFIX_CHARS + 1)
    Object.defineProperty(text, 'clientWidth', { value: 50_000 })
    text.getBoundingClientRect = () => new DOMRect(0, 0, 50_000, 22)
    row.getBoundingClientRect = () => new DOMRect(0, 0, 50_000, 80)
    document.body.append(root)
    const { result, unmount } = renderHook(() => useRowMetrics({ current: root }))
    result.current.sample()
    const chromeKey = shape === 'header' ? 'header' : 'continuation'
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(ROW_METRICS_FALLBACK.chrome[chromeKey])

    text.textContent = 'x'.repeat(CAPPED_PREDICTION_PREFIX_CHARS)
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(58)
    unmount()
  })

  it.each(['empty', 'attachment', 'retracted', 'encryption', 'system-notice'])(
    'keeps metrics uncalibrated for %s content until a real text row measures', kind => {
      const root = document.createElement('div')
      document.body.append(root)
      if (kind !== 'empty') {
        const row = root.appendChild(document.createElement('div'))
        row.textContent = kind
        if (kind !== 'system-notice') row.dataset.msgChrome = 'header'
      }
      const onCalibrated = vi.fn()
      const { result, unmount } = renderHook(() => useRowMetrics({ current: root }, onCalibrated))
      result.current.sample()
      expect(result.current.metricsRef.current).toBe(ROW_METRICS_FALLBACK)
      expect(onCalibrated).not.toHaveBeenCalled()

      const text = root.appendChild(document.createElement('div'))
      text.dataset.msgText = ''
      text.style.fontSize = '18px'
      text.style.lineHeight = '24px'
      result.current.sample()
      expect(onCalibrated).not.toHaveBeenCalled()
      Object.defineProperty(text, 'clientWidth', { value: 280 })
      result.current.sample()
      expect(result.current.metricsRef.current).toMatchObject({
        contentWidthPx: 280, lineBoxPx: 24,
        fontSpec: { fontSizePx: 18, lineHeightPx: 24 },
      })
      expect(onCalibrated).toHaveBeenCalledOnce()
      result.current.sample()
      expect(onCalibrated).toHaveBeenCalledOnce()
      unmount()
    },
  )

  it('notifies again when width, font or row chrome changes', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.createElement('div')
    let width = 280
    let height = 60
    const { text } = appendHeaderRow(root, { width: () => width, height: () => height })
    document.body.append(root)
    const onCalibrated = vi.fn()
    const { result, unmount } = renderHook(() => useRowMetrics({ current: root }, onCalibrated))
    result.current.sample()
    width = 200
    result.current.sample()
    expect(result.current.metricsRef.current.contentWidthPx).toBe(200)
    text.style.fontSize = '20px'
    text.style.lineHeight = '28px'
    result.current.sample()
    expect(result.current.metricsRef.current.fontSpec.fontSizePx).toBe(20)
    const chrome = result.current.metricsRef.current.chrome.header
    height += 10
    result.current.sample()
    expect(result.current.metricsRef.current.chrome.header).toBe(chrome + 10)
    expect(onCalibrated).toHaveBeenCalledTimes(4)
    unmount()
  })

  it('keeps header chrome stable when the first mounted header row alternates with a reply row', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.createElement('div')
    document.body.append(root)
    // One predicted line is 24px: a plain header row has 28px of chrome, the reply quote card
    // adds 54px more. Re-windowing decides which of the two rows is mounted first.
    const mount = (quoteFirst: boolean) => {
      root.replaceChildren()
      const quote = () => appendHeaderRow(root, { width: () => 280, height: () => 106, quote: true })
      const plain = () => appendHeaderRow(root, { width: () => 280, height: () => 52 })
      if (quoteFirst) { quote(); plain() } else { plain(); quote() }
    }
    const onCalibrated = vi.fn()
    const { result, unmount } = renderHook(() => useRowMetrics({ current: root }, onCalibrated))
    for (let i = 0; i < 8; i += 1) {
      mount(i % 2 === 0)
      result.current.sample()
      expect(result.current.metricsRef.current.chrome.header).toBe(28)
    }
    expect(onCalibrated).toHaveBeenCalledOnce()
    unmount()
  })

  it.each(['header', 'cont'] as const)('keeps %s chrome independent of rendered line breaks', shape => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.body.appendChild(document.createElement('div'))
    const append = (multiline: boolean) => {
      const row = root.appendChild(document.createElement('div'))
      row.dataset.msgChrome = shape
      if (shape === 'header') row.appendChild(document.createElement('div')).dataset.msgSender = ''
      const text = row.appendChild(document.createElement('div')).appendChild(document.createElement('div'))
      text.dataset.msgText = ''
      text.style.fontSize = '18px'
      text.style.lineHeight = '24px'
      Object.defineProperty(text, 'clientWidth', { value: 880 })
      text.innerHTML = multiline ? 'one<br>two<br>three<br>four<br>five' : 'Short text'
      const bodyHeight = multiline ? 120 : 24
      text.getBoundingClientRect = () => new DOMRect(0, 0, 880, bodyHeight)
      row.getBoundingClientRect = () => new DOMRect(0, 0, 880, bodyHeight + 30)
      return row
    }
    const multiline = append(true)
    const plain = append(false)
    const { result, unmount } = renderHook(() => useRowMetrics({ current: root }))
    const chromeKey = shape === 'header' ? 'header' : 'continuation'
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(30)

    plain.remove()
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(30)

    multiline.querySelector('[data-msg-text]')!.textContent = 'one\ntwo\nthree\nfour\nfive'
    result.current.sample()
    expect(result.current.metricsRef.current.chrome[chromeKey]).toBe(30)
    unmount()
  })

  it('stops notifying chrome-only changes after a bounded number of calibrations per geometry', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.createElement('div')
    document.body.append(root)
    let width = 280
    let height = 52
    appendHeaderRow(root, { width: () => width, height: () => height })
    const onCalibrated = vi.fn()
    const { result, unmount } = renderHook(() => useRowMetrics({ current: root }, onCalibrated))
    for (let i = 0; i < 10; i += 1) {
      height = 52 + (i % 2) * 54
      result.current.sample()
    }
    expect(onCalibrated).toHaveBeenCalledTimes(MAX_CALIBRATIONS_PER_GEOMETRY)
    // The latest sample still reaches the estimator without a notification.
    expect(result.current.metricsRef.current.chrome.header).toBe(height - 24)

    width = 200
    result.current.sample()
    expect(onCalibrated).toHaveBeenCalledTimes(MAX_CALIBRATIONS_PER_GEOMETRY + 1)
    unmount()
  })

  it('tells the listener which notification is the first calibration of the mount', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.createElement('div')
    document.body.append(root)
    let width = 280
    appendHeaderRow(root, { width: () => width, height: () => 52 })
    const onCalibrated = vi.fn()
    const { result, unmount } = renderHook(() => useRowMetrics({ current: root }, onCalibrated))
    result.current.sample()
    width = 200
    result.current.sample()
    expect(onCalibrated.mock.calls).toEqual([[true], [false]])
    unmount()
  })
})

describe('warm room calibration', () => {
  function fixture() {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.body.appendChild(document.createElement('div'))
    let width = 487
    Object.defineProperty(root, 'clientWidth', { get: () => width + 60 })
    const { text } = appendHeaderRow(root, { width: () => width, height: () => 76 })
    const mount = (key?: string, layout = 'normal') => {
      const notify = vi.fn()
      const measured = vi.fn()
      const hook = renderHook(() => useRowMetrics({ current: root }, notify, measured,
        key ? { key, layout } : undefined))
      return { ...hook, notify, measured, metrics: hook.result.current.metricsRef }
    }
    return { mount, text, resize: () => { width -= 10 } }
  }

  it('uses the last calibration but still reports the first live sample for unread positioning', () => {
    const { mount } = fixture()
    const first = mount('warm')
    first.result.current.sample()
    first.unmount()
    const next = mount('warm')
    expect(next.metrics.current).toEqual(first.metrics.current)
    next.result.current.sample()
    next.result.current.sample()
    expect(next.notify.mock.calls).toEqual([[true, true]])
    expect(next.measured).toHaveBeenCalledWith(487)
    expect(next.result.current.sampledScrollerWidthRef.current).toBe(547)
    expect(mount().metrics.current).toBe(ROW_METRICS_FALLBACK)
    expect(mount('warm', 'compact').metrics.current).toBe(ROW_METRICS_FALLBACK)
    expect(mount('other-account').metrics.current).toBe(ROW_METRICS_FALLBACK)
  })

  it.each(['width', 'font'])('recalibrates on a live %s mismatch', change => {
    const { mount, resize, text } = fixture()
    const first = mount(change)
    first.result.current.sample()
    first.unmount()
    const next = mount(change)
    expect(next.metrics.current).toEqual(first.metrics.current)
    if (change === 'width') resize()
    else text.style.fontSize = '20px'
    next.result.current.sample()
    expect(next.notify.mock.calls).toEqual([[true]])
    expect(next.metrics.current).not.toEqual(first.metrics.current)
    expect(mount(change).metrics.current).toEqual(next.metrics.current)
  })

  it('rejects a stale viewport and never seeds from an unmeasurable row', () => {
    const { mount, text } = fixture()
    const first = mount('viewport')
    text.dataset.msgWhisper = ''
    first.result.current.sample()
    expect(mount('viewport').metrics.current).toBe(ROW_METRICS_FALLBACK)
    delete text.dataset.msgWhisper
    first.result.current.sample()
    expect(mount('viewport').metrics.current.contentWidthPx).toBe(487)
    vi.stubGlobal('innerWidth', window.innerWidth - 80)
    try {
      expect(mount('viewport').metrics.current).toBe(ROW_METRICS_FALLBACK)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('evicts the least recently sampled room beyond eight entries', () => {
    const { mount } = fixture()
    for (const id of [0, 1, 2, 3, 4, 5, 6, 7, 0, 8]) {
      const hook = mount('bounded-' + id)
      hook.result.current.sample()
      hook.unmount()
    }
    expect(mount('bounded-0').metrics.current.contentWidthPx).toBe(487)
    expect(mount('bounded-1').metrics.current).toBe(ROW_METRICS_FALLBACK)
  })
})
