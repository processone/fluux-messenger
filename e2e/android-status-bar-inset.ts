/**
 * Regression intent: in the Android app held in landscape, the status bar covered the Messages
 * header and the conversation's More actions, the image and avatar viewers' Close and Save
 * buttons, and the top of the account menu and the room actions menu; moving the image viewer's
 * picture down must not push its filename under the gesture handle. Android System WebView 133 fills
 * env(safe-area-inset-top) from the display cutout alone, and in landscape the cutout is on a side.
 * KeyboardInsetsPlugin.kt publishes the system bars' top inset as --android-system-bars-inset-top.
 * This owns the page's use of that value; its native delivery needs an Android device or emulator.
 *
 * The Android 16 emulator measured a 48 px status bar at density 2 in landscape: 24 CSS px. Its
 * 720 x 1600 px screen gives an 800 x 360 CSS px window with two panes; a 720 x 1280 px screen gives
 * 640 x 360, where the list slides over the conversation.
 *
 * Run:
 *   npx playwright test --config e2e/playwright.e2e.config.ts --project=android-status-bar-chromium --project=android-status-bar-webkit
 */
import { test, expect, devices, type Locator, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

const STATUS_BAR = 24
/** The gesture navigation bar a Pixel 7-profile Android 16 emulator publishes as --android-navigation-inset-bottom, in either orientation. */
const NAVIGATION_BAR = 24

/**
 * The header controls the report named, each measured by the top edge of what is drawn. Icon
 * buttons are measured by their icon: a header button's touch box overhangs its bar by half a pixel.
 */
const CONTROLS = {
  'Messages rail button': (page: Page) => page.locator('[data-nav="messages"]'),
  'Messages title': (page: Page) => page.getByTestId('sidebar-header').locator('h1'),
  'Show archived': (page: Page) =>
    page.getByTestId('sidebar-header').getByRole('button', { name: 'Show archived' }).locator('svg'),
  'New message': (page: Page) =>
    page.getByTestId('sidebar-header').getByRole('button', { name: 'New message' }).locator('svg'),
  'More actions': (page: Page) => page.locator('[data-conversation-column] header [data-header-overflow-trigger] svg'),
} as const
type Control = keyof typeof CONTROLS
const ALL_CONTROLS = Object.keys(CONTROLS) as Control[]

/** The top edge of each control, in CSS px, after requiring that each is drawn once and whole on screen. */
async function controlTops(page: Page, names: Control[]): Promise<Record<string, number>> {
  const tops: Record<string, number> = {}
  for (const name of names) {
    const control = CONTROLS[name](page)
    await expect(control, name).toBeVisible()
    await expect(control, name).toBeInViewport({ ratio: 1 })
    tops[name] = (await control.boundingBox())!.y
  }
  return tops
}

async function expectBelow(page: Page, names: Control[], inset: number) {
  for (const [name, top] of Object.entries(await controlTops(page, names))) {
    expect.soft(top, name).toBeGreaterThanOrEqual(inset)
  }
}

const rootPaddingTop = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.getElementById('root')!).paddingTop)

const publishNativeInset = (page: Page, inset: number | null) => page.evaluate(value => {
  const style = document.documentElement.style
  if (value === null) style.removeProperty('--android-system-bars-inset-top')
  else style.setProperty('--android-system-bars-inset-top', `${value}px`)
}, inset)

const androidLandscape = (width: number) => ({
  viewport: { width, height: 360 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
  userAgent: devices['Pixel 7'].userAgent,
})

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await bootDemo(page, '/demo.html?tutorial=false')
  await activateChat(page, 'emma@fluux.chat')
})

