/**
 * On Android and iPhone every screen and overlay stays clear of the system bars on all four edges,
 * read from the four --fluux-edge-* values that apps/fluux/src/index.css defines once. For each edge
 * this publishes the native inset KeyboardInsetsPlugin.kt would and checks that dialogs, toasts,
 * menus, viewers, the composer, previews and the bottom navigation stay inside it, and that removing
 * the inset restores their layout. Native delivery of the values needs an Android device or emulator;
 * the iPhone's env() half is covered by e2e/ios-top-edge.ts.
 *
 * Android 16 emulator sizes: a Pixel 7 in landscape is 915 x 412 CSS px with a 48 px three-button
 * bar on a side; its status bar is 24 CSS px and its gesture handle 24 CSS px.
 *
 * Run:
 *   npx playwright test --config e2e/playwright.e2e.config.ts --project=screen-edges-chromium --project=screen-edges-webkit
 */
import { readFileSync } from 'node:fs'
import { test, expect, devices, type Locator, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { useToastStore } from '../apps/fluux/src/stores/toastStore'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'
import { expectIndexedBody } from './harness/searchIndex'

type Edge = 'top' | 'right' | 'bottom' | 'left'
const EDGES: Edge[] = ['top', 'right', 'bottom', 'left']
/** CSS px each edge's bar covers: status bar, side bar, side bar, three-button bar. */
const BAR: Record<Edge, number> = { top: 24, right: 48, bottom: 48, left: 48 }
const NATIVE_VARIABLE: Record<Edge, string> = {
  top: '--android-system-bars-inset-top',
  right: '--android-navigation-inset-right',
  bottom: '--android-navigation-inset-bottom',
  left: '--android-navigation-inset-left',
}
/** MENU_VIEWPORT_PADDING in apps/fluux/src/hooks/useMenuViewportClamp.ts: a menu's margin from the window's edges. */
const MENU_MARGIN = 8
const EMMA = 'emma@fluux.chat'
const OLIVIA = 'olivia@fluux.chat'
const IMAGE = 'wide-1280x400.jpg'
const LONG_CODE = ['```typescript', ...Array.from({ length: 60 }, (_, index) => `const step${index} = run('step ${index}')`), '```'].join('\n')
const CODE = [
  '```typescript',
  'async function loadMessages(conversationId: string, pageSize: number) {',
  '  const conversation = await store.findConversationById(conversationId)',
  '  return conversation.archive.fetchMessages({ limit: pageSize, newestFirst: true })',
  '}',
  '```',
].join('\n')
const REVIEW_NOTES = [
  'Notes for the design review:',
  'Check the new theme in the conversation list, the message composer, and the settings panel. Please also test with the system font size increased.',
  'The current screenshots are in the design thread.',
].join('\n\n')

type DemoWindow = Window & { __demoClient: DemoClient; __toastStore: typeof useToastStore }

const android = (viewport: { width: number; height: number }) => ({
  viewport,
  deviceScaleFactor: 2.625,
  hasTouch: true,
  isMobile: true,
  userAgent: devices['Pixel 7'].userAgent,
})
const LANDSCAPE = { width: 915, height: 412 }
const PORTRAIT = { width: 412, height: 915 }

/** The plugin publishes 0px, never removes a value, when a bar is absent or hidden. */
const publish = (page: Page, edge: Edge, inset: number | null) => page.evaluate(([name, value]) => {
  document.documentElement.style.setProperty(name as string, `${value ?? 0}px`)
}, [NATIVE_VARIABLE[edge], inset] as const)

const setDocked = (page: Page, docked: boolean) => page.evaluate(value => {
  document.documentElement.dataset.keyboardDocked = String(value)
}, docked)

/** What a surface draws, as each edge's distance from the window's matching edge. */
async function distances(page: Page, target: Locator) {
  const { width, height } = page.viewportSize()!
  const box = (await target.boundingBox())!
  return { top: box.y, right: width - (box.x + box.width), bottom: height - (box.y + box.height), left: box.x }
}

/** Drawn once, whole on screen, and at least `inset` away from the edge the bar covers. */
async function clears(page: Page, target: Locator, edge: Edge, name: string) {
  await expect(target, name).toBeVisible()
  await expect.poll(async () => (await distances(page, target))[edge], {
    message: `${name} clears the ${edge} bar`,
  }).toBeGreaterThanOrEqual(BAR[edge] - 0.5)
}

type MenuWindow = Window & { __firstMenuBox: Promise<{ x: number; y: number }> }

/**
 * Run in the page before a menu opens: keeps where the next inserted menu is laid out as soon as
 * it is inserted, before the browser paints its first frame.
 */
function recordFirstMenuBox() {
  (window as unknown as MenuWindow).__firstMenuBox = new Promise(resolve => {
    const observer = new MutationObserver(records => {
      for (const node of records.flatMap(record => Array.from(record.addedNodes))) {
        if (!(node instanceof Element)) continue
        const menu = node.matches('[role="menu"]') ? node : node.querySelector('[role="menu"]')
        if (!menu) continue
        observer.disconnect()
        const { x, y } = menu.getBoundingClientRect()
        resolve({ x, y })
        return
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })
}

interface Surface {
  name: string
  /** Opens the surface and returns what must clear the bars, and how to put it away. */
  open(page: Page): Promise<{ targets: Record<string, Locator>; close(): Promise<void> }>
  /** Edges the layout can cover; a phone held upright has no side bar. */
  edges?: Edge[]
  /** Targets that deliberately reach an edge, such as a full-screen panel that pads its own content. */
  reaches?: Record<string, Edge[]>
}

/**
 * Publishes each edge's bar alone, requires every target to clear it, and requires removing the
 * inset to restore the layout: web, iPhone and desktop never publish the values.
 */
async function clearsEveryEdge(page: Page, surface: Surface) {
  const { targets, close } = await surface.open(page)
  const [anchorName, anchor] = Object.entries(targets)[0]
  const original = await anchor.boundingBox()
  for (const edge of surface.edges ?? EDGES) {
    await publish(page, edge, BAR[edge])
    for (const [name, target] of Object.entries(targets)) {
      if (!surface.reaches?.[name]?.includes(edge)) await clears(page, target, edge, `${surface.name}: ${name}`)
    }
    await publish(page, edge, null)
    await expect.poll(() => anchor.boundingBox(), {
      message: `${surface.name}: removing the ${edge} inset restores ${anchorName}`,
    }).toEqual(original)
  }
  await close()
}

async function postMessage(page: Page, id: string, jid: string, body: string, attachment?: { url: string; name: string; mediaType: string; width: number; height: number }) {
  await page.evaluate(({ jid, id, body, attachment }) => {
    (window as unknown as DemoWindow).__demoClient.emitSDK('chat:message', {
      message: { id, from: jid, conversationId: jid, type: 'chat', stanzaId: undefined, originId: undefined,
        timestamp: new Date(), isOutgoing: false, body, attachment },
      isLiveArrival: true,
    })
  }, { jid, id, body, attachment })
  return page.locator(`[data-message-row-id="${id}"]`)
}

async function boot(page: Page, chat: string | null = EMMA) {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => (window as unknown as DemoWindow).__demoClient.stopAnimation())
  if (chat) await activateChat(page, chat)
  // The web demo reads the Android user agent as Linux; the native host marks <html> as Android.
  await page.evaluate(() => { document.documentElement.dataset.platform = 'android' })
}

test.describe('Android landscape: every overlay clears all four bars', () => {
  test.use(android(LANDSCAPE))
  test.beforeEach(async ({ page }) => {
    await boot(page)
    // Layout, not the opening scale, decides whether a panel clears a bar.
    await page.addStyleTag({ content: '.modal-panel-in, .expanded-code-panel.modal-panel-in { animation-name: none !important; }' })
  })

  test('the conversation screen: rail, headers and the composer', async ({ page }) => {
    await page.locator('[data-conversation-thread="emma@fluux.chat"] textarea.message-input').fill('rotation draft')
    const send = page.locator('[data-conversation-tail] .composer-send button[type="submit"]')
    await expect(send).toBeEnabled()
    await clearsEveryEdge(page, {
      name: 'conversation screen',
      open: async () => ({
        targets: {
          'rail Messages button': page.locator('.icon-rail [data-nav="messages"]'),
          'rail Settings button': page.locator('.icon-rail [data-nav="settings"]'),
          'Messages title': page.getByTestId('sidebar-header').locator('h1'),
          'More actions icon': page.locator('[data-conversation-column] header [data-header-overflow-trigger] svg'),
          'composer card': page.locator('[data-conversation-tail] .composer-card'),
          Send: send,
        },
        close: async () => {},
      }),
    })
  })

  test('the More actions sheet follows the bar when it switches sides while open', async ({ page }) => {
    const trigger = page.getByRole('button', { name: 'More actions', exact: true })
    const sheet = page.getByRole('dialog', { name: 'More actions', exact: true })
    await publish(page, 'left', BAR.left)
    await trigger.tap()
    await expect(sheet).toBeVisible()
    // A 180 degree rotation swaps the side insets without resizing the viewport or the sheet.
    await publish(page, 'left', null)
    await publish(page, 'right', BAR.right)
    await clears(page, sheet, 'right', 'More actions sheet')
    const search = sheet.getByRole('menuitem', { name: 'Search in conversation', exact: true })
    await search.tap({ position: { x: (await search.boundingBox())!.width - 5, y: 22 } })
    await expect(sheet).toBeHidden()
    await expect(page).toHaveURL(/#\/search/)
  })

  test('a dialog', async ({ page }) => {
    await page.evaluate(() => {
      (window as unknown as { __setPlatformForTesting(host: { shell: 'web'; os: 'android' }): void })
        .__setPlatformForTesting({ shell: 'web', os: 'android' })
    })
    await page.locator('[data-nav="rooms"]').tap()
    await page.locator('[data-room-jid="team@conference.fluux.chat"]').tap()
    await page.getByRole('button', { name: 'Room actions', exact: true }).tap()
    await page.getByText('Manage room', { exact: true }).tap()
    await page.getByText('Room Settings', { exact: true }).tap()
    const modal = page.locator('[data-modal="true"]')
    const panel = modal.locator('.fluux-glass')
    const scrim = modal.locator('.modal-scrim')
    await expect(panel.getByRole('heading', { name: 'Room Settings', exact: true })).toBeVisible()
    await clearsEveryEdge(page, {
      name: 'dialog',
      open: async () => ({
        targets: { panel, Close: panel.getByRole('button', { name: 'Close', exact: true }) },
        close: async () => {},
      }),
    })
    // Every bar at once: the panel shrinks to the space between them, its Close stays reachable, and the
    // scrim still covers the whole window.
    for (const edge of EDGES) await publish(page, edge, BAR[edge])
    const inner = { top: BAR.top, right: BAR.right, bottom: BAR.bottom, left: BAR.left }
    await expect.poll(async () => {
      const d = await distances(page, panel)
      return EDGES.every(edge => d[edge] >= inner[edge] - 0.5)
    }, { message: 'Room Settings fits between all four bars' }).toBe(true)
    await clears(page, panel.getByRole('button', { name: 'Close', exact: true }), 'bottom', 'Close')
    expect(await distances(page, scrim)).toEqual({ top: 0, right: 0, bottom: 0, left: 0 })
    await panel.getByRole('button', { name: 'Close', exact: true }).tap()
    await expect(panel).toBeHidden()
  })

  for (const direction of ['ltr', 'rtl'] as const) {
    test(`a ${direction} toast and its Dismiss`, async ({ page }) => {
      await page.evaluate(direction => {
        document.documentElement.dir = direction
        ;(window as unknown as DemoWindow).__toastStore.getState().addToast('success', 'Copied to clipboard', 0)
      }, direction)
      const toast = page.locator('[data-toast-stack]').getByRole('status').filter({ hasText: 'Copied to clipboard' })
      await expect(toast).toBeVisible()
      await clearsEveryEdge(page, {
        name: `${direction} toast`,
        open: async () => ({
          targets: {
            toast,
            message: toast.getByText('Copied to clipboard', { exact: true }),
            Dismiss: toast.getByRole('button', { name: 'Dismiss', exact: true }),
          },
          close: async () => { await toast.getByRole('button', { name: 'Dismiss', exact: true }).tap() },
        }),
      })
      await expect(toast).toBeHidden()
    })
  }

  test('the toast stays 12 px under the header of a conversation, the top inset counted once', async ({ page }) => {
    const stack = page.locator('[data-toast-stack]')
    const header = page.locator('main header')
    await publish(page, 'top', BAR.top)
    await page.evaluate(() => (window as unknown as DemoWindow).__toastStore.getState().addToast('success', 'Copied to clipboard', 0))
    await expect(stack.getByText('Copied to clipboard', { exact: true })).toBeVisible()
    await expect.poll(async () => {
      const box = (await header.boundingBox())!
      return (await stack.boundingBox())!.y - (box.y + box.height)
    }).toBe(12)
  })

  test('full-screen and centred expanded code', async ({ page }) => {
    for (const viewport of [{ width: 640, height: 360 }, { width: 915, height: 412 }]) {
      await page.setViewportSize(viewport)
      const row = await postMessage(page, `edges-code-${viewport.width}`, EMMA, CODE)
      await row.getByTitle('Expand code', { exact: true }).tap()
      const panel = page.locator('[data-modal="true"]').filter({ has: page.locator('pre') }).locator('.fluux-glass')
      await expect(panel.locator('pre')).toContainText('return conversation.archive.fetchMessages')
      await clearsEveryEdge(page, {
        name: `expanded code at ${viewport.width} px`,
        // The compact layout is full-screen: its panel fills the window and pads its own content.
        reaches: viewport.width < 800 ? { panel: ['top', 'bottom'] } : {},
        open: async () => ({
          targets: {
            panel,
            title: panel.getByRole('heading', { name: 'typescript', exact: true }),
            'code text': panel.locator('pre'),
            Close: panel.getByRole('button', { name: 'Close', exact: true }),
            Wrap: panel.locator('button[aria-pressed]'),
            Copy: panel.getByTitle('Copy code', { exact: true }),
          },
          close: async () => {},
        }),
      })
      // A centred card that already fits keeps its own spacing: only the full-screen card pads its content.
      if (viewport.width >= 800) {
        for (const edge of EDGES) await publish(page, edge, BAR[edge])
        await expect(panel).toHaveCSS('padding-top', '0px')
        await clears(page, panel, 'top', 'centred panel')
        await clears(page, panel, 'bottom', 'centred panel')
        for (const edge of EDGES) await publish(page, edge, null)
      }
      await panel.locator('button[aria-pressed]').tap()
      await panel.getByRole('button', { name: 'Close', exact: true }).tap()
      await expect(panel).toBeHidden()
    }
  })

  test('a long centred code block follows a bar that arrives while it is open', async ({ page }) => {
    await page.setViewportSize({ width: 915, height: 412 })
    const row = await postMessage(page, 'edges-code-long', EMMA, LONG_CODE)
    await row.getByTitle('Expand code', { exact: true }).tap()
    const panel = page.locator('[data-modal="true"]').filter({ has: page.locator('pre') }).locator('.fluux-glass')
    await expect(panel.locator('pre')).toContainText('step 39')
    // 90% of the 412 px window, with no bar yet.
    await expect.poll(async () => (await panel.boundingBox())!.height).toBeCloseTo(412 * 0.9, 0)
    for (const edge of EDGES) await publish(page, edge, BAR[edge])
    for (const edge of ['top', 'bottom'] as const) await clears(page, panel, edge, 'long centred panel')
    await clears(page, panel.getByTitle('Copy code', { exact: true }), 'bottom', 'Copy')
    await clears(page, panel.locator('button[aria-pressed]'), 'bottom', 'Wrap')
  })

  test('the message touch menu fits between the bars and accepts a reaction', async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 360 })
    const row = await postMessage(page, 'edges-touch-menu', OLIVIA, REVIEW_NOTES)
    await page.evaluate(() => { location.hash = '#/messages/olivia%40fluux.chat' })
    const message = row.locator('[data-msg-chrome]')
    await message.scrollIntoViewIfNeeded()
    await message.dispatchEvent('touchstart')
    const menu = page.getByRole('dialog', { name: 'More options', exact: true })
    await expect(menu).toBeVisible()
    await message.dispatchEvent('touchend')
    await clearsEveryEdge(page, {
      name: 'touch menu',
      open: async () => ({ targets: { menu, 'React with heart': menu.getByRole('button', { name: 'React with ❤️', exact: true }) }, close: async () => {} }),
    })
    for (const edge of EDGES) await publish(page, edge, BAR[edge])
    // Its available height reserves the status bar above and the 12 px bottom margin below, never the sum of both sources.
    await expect(menu).toHaveCSS('max-height', `${360 - BAR.top - Math.max(12, BAR.bottom)}px`)
    await menu.getByRole('button', { name: 'React with ❤️', exact: true }).tap()
    await expect(menu).toBeHidden()
    await expect(row.getByRole('button', { name: '❤️ 1', exact: true })).toBeVisible()
  })

  test('the image viewer, a tall picture and the avatar viewer', async ({ page }) => {
    const data = readFileSync(new URL(`./fixtures/media/${IMAGE}`, import.meta.url)).toString('base64')
    const row = await postMessage(page, 'edges-wide-image', EMMA, '', {
      url: `data:image/jpeg;base64,${data}`, name: IMAGE, mediaType: 'image/jpeg', width: 1280, height: 400,
    })
    await row.getByRole('img', { name: IMAGE, exact: true }).tap()
    const viewer = page.locator('[data-lightbox="image"]')
    const picture = viewer.getByRole('img', { name: IMAGE, exact: true })
    await expect.poll(() => picture.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1280)
    await clearsEveryEdge(page, {
      name: 'image viewer',
      open: async () => ({
        targets: {
          Close: viewer.getByRole('button', { name: 'Close', exact: true }),
          Save: viewer.getByRole('button', { name: /^(Download|Share)$/ }),
          picture,
        },
        close: async () => {},
      }),
    })
    await viewer.getByRole('button', { name: 'Close', exact: true }).tap()
    await expect(viewer).toBeHidden()

    // A picture far taller than the window starts below the controls and ends above the gesture handle.
    await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 240
      canvas.height = 1600
      const context = canvas.getContext('2d')!
      context.fillStyle = '#5274a0'
      context.fillRect(0, 0, canvas.width, canvas.height)
      ;(window as unknown as DemoWindow).__demoClient.emitSDK('chat:message', {
        message: { type: 'chat', id: 'edges-tall-picture', conversationId: 'emma@fluux.chat', stanzaId: undefined, originId: undefined,
          from: 'you@fluux.chat', body: '', isOutgoing: true, timestamp: new Date(),
          attachment: { url: canvas.toDataURL(), name: 'edges-tall.png', mediaType: 'image/png', width: 240, height: 1600 } },
        isLiveArrival: true,
      })
    })
    await publish(page, 'top', BAR.top)
    await publish(page, 'bottom', BAR.bottom)
    await page.getByRole('img', { name: 'edges-tall.png', exact: true }).click()
    const tall = viewer.getByRole('img', { name: 'edges-tall.png', exact: true })
    await expect(tall).toBeInViewport({ ratio: 1 })
    const closeBox = (await viewer.getByRole('button', { name: 'Close', exact: true }).boundingBox())!
    expect((await tall.boundingBox())!.y).toBeGreaterThanOrEqual(closeBox.y + closeBox.height)
    const filename = (await viewer.getByText('edges-tall.png', { exact: true }).boundingBox())!
    expect(filename.y + filename.height).toBeLessThanOrEqual(LANDSCAPE.height - BAR.bottom)
    await viewer.getByRole('button', { name: 'Close', exact: true }).tap()
    await expect(viewer).toBeHidden()
    await publish(page, 'top', null)
    await publish(page, 'bottom', null)

    const opener = page.locator('[data-message-from="Emma Wilson"] [data-msg-avatar-column] [role="button"]').last()
    await opener.tap()
    const avatar = page.getByRole('dialog', { name: 'Emma Wilson', exact: true })
    // Close sits at the inline end: the physical side flips in a right-to-left layout.
    for (const [direction, side] of [['ltr', 'right'], ['rtl', 'left']] as const) {
      await page.evaluate(dir => { document.documentElement.dir = dir }, direction)
      await publish(page, 'top', BAR.top)
      await publish(page, side, BAR[side])
      await clears(page, avatar.getByRole('button', { name: 'Close', exact: true }), side, `${direction} avatar Close`)
      await clears(page, avatar.getByRole('button', { name: 'Close', exact: true }), 'top', `${direction} avatar Close`)
    }
    await avatar.getByRole('button', { name: 'Close', exact: true }).tap()
    await expect(avatar).toBeHidden()
  })

  test('the account menu pins below the status bar and its items work', async ({ page }) => {
    const open = async (top: number) => {
      await page.evaluate(recordFirstMenuBox)
      await page.getByTestId('account-row').click()
      const menu = page.getByRole('menu')
      await expect(menu).toBeVisible()
      await expect.poll(async () => (await menu.boundingBox())?.y).toBe(top)
      const box = (await menu.boundingBox())!
      // Under the reduced motion boot() emulates, a transition on the script-set placement
      // would lay the menu out at its previous place first and paint it there for a frame.
      const first = await page.evaluate(() => (window as unknown as MenuWindow).__firstMenuBox)
      expect(first.x, 'the menu is first laid out where it settles').toBeCloseTo(box.x, 0)
      expect(first.y, 'the menu is first laid out where it settles').toBeCloseTo(box.y, 0)
      return { menu, box }
    }
    const withoutBars = await open(MENU_MARGIN)
    await page.keyboard.press('Escape')
    await expect(withoutBars.menu).toBeHidden()

    await publish(page, 'top', BAR.top)
    await publish(page, 'bottom', BAR.bottom)
    await publish(page, 'left', BAR.left)
    const { menu, box } = await open(BAR.top + MENU_MARGIN)
    expect(box.x).toBeGreaterThanOrEqual(BAR.left + MENU_MARGIN)
    // The bottom bar bounds the menu too, never the window's raw height.
    expect(box.y + box.height).toBeLessThanOrEqual(LANDSCAPE.height - BAR.bottom - MENU_MARGIN)
    await menu.getByRole('menuitemradio', { name: 'Away', exact: true }).click()
    await expect(menu).toBeHidden()
    await expect(page.getByTestId('account-row')).toContainText('Away')
  })
})

