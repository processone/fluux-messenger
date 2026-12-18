import type { Page } from '@playwright/test'
import { MODAL_EXIT_MS } from '../../apps/fluux/src/hooks/useModalTransition'

type HeldExit = Window & { __releaseModalExit?: () => void }

/**
 * Install the hold on the live page, after any Playwright clock hooks have
 * replaced its timers. Restore the active timer implementation on release.
 */
export async function holdExitTimer(page: Page) {
  await page.evaluate(exitMs => {
    const scope = window as HeldExit
    const original = window.setTimeout
    const held: Array<() => void> = []
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay !== exitMs || typeof handler !== 'function') return original(handler, delay, ...args)
      held.push(() => handler(...args))
      return 0
    }) as typeof window.setTimeout
    scope.__releaseModalExit = () => {
      window.setTimeout = original
      delete scope.__releaseModalExit
      for (const run of held) run()
    }
  }, MODAL_EXIT_MS)

  return () => page.evaluate(() => {
    const release = (window as HeldExit).__releaseModalExit
    if (!release) throw new Error('No modal exit timer hold to release')
    release()
  })
}