test.describe('Android status bar inset in landscape', () => {
  test.use(androidLandscape(800))

  test('keeps the Messages header and More actions below the published status bar', async ({ page }) => {
    // Without the native value, this window has no top inset: the headers start at the top edge,
    // where the status bar was drawn over them.
    expect(await rootPaddingTop(page)).toBe('0px')
    const before = await controlTops(page, ALL_CONTROLS)
    expect(Math.min(...Object.values(before))).toBeLessThan(STATUS_BAR)

    await publishNativeInset(page, STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${STATUS_BAR}px`)
    await expectBelow(page, ALL_CONTROLS, STATUS_BAR)

    // Web, iPhone and desktop never publish the value; removing it restores their layout.
    await publishNativeInset(page, null)
    await expect.poll(() => rootPaddingTop(page)).toBe('0px')
    expect(await controlTops(page, ALL_CONTROLS)).toEqual(before)
  })

  // Chromium only: Emulation.setSafeAreaInsetsOverride is a CDP command; WebKit cannot emulate insets.
  test('counts the status bar once when the WebView also reports it', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    const cdp = await page.context().newCDPSession(page)
    const webViewTop = async (top: number) => {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, topMax: top } })
      // The override must reach env() itself, or the cases below would not exercise it.
      await expect.poll(() => page.evaluate(() => {
        const probe = document.createElement('div')
        probe.style.paddingTop = 'env(safe-area-inset-top)'
        document.body.append(probe)
        const value = getComputedStyle(probe).paddingTop
        probe.remove()
        return value
      })).toBe(`${top}px`)
    }

    await publishNativeInset(page, STATUS_BAR)
    // A WebView that counts the status bar reports the same 24 px edge: one inset, not two.
    await webViewTop(STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${STATUS_BAR}px`)
    await expectBelow(page, ALL_CONTROLS, STATUS_BAR)

    // A WebView inset deeper than the status bar, such as a cutout band, still wins.
    await webViewTop(2 * STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${2 * STATUS_BAR}px`)
    await expectBelow(page, ALL_CONTROLS, 2 * STATUS_BAR)
    await cdp.detach()
  })
})

/** A picture far taller than the landscape window, so the viewer limits it by height. */
async function postTallPicture(page: Page, name: string) {
  await page.evaluate((name) => {
    const demo = window as unknown as { __demoClient: DemoClient }
    const canvas = document.createElement('canvas')
    canvas.width = 240
    canvas.height = 1600
    const context = canvas.getContext('2d')!
    context.fillStyle = '#5274a0'
    context.fillRect(0, 0, canvas.width, canvas.height)
    demo.__demoClient.emitSDK('chat:message', {
      message: {
        type: 'chat', id: 'status-bar-tall-picture', conversationId: 'emma@fluux.chat',
        stanzaId: undefined, originId: undefined, from: 'you@fluux.chat',
        body: '', isOutgoing: true, timestamp: new Date(),
        attachment: { url: canvas.toDataURL(), name, mediaType: 'image/png', width: 240, height: 1600 },
      },
      isLiveArrival: true,
    })
  }, name)
}

/** Each button's top edge, once the whole button is inside the window. */
async function buttonTops(buttons: Locator[]) {
  return Promise.all(buttons.map(async button => {
    await expect(button).toBeInViewport({ ratio: 1 })
    return (await button.boundingBox())!.y
  }))
}

test.describe('Android status bar inset in landscape viewers', () => {
  test.use(androidLandscape(800))

  // The image and avatar viewers are fixed overlays over the status bar, outside #root's padding.
  test('keeps the image and avatar viewers’ buttons, and a tall picture, between the published system bars', async ({ page }) => {
    // Their rules apply only in the Android app, whose <html> carries data-platform="android"; the
    // web build reads an Android user agent as linux, so the page is marked as the app marks it.
    await page.evaluate(() => { document.documentElement.dataset.platform = 'android' })
    await postTallPicture(page, 'status-bar-tall.png')
    const imageViewer = page.locator('[data-lightbox="image"]')
    const close = imageViewer.getByRole('button', { name: 'Close', exact: true })
    const save = imageViewer.getByRole('button', { name: /^(Download|Share)$/ })
    const openImage = async () => {
      await page.getByRole('img', { name: 'status-bar-tall.png', exact: true }).click()
      await expect(imageViewer).toBeVisible()
    }

    // Without the native value, the viewer's buttons start inside the status bar.
    await openImage()
    expect(Math.min(...await buttonTops([close, save]))).toBeLessThan(STATUS_BAR)
    await close.click()
    await expect(imageViewer).toBeHidden()

    await publishNativeInset(page, STATUS_BAR)
    await page.evaluate(value => {
      document.documentElement.style.setProperty('--android-navigation-inset-bottom', `${value}px`)
    }, NAVIGATION_BAR)
    await openImage()
    for (const top of await buttonTops([close, save])) expect.soft(top).toBeGreaterThanOrEqual(STATUS_BAR)
    // The picture is drawn after the buttons: it must start below them and stay whole on screen.
    const picture = imageViewer.getByRole('img', { name: 'status-bar-tall.png', exact: true })
    await expect(picture).toBeInViewport({ ratio: 1 })
    const closeBox = (await close.boundingBox())!
    expect((await picture.boundingBox())!.y).toBeGreaterThanOrEqual(closeBox.y + closeBox.height)
    // The filename under the picture must end above the navigation bar, where the gesture handle is drawn.
    const filename = imageViewer.getByText('status-bar-tall.png', { exact: true })
    const filenameBox = (await filename.boundingBox())!
    expect(filenameBox.y + filenameBox.height).toBeLessThanOrEqual(page.viewportSize()!.height - NAVIGATION_BAR)
    // Playwright clicks Close's centre and fails if another element is on top at that point.
    await close.click()
    await expect(imageViewer).toBeHidden()

    await page.locator('[data-msg-avatar-column] [role="button"]').last().click()
    const avatarViewer = page.getByRole('dialog')
    const avatarClose = avatarViewer.getByRole('button', { name: 'Close', exact: true })
    for (const top of await buttonTops([avatarClose])) expect.soft(top).toBeGreaterThanOrEqual(STATUS_BAR)
    await avatarClose.click()
    await expect(avatarViewer).toBeHidden()
  })
})

/** MENU_VIEWPORT_PADDING in apps/fluux/src/hooks/useMenuViewportClamp.ts: a menu's margin from the window's edges. */
const MENU_MARGIN = 8

async function openAccountMenu(page: Page) {
  await page.getByTestId('account-row').click()
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  return menu
}

async function closeAccountMenu(page: Page, menu: Locator) {
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
}

test.describe('Android status bar inset in landscape menus', () => {
  test.use(androidLandscape(800))

  // The account menu is placed in script against the whole window, outside #root's padding. It is
  // taller than this window, so it pins to the top margin, which must start below the status bar.
  test('keeps the account menu below the published status bar, and its items work', async ({ page }) => {
    // Without the native value, the menu starts at the window's top margin, where the status bar
    // was drawn over its first item.
    let menu = await openAccountMenu(page)
    expect((await menu.boundingBox())!.y).toBe(MENU_MARGIN)
    await closeAccountMenu(page, menu)

    await publishNativeInset(page, STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${STATUS_BAR}px`)
    menu = await openAccountMenu(page)
    const box = (await menu.boundingBox())!
    expect(box.y).toBe(STATUS_BAR + MENU_MARGIN)
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height - MENU_MARGIN)
    await menu.getByRole('menuitemradio', { name: 'Away', exact: true }).click()
    await expect(menu).toBeHidden()
    await expect(page.getByTestId('account-row')).toContainText('Away')
  })

  // Chromium only: Emulation.setSafeAreaInsetsOverride is a CDP command; WebKit cannot emulate insets.
  test('counts the account menu’s top inset once, and the desktop app’s menu keeps ignoring it', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    const cdp = await page.context().newCDPSession(page)
    const webViewTop = (top: number) => cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, topMax: top } })

    // A WebView that also reports the status bar describes the same edge: one inset, not two.
    // A deeper WebView inset, such as a cutout band, wins over the status bar.
    await publishNativeInset(page, STATUS_BAR)
    for (const top of [STATUS_BAR, 2 * STATUS_BAR]) {
      await webViewTop(top)
      await expect.poll(() => rootPaddingTop(page)).toBe(`${top}px`)
      const menu = await openAccountMenu(page)
      expect((await menu.boundingBox())!.y).toBe(top + MENU_MARGIN)
      await closeAccountMenu(page, menu)
    }

    // The desktop app marks <html> with data-tauri (main.tsx). macOS's overlay title bar reports a
    // top inset there, which #root leaves out so the window controls stay aligned; menus do too.
    await publishNativeInset(page, null)
    await page.evaluate(() => { document.documentElement.dataset.tauri = 'true' })
    const macTitleBar = 28
    await webViewTop(macTitleBar)
    await expect.poll(() => rootPaddingTop(page)).toBe('0px')
    const menu = await openAccountMenu(page)
    expect((await menu.boundingBox())!.y).toBe(MENU_MARGIN)
    await closeAccountMenu(page, menu)
    await cdp.detach()
  })
})