// Where the pointer is a mouse or trackpad, header menus open as anchored dropdowns placed in script.
test.describe('Android landscape with a mouse: the tallest menu', () => {
  test.use({ ...android({ width: 800, height: 360 }), hasTouch: false, isMobile: false })

  test('the room actions menu pins below the status bar and its first and last rows are reachable', async ({ page }) => {
    await boot(page, null)
    await page.evaluate(() => { location.hash = '#/rooms/team%40conference.fluux.chat' })
    const trigger = page.getByRole('button', { name: 'Room actions', exact: true })
    const menu = page.getByRole('menu')
    await publish(page, 'top', BAR.top)
    await publish(page, 'bottom', BAR.bottom)
    await trigger.click()
    await menu.getByRole('menuitem', { name: 'Manage room', exact: true }).click()
    await expect(menu).toBeVisible()
    const box = (await menu.boundingBox())!
    expect(box.y).toBe(BAR.top + MENU_MARGIN)
    expect(box.y + box.height).toBeLessThanOrEqual(360 - BAR.bottom - MENU_MARGIN)
    const rowIsHit = (row: Locator) => row.evaluate(element => {
      const rect = element.getBoundingClientRect()
      return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    })
    expect(await rowIsHit(menu.getByRole('menuitem').first())).toBe(true)
    const last = menu.getByRole('menuitem').last()
    await menu.hover()
    await page.mouse.wheel(0, box.height)
    await expect.poll(() => menu.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)
    const lastBox = (await last.boundingBox())!
    expect(lastBox.y).toBeGreaterThanOrEqual(BAR.top + MENU_MARGIN)
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(box.y + box.height)
    expect(await rowIsHit(last)).toBe(true)
  })
})

