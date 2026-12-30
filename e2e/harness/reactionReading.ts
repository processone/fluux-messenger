import { expect, type Page } from '@playwright/test'
import { settle, wheelAwayFromBottom } from './scrollHarness'

/** Start on a stationary reading row. Another wheel gesture legitimately ends a hold. */
export async function holdReadingRow(page: Page): Promise<string> {
  const list = page.locator('[data-message-list]')
  const probe = await list.evaluateHandle(el => {
    const controller = new AbortController()
    const history: object[] = []
    let x = 0, y = 0
    let pressed: string | undefined
    let previousGeometry: string | undefined
    const rowOf = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>('.message-row[data-message-id]') : null
    const underPointer = () => rowOf(document.elementFromPoint(x, y))
    function record(type: string) {
      history.push({
        ms: Math.round(performance.now()), type, x, y, top: el.scrollTop,
        row: underPointer()?.dataset.messageId, held: el.getAttribute('data-message-interaction'),
      })
      if (history.length > 32) history.shift()
    }
    for (const type of ['wheel', 'scroll', 'scrollend', 'pointermove', 'mousedown', 'mouseup', 'pointercancel']) {
      document.addEventListener(type, event => {
        if (event instanceof MouseEvent) {
          x = event.clientX
          y = event.clientY
        }
        if (type === 'mousedown') pressed = rowOf(event.target)?.dataset.messageId
        record(type)
      }, { capture: true, passive: true, signal: controller.signal })
    }
    const observer = new MutationObserver(() => record('interaction'))
    observer.observe(el, { attributes: true, attributeFilter: ['data-message-interaction'] })
    return {
      history,
      // WebKit can deliver a final scroll after scrollend at the same offset.
      // Compare settled geometry across polls and once more after hover.
      ready() {
        const geometry = [el.scrollTop, el.scrollHeight, el.clientHeight].join(':')
        const stable = geometry === previousGeometry
        previousGeometry = geometry
        return stable && el.scrollHeight - el.scrollTop - el.clientHeight > 150
      },
      hovered: () => underPointer()?.dataset.messageId,
      pressed: () => pressed,
      stop() { controller.abort(); observer.disconnect() },
    }
  })
  try {
    await wheelAwayFromBottom(page, 150, -400)
    await settle(page)
    await expect.poll(() => probe.evaluate(p => p.ready()), { message: 'Reading scroll must finish before aiming' }).toBe(true)
    const { id, key } = await list.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const rows = [...el.querySelectorAll<HTMLElement>('.message-row[data-message-id]')]
      const target = rows.find(row => {
        const rect = row.getBoundingClientRect()
        return rect.top > bounds.top + 50 && rect.bottom < bounds.bottom - 80 && !row.querySelector('[data-reaction-emoji]')
      })
      if (!target) throw new Error('No fully visible unreacted reading row')
      const { messageId: id, messageRowId: key } = target.dataset
      if (!id || !key) throw new Error('Reading row has no identity')
      return { id, key }
    })
    await page.locator(`.message-row[data-message-id="${id}"] [data-message-body]`).first().hover()
    expect(await probe.evaluate(p => p.ready() && p.hovered()), 'Pointer must be over the settled reading row').toBe(id)
    await page.mouse.down()
    expect(await probe.evaluate(p => p.pressed()), 'Mouse press must reach the intended row').toBe(id)
    await expect(list).toHaveAttribute('data-message-interaction', key)
    return id
  } catch (error) {
    const events = await probe.evaluate(p => p.history).catch(() => [])
    console.error('Reading interaction events', JSON.stringify(events))
    throw error
  } finally {
    await probe.evaluate(p => p.stop()).catch(() => {})
    await probe.dispose()
  }
}
