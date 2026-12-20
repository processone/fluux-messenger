import { expect, test, type Locator, type Page } from '@playwright/test'
import { ROOM_JID } from '../apps/fluux/src/demo/constants'
import { bootDemo } from './harness/demoBoot'
import { navigateToStressRoom } from './harness/scrollHarness'

test.use({ viewport: { width: 1024, height: 812 }, locale: 'en-US', reducedMotion: 'reduce' })

async function openRoom(page: Page) {
  await bootDemo(page, '/demo.html?tutorial=false')
  await navigateToStressRoom(page, false, ROOM_JID)
  const thread = page.locator('[data-conversation-thread]')
  return {
    actions: thread.getByRole('button', { name: 'Room actions', exact: true }),
    timeline: thread.locator('.focus-zone'),
    show: thread.getByRole('button', { name: 'Show members', exact: true }),
    hide: thread.getByRole('button', { name: 'Hide members', exact: true }),
    heading: thread.getByRole('heading', { name: 'Members', exact: true }),
    close: thread.getByRole('button', { name: 'Close panel', exact: true }),
  }
}

async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press('Tab')
    if (await target.evaluate(el => document.activeElement === el)) return
  }
  await expect(target).toBeFocused()
}

// The docked Members accessibility fix requires Tab reachability, not just activation of an already focused button.
test('keyboard users can open and close docked Members from the room header', async ({ page }) => {
  const { actions, show, hide, heading, timeline } = await openRoom(page)
  await tabTo(page, actions)
  await test.step('Tab from Room actions reaches Show members', async () => {
    await page.keyboard.press('Tab')
    await expect(show).toBeFocused()
  })
  await test.step('Enter opens Members and Space closes it without leaving the toggle', async () => {
    await page.keyboard.press('Enter')
    await expect(heading).toBeVisible()
    await expect(hide).toBeFocused()
    await page.keyboard.press('Space')
    await expect(heading).toHaveCount(0)
    await expect(show).toBeFocused()
  })
  await test.step('The closed dock has no tab stop and reverse traversal reaches Room actions', async () => {
    await page.keyboard.press('Tab')
    await expect(timeline).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(show).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(actions).toBeFocused()
  })
})

// Set up an open dock independently so the close test can fail even if the header toggle is unreachable.
test('docked Close panel is reachable both ways and restores focus after closing', async ({ page }) => {
  const { show, hide, close, timeline, heading } = await openRoom(page)
  await show.click()
  await expect(heading).toBeVisible()
  await tabTo(page, timeline)
  await test.step('Shift+Tab from the timeline reaches Close panel', async () => {
    await page.keyboard.press('Shift+Tab')
    await expect(close).toBeFocused()
  })
  await test.step('Tab from Hide members reaches Close panel and continues to the timeline', async () => {
    await page.keyboard.press('Shift+Tab')
    await expect(hide).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(close).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(timeline).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(close).toBeFocused()
  })
  await test.step('Enter closes the dock and focus returns to Show members', async () => {
    await page.keyboard.press('Enter')
    await expect(heading).toHaveCount(0)
    await expect(show).toBeFocused()
  })
})

// A wide touch window can still use the full-screen Members pane when large text triggers compact landscape.
test.describe('wide compact landscape', () => {
  test.use({ viewport: { width: 1024, height: 480 }, hasTouch: true, isMobile: true })

  test('Tab keeps the original room route when Members would cover the room', async ({ page }) => {
    const { actions, timeline } = await openRoom(page)
    // Supply the rendered size a system text setting can produce without requiring a signed device build.
    await page.evaluate(() => { document.documentElement.style.fontSize = '27px' })
    await expect(page.locator('html')).toHaveAttribute('data-panes', 'slide')
    await tabTo(page, actions)
    await page.keyboard.press('Tab')
    await expect(timeline, 'Tab from Room actions still goes directly to the timeline').toBeFocused()
  })
})