test.describe('Android landscape: layouts that change with a bar', () => {
  test.describe('a narrow window', () => {
    test.use(android({ width: 640, height: 360 }))

    test('the slide-over list keeps its header below the status bar', async ({ page }) => {
      await boot(page)
      expect(await page.evaluate(() => document.documentElement.dataset.panes)).toBe('slide')
      await publish(page, 'top', BAR.top)
      await page.locator('[data-nav="messages"]').click()
      const list = page.getByTestId('sidebar-list-column')
      await expect(list).toBeVisible()
      for (const [name, control] of Object.entries({
        'Messages title': page.getByTestId('sidebar-header').locator('h1'),
        'New message': page.getByTestId('sidebar-header').getByRole('button', { name: 'New message' }).locator('svg'),
      })) await clears(page, control, 'top', name)
    })
  })

  test.describe('a window just wide enough for two panes', () => {
    // 1440 x 720 px at density 2. Two panes need 690.4 px: the 720 wide window leaves 672 beside a 48 px bar.
    test.use(android({ width: 720, height: 360 }))

    test('slides the list over the conversation when a side bar leaves too little width', async ({ page }) => {
      await boot(page)
      const panes = () => page.evaluate(() => document.documentElement.dataset.panes)
      await expect.poll(panes).toBe('two')
      await publish(page, 'left', BAR.left)
      await expect.poll(panes).toBe('slide')
      await publish(page, 'left', null)
      await expect.poll(panes).toBe('two')
    })
  })
})

