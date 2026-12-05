import type { Page } from '@playwright/test'
import { MODAL_EXIT_MS } from '../../apps/fluux/src/hooks/useModalTransition'

type Held = { __holdExit: boolean; __held: Array<() => void> }

/**
 * Lets a journey hold a modal's exit timer, so what happens during the fade is
 * checked against a still-mounted modal instead of a race. Install before boot;
 * call `hold()` before dismissing and `release()` to let the modal unmount.
 */
export async function installExitTimerHold(page: Page) {
  await page.addInitScript(exitMs => {
    const w = window as unknown as Held
    w.__holdExit = false
    w.__held = []
    const native = window.setTimeout.bind(window)
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay !== exitMs || !w.__holdExit || typeof handler !== 'function') return native(handler, delay, ...args)
      w.__held.push(() => handler(...args))
      return 0
    }) as typeof window.setTimeout
  }, MODAL_EXIT_MS)
  return {
    hold: () => page.evaluate(() => { (window as unknown as Held).__holdExit = true }),
    release: () => page.evaluate(() => {
      const w = window as unknown as Held
      w.__holdExit = false
      for (const run of w.__held.splice(0)) run()
    }),
  }
}