// Where the pointer is a mouse or trackpad, header menus open as anchored dropdowns rather than
// touch sheets, placed in script against the whole window like the account menu.
test.describe('Android status bar inset in landscape menus with a mouse', () => {
  test.use({ ...androidLandscape(800), hasTouch: false, isMobile: false })

  test('keeps the room actions menu’s Manage room list below the published status bar, and its rows reachable', async ({ page }) => {
    await page.evaluate(() => {
      (window as unknown as { __demoClient: DemoClient }).__demoClient.stopAnimation()
      location.hash = '#/rooms/team%40conference.fluux.chat'
    })
    const trigger = page.getByRole('button', { name: 'Room actions', exact: true })
    const menu = page.getByRole('menu')
    // Room management is the tallest list an owner can open from the room menu.
    const openMenu = async () => {
      await trigger.click()
      await menu.getByRole('menuitem', { name: 'Manage room', exact: true }).click()
      await expect(menu).toBeVisible()
    }
    // Escape steps out of the submenu first, then closes the menu.
    const closeMenu = async () => {
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
    }

    // Without the native value, the list is taller than the window less its two margins and pins
    // to the window's top margin, where the status bar was drawn over its first row.
    await openMenu()
    expect((await menu.boundingBox())!.y).toBe(MENU_MARGIN)
    await closeMenu()

    await publishNativeInset(page, STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${STATUS_BAR}px`)
    await openMenu()
    const box = (await menu.boundingBox())!
    expect(box.y).toBe(STATUS_BAR + MENU_MARGIN)
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height - MENU_MARGIN)
    // The first and last rows are each hit where they are drawn: nothing covers them, and the
    // shorter list starts with its last row cut off, which the mouse wheel brings into view.
    const rowIsHit = (row: Locator) => row.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    })
    expect(await rowIsHit(menu.getByRole('menuitem').first())).toBe(true)
    const lastRow = menu.getByRole('menuitem').last()
    const cutOff = (await lastRow.boundingBox())!
    expect(cutOff.y + cutOff.height).toBeGreaterThan(box.y + box.height)
    const scrollRemaining = () => menu.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
    await menu.hover()
    await page.mouse.wheel(0, box.height)
    await expect.poll(scrollRemaining).toBeLessThanOrEqual(1)
    expect(await menu.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    const lastBox = (await lastRow.boundingBox())!
    expect(lastBox.y).toBeGreaterThanOrEqual(STATUS_BAR + MENU_MARGIN)
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(box.y + box.height)
    expect(await rowIsHit(lastRow)).toBe(true)
    await closeMenu()
  })
})

test.describe('Android status bar inset in narrow landscape', () => {
  test.use(androidLandscape(640))

  test('keeps the slide-over Messages header and More actions below the published status bar', async ({ page }) => {
    expect(await page.evaluate(() => document.documentElement.dataset.panes)).toBe('slide')
    const list = page.getByTestId('sidebar-list-column')
    const openList = async () => {
      await CONTROLS['Messages rail button'](page).click()
      await expect(list).toBeVisible()
    }
    const closeList = async () => {
      await page.keyboard.press('Escape')
      await expect(list).toBeHidden()
    }
    const listControls: Control[] = ['Messages rail button', 'Messages title', 'Show archived', 'New message']

    // Without the native value the slide-over's header starts at the top edge too.
    await openList()
    expect(Math.min(...Object.values(await controlTops(page, listControls)))).toBeLessThan(STATUS_BAR)
    await closeList()

    await publishNativeInset(page, STATUS_BAR)
    await expect.poll(() => rootPaddingTop(page)).toBe(`${STATUS_BAR}px`)
    await openList()
    await expectBelow(page, listControls, STATUS_BAR)
    await closeList()
    await expectBelow(page, ['More actions'], STATUS_BAR)
  })
})