test.describe('Android portrait: bottom navigation, composer and previews', () => {
  test.use(android(PORTRAIT))

  test('the bottom navigation keeps its targets inside every bar', async ({ page }) => {
    await boot(page, null)
    await page.evaluate(() => {
      (window as unknown as { __setPlatformForTesting(host: { shell: 'mobile'; os: 'android' }): void })
        .__setPlatformForTesting({ shell: 'mobile', os: 'android' })
    })
    // The shell reads the platform when the pane mode changes: widen the window and return to rebuild the layout.
    await page.setViewportSize({ width: 1200, height: PORTRAIT.height })
    await page.setViewportSize(PORTRAIT)
    const nav = page.locator('.bottom-nav')
    await expect(nav).toBeVisible()
    await clearsEveryEdge(page, {
      name: 'bottom navigation',
      open: async () => ({
        targets: {
          'first destination': nav.locator('[data-nav]').first(),
          'last destination': nav.locator('[data-nav]').last(),
        },
        close: async () => {},
      }),
      edges: ['bottom', 'left', 'right'],
    })
  })

  for (const view of ['chat', 'room'] as const) {
    test(`the ${view} composer keeps the gesture edge clear and drops it above a docked keyboard`, async ({ page }) => {
      await boot(page, view === 'chat' ? EMMA : null)
      if (view === 'room') {
        await page.locator('[data-nav="rooms"]').click()
        await page.getByText('Team Chat', { exact: true }).first().click()
      }
      const editor = page.locator(view === 'chat' ? 'textarea.message-input' : '.message-input[contenteditable="true"]').first()
      await expect(editor).toBeVisible()
      const form = page.locator('[data-conversation-tail] .composer-form')
      const padding = () => form.evaluate(element => parseFloat(getComputedStyle(element).paddingBottom))
      const clearance = () => form.locator('.composer-card').evaluate(element => innerHeight - element.getBoundingClientRect().bottom)
      const base = await padding()

      await publish(page, 'bottom', BAR.bottom)
      await setDocked(page, true)
      await editor.fill('Checking the gesture handle')
      await expect(editor).toBeFocused()
      await expect.poll(padding, { message: 'the docked keyboard covers the bar' }).toBe(base)
      await setDocked(page, false)
      await expect.poll(padding).toBe(base + BAR.bottom)
      await expect.poll(clearance).toBeGreaterThanOrEqual(BAR.bottom)
      await expect(editor).toBeFocused()
      expect(await editor.evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent)).toBe('Checking the gesture handle')
    })
  }

  test('the message request, Search and Saved previews keep their actions above the bar', async ({ page }) => {
    await boot(page, null)
    await page.getByRole('button', { name: /recruiter.*open to new roles/i }).click()
    const accept = page.getByRole('main').getByRole('button', { name: 'Accept', exact: true })
    await expect(accept).toBeVisible()
    await clearsEveryEdge(page, {
      name: 'request preview',
      open: async () => ({ targets: { Accept: accept }, close: async () => {} }),
      edges: ['bottom', 'left', 'right'],
    })
    // Block, Ignore and Accept keep 12 px under the lowest of them, and the bar sits below that gap once.
    const strip = accept.locator('..')
    const lowestGap = () => strip.evaluate(element => innerHeight - Math.max(...[...element.children].map(child => child.getBoundingClientRect().bottom)))
    await publish(page, 'bottom', null)
    await expect.poll(lowestGap, { message: 'ordinary strip gap' }).toBeCloseTo(12, 0)
    await publish(page, 'bottom', BAR.bottom)
    await expect.poll(lowestGap, { message: 'gap above the bar' }).toBeCloseTo(12 + BAR.bottom, 0)
    await publish(page, 'bottom', null)

    await bootDemo(page, '/demo.html?tutorial=false')
    await expectIndexedBody(page, 'transforms')
    await page.locator('[data-nav="search"]').click()
    await page.getByPlaceholder(/^Search/).first().fill('transforms')
    await page.locator('[data-search-result-id]').first().click()
    const go = page.getByRole('button', { name: 'Go to message' }).last()
    await expect(go).toBeVisible()
    const clearance = () => go.evaluate(button => innerHeight - Math.max(...[...button.parentElement!.children].map(child => child.getBoundingClientRect().bottom)))
    const gap = await clearance()
    await publish(page, 'bottom', BAR.bottom)
    await expect.poll(clearance, { message: 'native inset when env() reports zero' }).toBeCloseTo(gap + BAR.bottom, 0)
    await setDocked(page, true)
    await expect.poll(clearance, { message: 'the docked keyboard covers the bar' }).toBeCloseTo(gap, 0)
    await setDocked(page, false)
    await expect.poll(clearance, { message: 'the bar returns once the keyboard closes' }).toBeCloseTo(gap + BAR.bottom, 0)
  })
})

test.describe('Android foldable, two panes', () => {
  // An unfolded Pixel 9 Pro Fold's taskbar carries the buttons along the bottom: 56.205128 CSS px.
  test.use({ ...android({ width: 852, height: 883 }) })

  test('the Saved preview keeps Go to message above the taskbar by the gap it has without one', async ({ page }) => {
    await bootDemo(page, '/demo.html?tutorial=false&scene=showcase')
    await page.locator('[data-nav="saved"]').click()
    await page.getByTestId('saved-row').first().click()
    const go = page.getByTestId('saved-preview').getByRole('button', { name: 'Go to message' })
    await expect(go).toBeVisible()
    const strip = go.locator('../..')
    const gap = (reserved: number) => strip.evaluate((element, reserved) =>
      innerHeight - reserved - Math.max(...[...element.children].map(child => child.getBoundingClientRect().bottom)), reserved)
    const ordinary = await gap(0)
    await page.evaluate(() => document.documentElement.style.setProperty('--android-navigation-inset-bottom', '56.205128px'))
    await expect.poll(() => gap(56.205128)).toBeCloseTo(ordinary, 0)
  })
})

// Chromium only: Emulation.setSafeAreaInsetsOverride is a CDP command; WebKit cannot emulate insets.
test.describe('The WebView and the native value describe one edge', () => {
  test.use(android(LANDSCAPE))

  test('each edge takes the larger of env() and the published inset, never their sum', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    await boot(page)
    const cdp = await page.context().newCDPSession(page)
    // The edge as a screen resolves it: padding read through the shared value, on a probe in the page.
    const resolved = (edge: Edge) => page.evaluate(edge => {
      const probe = document.body.appendChild(document.createElement('div'))
      probe.style.setProperty(`padding-${edge}`, `var(--fluux-edge-${edge})`)
      const value = getComputedStyle(probe).getPropertyValue(`padding-${edge}`)
      probe.remove()
      return value
    }, edge)
    // The override must reach env() itself, or the cases below would not exercise it.
    const webView = async (edge: Edge, inset: number) => {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { [edge]: inset, [`${edge}Max`]: inset } })
      await expect.poll(() => page.evaluate(edge => {
        const probe = document.body.appendChild(document.createElement('div'))
        probe.style.setProperty(`padding-${edge}`, `env(safe-area-inset-${edge})`)
        const value = getComputedStyle(probe).getPropertyValue(`padding-${edge}`)
        probe.remove()
        return value
      }, edge)).toBe(`${inset}px`)
    }
    for (const edge of EDGES) {
      const bar = BAR[edge]
      await publish(page, edge, bar)
      await webView(edge, bar)
      expect(await resolved(edge), `${edge}: a WebView that counts the bar`).toBe(`${bar}px`)
      await webView(edge, 2 * bar)
      expect(await resolved(edge), `${edge}: a deeper WebView inset, such as a cutout band, wins`).toBe(`${2 * bar}px`)
      await webView(edge, bar / 2)
      expect(await resolved(edge), `${edge}: a larger native inset wins`).toBe(`${bar}px`)
      await publish(page, edge, null)
      await webView(edge, bar)
      expect(await resolved(edge), `${edge}: the WebView alone`).toBe(`${bar}px`)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} })
    }

    // The docked keyboard covers the bottom edge: it keeps only the WebView's value.
    await publish(page, 'bottom', BAR.bottom)
    await setDocked(page, true)
    expect(await resolved('bottom')).toBe('0px')
    await setDocked(page, false)
    expect(await resolved('bottom')).toBe(`${BAR.bottom}px`)

    // The desktop app marks <html> with data-tauri. macOS's overlay title bar reports a top inset there,
    // which #root leaves out so the window controls stay aligned; menus do too.
    await publish(page, 'bottom', null)
    await page.evaluate(() => { document.documentElement.dataset.tauri = 'true' })
    await webView('top', 28)
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById('root')!).paddingTop)).toBe('0px')
    await page.getByTestId('account-row').click()
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    expect((await menu.boundingBox())!.y).toBe(MENU_MARGIN)
    await cdp.detach()
  })
})

test.describe('Android landscape: toasts without a conversation header', () => {
  test.use(android({ width: 640, height: 360 }))

  test('the stack opens 72 px below the top bar, counted once against the WebView, and stops above the bottom bar', async ({ page, browserName }) => {
    await boot(page, null)
    // A narrow window slides the list over the conversation: no pane header is on screen.
    await expect(page.locator('main header')).toHaveCount(0)
    const stack = page.locator('[data-toast-stack]')
    const fallbackOffset = 72
    await publish(page, 'top', BAR.top)
    await publish(page, 'bottom', BAR.bottom)
    await page.evaluate(() => {
      const { __toastStore } = window as unknown as DemoWindow
      for (const index of [1, 2, 3]) {
        __toastStore.getState().addToast('success', `Notice ${index}: a long message that wraps onto several lines in a short landscape window, ${'so the stack outgrows it '.repeat(2)}`, 0)
      }
    })
    await expect(stack.getByRole('status')).toHaveCount(3)
    await expect(stack).toHaveCSS('top', `${fallbackOffset + BAR.top}px`)
    // Three wrapped notices outgrow the window: the stack scrolls above the bottom bar, hiding none of them.
    await expect.poll(async () => (await distances(page, stack)).bottom).toBeGreaterThanOrEqual(BAR.bottom)
    await stack.getByRole('status').last().scrollIntoViewIfNeeded()
    await expect(stack.getByRole('status').last().getByRole('button', { name: 'Dismiss', exact: true })).toBeInViewport({ ratio: 1 })
    await publish(page, 'top', null)
    await expect(stack).toHaveCSS('top', `${fallbackOffset}px`)

    // Chromium can also emulate a WebView that reports the status bar or a deeper cutout in env().
    if (browserName === 'chromium') {
      await publish(page, 'top', BAR.top)
      const cdp = await page.context().newCDPSession(page)
      for (const top of [BAR.top, 2 * BAR.top]) {
        await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, topMax: top } })
        await expect(stack).toHaveCSS('top', `${fallbackOffset + top}px`)
      }
      await cdp.detach()
    }
  })
})

test.describe('Android landscape: a camera cutout opposite the navigation bar', () => {
  test.use(android(LANDSCAPE))

  test('each side keeps its own inset, and Send and More actions stay inside the bar', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    await boot(page)
    await page.locator('[data-conversation-thread="emma@fluux.chat"] textarea.message-input').fill('rotation draft')
    const cdp = await page.context().newCDPSession(page)
    // At 90 degrees the cutout is on the left, which the WebView reports, and the bar on the right.
    await publish(page, 'right', BAR.right)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 32, leftMax: 32 } })
    await expect.poll(() => page.evaluate(() => {
      const style = getComputedStyle(document.getElementById('root')!)
      return [style.paddingLeft, style.paddingRight]
    })).toEqual(['32px', `${BAR.right}px`])
    await clears(page, page.locator('[data-conversation-tail] .composer-send button[type="submit"]'), 'right', 'Send')
    await clears(page, page.locator('[data-conversation-column] header [data-header-overflow-trigger] svg'), 'right', 'More actions icon')
    await cdp.detach()
  })
})

test.describe('Android portrait: a WebView bottom inset beside the docked keyboard', () => {
  test.use(android(PORTRAIT))

  test('the composer keeps only its own gap above the keyboard, and the bar once it closes', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    await boot(page)
    const form = page.locator('[data-conversation-tail] .composer-form')
    const padding = () => form.evaluate(element => parseFloat(getComputedStyle(element).paddingBottom))
    const base = await padding()
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: BAR.bottom } })
    await expect.poll(padding, { message: 'the WebView alone' }).toBe(base + BAR.bottom)
    await setDocked(page, true)
    await expect.poll(padding, { message: 'docked keyboard with a WebView inset' }).toBe(base)
    await setDocked(page, false)
    await expect.poll(padding).toBe(base + BAR.bottom)
    // Native and WebView describe one edge: the larger counts, never the sum.
    await publish(page, 'bottom', BAR.bottom / 2)
    await expect.poll(padding).toBe(base + BAR.bottom)
    await publish(page, 'bottom', 2 * BAR.bottom)
    await expect.poll(padding).toBe(base + 2 * BAR.bottom)
    await cdp.detach()
  })

  test('the Search preview keeps only its own gap above the keyboard, and the bar once it closes', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    const cdp = await page.context().newCDPSession(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await bootDemo(page, '/demo.html?tutorial=false')
    await expectIndexedBody(page, 'transforms')
    await page.locator('[data-nav="search"]').click()
    await page.getByPlaceholder(/^Search/).first().fill('transforms')
    await page.locator('[data-search-result-id]').first().click()
    const go = page.getByRole('button', { name: 'Go to message' }).last()
    await expect(go).toBeVisible()
    const clearance = () => go.evaluate(button => innerHeight - Math.max(...[...button.parentElement!.children].map(child => child.getBoundingClientRect().bottom)))
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: BAR.bottom } })
    const withBar = await clearance()
    await setDocked(page, true)
    await expect.poll(clearance, { message: 'docked keyboard with a WebView inset' }).toBeCloseTo(withBar - BAR.bottom, 0)
    await setDocked(page, false)
    await expect.poll(clearance).toBeCloseTo(withBar, 0)
    await cdp.detach()
  })

  test('a bottom sheet sits flush with the window and keeps its last row above the bar once', async ({ page }) => {
    await boot(page, null)
    await publish(page, 'bottom', BAR.bottom)
    await page.getByTestId('account-row').click()
    const sheet = page.getByRole('dialog').last()
    await expect(sheet).toBeVisible()
    await expect.poll(async () => (await distances(page, sheet)).bottom, { message: 'the sheet is not lifted off the bottom edge' }).toBe(0)
    const last = sheet.locator('button, [role="menuitem"], [role="menuitemradio"]').last()
    await last.scrollIntoViewIfNeeded()
    await expect.poll(async () => (await distances(page, last)).bottom, { message: 'the last row clears the bar, counted once' })
      .toBeGreaterThanOrEqual(BAR.bottom - 0.5)
    expect((await distances(page, last)).bottom).toBeLessThan(BAR.bottom + 24)
  })
})

test.describe('Android landscape: the Share Inbox dialog', () => {
  test.use(android(LANDSCAPE))

  test('opens where it always did and its composer adds no second bottom reservation', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await bootDemo(page, '/demo.html?tutorial=false&share=1')
    const dialog = page.getByRole('dialog', { name: 'Share', exact: false }).first()
    await expect(dialog).toBeVisible()
    await page.addStyleTag({ content: '.modal-panel-in { animation-name: none !important; }' })
    // A top-aligned dialog opens 15% down the window below the title bar, with no inset published.
    const titlebar = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--fluux-window-titlebar-height')) || 0)
    const opening = (await dialog.boundingBox())!.y
    expect(opening).toBeCloseTo((LANDSCAPE.height - titlebar) * 0.15 + titlebar, 0)
    // The composer mounts only once a recipient is chosen.
    await dialog.getByRole('button', { name: 'Team Chat' }).click()
    const composer = dialog.locator('.composer-form')
    await expect(composer).toBeVisible()
    const padding = () => composer.evaluate(element => parseFloat(getComputedStyle(element).paddingBottom))
    const base = await padding()
    await publish(page, 'bottom', BAR.bottom)
    await expect.poll(padding, { message: 'the dialog already reserves the bar' }).toBe(base)
    await publish(page, 'bottom', BAR.bottom)
    await publish(page, 'top', BAR.top)
    await expect.poll(async () => (await distances(page, dialog)).bottom).toBeGreaterThanOrEqual(BAR.bottom - 0.5)
    await expect.poll(async () => (await distances(page, dialog)).top).toBeGreaterThanOrEqual(opening)
  })
})

// Chromium only: Emulation.setSafeAreaInsetsOverride is a CDP command; WebKit cannot emulate insets.
test.describe('iPhone landscape: the image viewer', () => {
  test.use({ viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, userAgent: devices['iPhone 13'].userAgent })

  test('a tall named picture and its filename end above the home indicator', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'env() insets can only be emulated through CDP')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await bootDemo(page, '/demo.html?tutorial=false')
    await activateChat(page, EMMA)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 47, leftMax: 47, right: 47, rightMax: 47, bottom: 21, bottomMax: 21 } })
    await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 240
      canvas.height = 1600
      const context = canvas.getContext('2d')!
      context.fillStyle = '#5274a0'
      context.fillRect(0, 0, canvas.width, canvas.height)
      ;(window as unknown as DemoWindow).__demoClient.emitSDK('chat:message', {
        message: { type: 'chat', id: 'edges-iphone-tall', conversationId: 'emma@fluux.chat', stanzaId: undefined, originId: undefined,
          from: 'you@fluux.chat', body: '', isOutgoing: true, timestamp: new Date(),
          attachment: { url: canvas.toDataURL(), name: 'iphone-tall.png', mediaType: 'image/png', width: 240, height: 1600 } },
        isLiveArrival: true,
      })
    })
    await page.getByRole('img', { name: 'iphone-tall.png', exact: true }).click()
    const viewer = page.locator('[data-lightbox="image"]')
    const filename = viewer.getByText('iphone-tall.png', { exact: true })
    await expect(filename).toBeVisible()
    await expect.poll(async () => (await distances(page, filename)).bottom).toBeGreaterThanOrEqual(21 - 0.5)
    expect((await distances(page, viewer.getByRole('img', { name: 'iphone-tall.png', exact: true }))).bottom).toBeGreaterThanOrEqual(21 - 0.5)
    await cdp.detach()
  })
})
