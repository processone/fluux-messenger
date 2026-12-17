/**
 * Playwright script to generate marketing/documentation screenshots
 * from the Fluux demo mode.
 *
 * Usage:
 *   npm run screenshots
 *
 * Prerequisites:
 *   npm run build:sdk   (if not already built)
 *   npm run dev          (auto-started by Playwright if not running)
 */

import { expect, test, type Browser, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'fs'
import type { DemoClient } from '@fluux/sdk/demo'
import type { subscribeDiagnostics } from '@fluux/sdk'
import type { chatStore } from '@fluux/sdk/stores'
import { waitForActions } from './harness/messageInteraction'
import { DESIGN_ROOM, EMMA, LAUNCH_ROOM, OLIVIA } from '../apps/fluux/src/demo/showcase/constants'

const DEMO_URL = '/demo.html?tutorial=false'
const OUTPUT_DIR = 'screenshots'

// Ensure output directory exists
mkdirSync(OUTPUT_DIR, { recursive: true })

/** Wait for the demo to fully load and freeze animation state. */
async function waitForDemoReady(
  page: Page,
  colorScheme: 'dark' | 'light' = 'dark',
  url: string = DEMO_URL,
  readyText = 'Emma Wilson',
) {
  // Set color scheme BEFORE navigation so the theme resolves correctly on load
  await page.emulateMedia({ colorScheme })
  await page.goto(url)

  // Wait for sidebar navigation to render (proves React mounted)
  await page.waitForSelector('[data-nav="messages"]', { timeout: 15_000 })

  // Wait for conversation items to appear (proves stores are populated)
  await page.getByText(readyText).first().waitFor({ timeout: 10_000 })

  // Wait for images and assets to load
  await page.waitForLoadState('networkidle')

  // Stop the demo animation to prevent state changes during capture
  await page.evaluate(() => {
    const client = (window as any).__demoClient
    if (client?.stopAnimation) client.stopAnimation()
  })

  // Inject CSS tweaks for cleaner screenshots
  await page.addStyleTag({
    content: `
      /* Hide scrollbars */
      *::-webkit-scrollbar { display: none !important; }
      * { scrollbar-width: none !important; }
      /* Disable blinking caret */
      * { caret-color: transparent !important; }
      /* Disable all transitions for instant rendering */
      *, *::before, *::after {
        transition-duration: 0s !important;
        animation-duration: 0s !important;
      }
    `,
  })

  // Let everything settle after style injection
  await page.waitForTimeout(500)
}

/** Move mouse to a neutral position to avoid hover effects. */
async function clearHover(page: Page) {
  await page.mouse.move(640, 0)
}

/** Navigate to a sidebar view by clicking its icon rail button. */
async function navigateTo(page: Page, view: string) {
  await page.click(`[data-nav="${view}"]`)
  await page.waitForTimeout(800)
}

/** Select a conversation or room by clicking its name in the sidebar list. */
async function selectItem(page: Page, name: string) {
  await page.getByText(name, { exact: true }).first().click()
  await page.waitForTimeout(1000)
}

/** Take a screenshot and save to the output directory. */
async function capture(
  page: Page,
  filename: string,
  clip?: { x: number; y: number; width: number; height: number },
  options: { keepHover?: boolean } = {},
) {
  // An open menu closes when the pointer leaves it: a scene that shows one keeps the pointer where it is.
  if (!options.keepHover) await clearHover(page)
  await page.waitForTimeout(300)
  await waitForFloatingDateToFade(page)
  await page.screenshot({ path: `${OUTPUT_DIR}/${filename}.png`, type: 'png', clip })
}

/**
 * Wait out the floating date pill (`FloatingDateHeader`, 1200 ms after the last
 * scroll event).
 *
 * Opening a conversation that has unread messages scrolls to the divider rather
 * than the live edge, so the pill is still up when the capture fires and lands on
 * top of a message. Bounded: a scene where it never appears must not stall.
 */
async function waitForFloatingDateToFade(page: Page) {
  await page
    .waitForFunction(
      () => document.querySelector('[data-floating-date]')?.getAttribute('aria-hidden') !== 'false',
      undefined,
      { timeout: 3_000 }
    )
    .catch(() => {})
}

// ── Dark Mode Screenshots ──────────────────────────────────────────

test('01 — 1:1 Chat (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await capture(page, '01-chat-dark')
})

test('02 — Group Chat with Members (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Team Chat')

  // Open the occupant panel
  const membersBtn = page.locator('button[aria-label="Show members"]')
  if (await membersBtn.isVisible()) {
    await membersBtn.click()
    await page.waitForTimeout(500)
  }

  await capture(page, '02-group-chat-dark')
})

test('03 — Conversation List (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'messages')
  // Don't select any conversation — show the list prominently
  await capture(page, '03-conversation-list-dark')
})

test('3x — Conversation List Compact (dark)', async ({ page }) => {
  // Load demo with ?density=compact: demo.tsx calls setDensityMode('compact') at startup
  // (after its localStorage clear), so both the avatar size (store-driven) and the CSS
  // spacing (data-density attribute) render compact.
  await waitForDemoReady(page, 'dark', DEMO_URL + '&density=compact')
  await navigateTo(page, 'messages')
  await capture(page, '3x-conversation-list-compact-dark')
})

test('3y — Chat Compact (dark)', async ({ page }) => {
  // Compact message pane: smaller avatars (sm/32px) and tighter group spacing (8px).
  // Compare with 01-chat-dark (comfortable) to see the density difference.
  await waitForDemoReady(page, 'dark', DEMO_URL + '&density=compact')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await capture(page, '3y-chat-compact-dark')
})

test('04 — Contact Directory (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'contacts')
  // Select a contact to show the profile panel
  await selectItem(page, 'Emma Wilson')
  await capture(page, '04-contacts-dark')
})

test('05 — Poll in Room (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Team Chat')

  // Scroll to the poll card
  const poll = page.locator('[class*="poll" i]').first()
  if (await poll.isVisible()) {
    await poll.scrollIntoViewIfNeeded()
    await page.waitForTimeout(500)
  }

  await capture(page, '05-poll-dark')
})

test('06 — Code Block (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Team Chat')

  // Scroll to a code block (pre > code elements from syntax highlighting)
  const code = page.locator('pre code').first()
  if (await code.isVisible()) {
    await code.scrollIntoViewIfNeeded()
    await page.waitForTimeout(500)
  }

  await capture(page, '06-code-block-dark')
})

test('07 — Admin Server Overview (dark)', async ({ page }) => {
  await waitForDemoReady(page)

  // Vital-signs values shown on the overview cards. Defined once and re-applied
  // after the view mounts (the overview's mount fetch would otherwise overwrite
  // them with the raw DemoClient seed values).
  const SERVER_STATS = {
    registeredUsers: 1284,
    onlineUsers: 47,
    onlineRooms: 23,
    uptimeSeconds: 2001600, // 23d 4h
    version: 'ejabberd 25.07',
    vhostCount: 3,
    fetchedAt: Date.UTC(2026, 5, 20, 9, 24), // fixed → stable "updated at" time
  }

  // Ensure admin access + a stats category so the overview is reachable.
  await page.evaluate(() => {
    const adminStore = (window as any).__adminStore
    if (!adminStore) return
    const s = adminStore.getState()
    s.setIsAdmin(true)
    s.setCommands([
      { node: 'http://jabber.org/protocol/admin#get-registered-users-num', name: 'Get registered users number', category: 'stats' },
      { node: 'http://jabber.org/protocol/admin#get-online-users-num', name: 'Get online users number', category: 'stats' },
      { node: 'api-commands/stats', name: 'Stats', category: 'stats' },
    ])
  })

  await navigateTo(page, 'admin')
  // Entering the admin panel as an admin auto-lands on the Server Overview
  // (the 'stats' category) — there is no separate "Statistics" menu entry to
  // click anymore. Let the overview mount and its initial fetch settle before
  // we seed final values.
  await page.waitForTimeout(800)
  await page.evaluate((stats) => {
    const adminStore = (window as any).__adminStore
    if (adminStore) adminStore.getState().setServerStats(stats)
  }, SERVER_STATS)
  await page.waitForTimeout(400)
  await capture(page, '07-admin-dark')
})

test('08 — Settings Appearance (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'settings')
  // Navigate to the Appearance category
  await page.getByText('Appearance').first().click()
  await page.waitForTimeout(800)
  await capture(page, '08-settings-dark')
})

test('10 — Command Palette (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  // Open the command palette with Cmd+K
  await page.keyboard.press('Meta+k')
  await page.waitForTimeout(800)
  await capture(page, '10-command-palette-dark')
})

// ── Light Mode Screenshots ─────────────────────────────────────────

test('11 — 1:1 Chat (light)', async ({ page }) => {
  await waitForDemoReady(page, 'light')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await capture(page, '11-chat-light')
})

test('12 — Group Chat with Members (light)', async ({ page }) => {
  await waitForDemoReady(page, 'light')
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Team Chat')

  const membersBtn = page.locator('button[aria-label="Show members"]')
  if (await membersBtn.isVisible()) {
    await membersBtn.click()
    await page.waitForTimeout(500)
  }

  await capture(page, '12-group-chat-light')
})

// ── Theme Showcase Screenshots ────────────────────────────────────

/** Switch the active theme via the exposed themeStore. */
async function setTheme(page: Page, themeId: string) {
  await page.evaluate((id) => {
    const store = (window as any).__themeStore
    if (store) store.getState().setActiveTheme(id)
  }, themeId)
  await page.waitForTimeout(500)
}

const themeShowcase: { id: string; label: string }[] = [
  { id: 'nord', label: 'Nord' },
  { id: 'dracula', label: 'Dracula' },
  { id: 'gruvbox', label: 'Gruvbox' },
  { id: 'catppuccin-mocha', label: 'Catppuccin Mocha' },
  { id: 'rose-pine', label: 'Rosé Pine' },
]

for (const [i, theme] of themeShowcase.entries()) {
  const num = 13 + i
  test(`${num} — Chat ${theme.label} theme`, async ({ page }) => {
    await waitForDemoReady(page)
    await setTheme(page, theme.id)
    await navigateTo(page, 'messages')
    await selectItem(page, 'Emma Wilson')
    await capture(page, `${num}-chat-${theme.id}`)
  })
}

// ── i18n Screenshots ─────────────────────────────────────────────

/** Switch the UI language via the exposed i18n instance. */
async function setLanguage(page: Page, langCode: string) {
  await page.evaluate((code) => {
    const i18n = (window as any).__i18n
    if (i18n) void i18n.changeLanguage(code)
  }, langCode)
  await page.waitForTimeout(800)
}

test('19 — Chat (French)', async ({ page }) => {
  await waitForDemoReady(page)
  await setLanguage(page, 'fr')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await capture(page, '19-chat-fr')
})

test('20 — Chat (Greek)', async ({ page }) => {
  await waitForDemoReady(page)
  await setLanguage(page, 'el')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await capture(page, '20-chat-el')
})

test('21 — Chat (Arabic, RTL)', async ({ page }) => {
  await waitForDemoReady(page)
  await setLanguage(page, 'ar')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await capture(page, '21-chat-ar')
})

test('22 — Chat (Hebrew, RTL)', async ({ page }) => {
  await waitForDemoReady(page)
  await setLanguage(page, 'he')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await capture(page, '22-chat-he')
})

// ── Composite Screenshots ─────────────────────────────────────────

/**
 * Capture the 1:1 chat view and return a PNG buffer.
 *
 * Each theme runs in its own browser context: the demo persists read state across
 * reloads, so a second capture in the same context opens the conversation with the
 * read pointer already advanced and the "new messages" divider in a different place.
 */
async function captureChatBuffer(browser: Browser, colorScheme: 'dark' | 'light'): Promise<Buffer> {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await waitForDemoReady(page, colorScheme)
    await navigateTo(page, 'messages')
    await selectItem(page, 'Emma Wilson')
    await clearHover(page)
    await waitForFloatingDateToFade(page)
    return Buffer.from(await page.screenshot({ type: 'png' }))
  } finally {
    await context.close()
  }
}

test('23 — Light/Dark Composite', async ({ browser, page }) => {
  const lightBuf = await captureChatBuffer(browser, 'light')
  const darkBuf = await captureChatBuffer(browser, 'dark')

  // Composite via an in-browser canvas (no extra npm deps)
  const lightB64 = lightBuf.toString('base64')
  const darkB64 = darkBuf.toString('base64')

  const compositeB64 = await page.evaluate(
    async ({ light, dark }) => {
      const loadImg = (b64: string): Promise<HTMLImageElement> =>
        new Promise((resolve, reject) => {
          const img = new Image()
          img.onload = () => resolve(img)
          img.onerror = reject
          img.src = `data:image/png;base64,${b64}`
        })

      const [lightImg, darkImg] = await Promise.all([loadImg(light), loadImg(dark)])
      const W = lightImg.width
      const H = lightImg.height

      const canvas = document.createElement('canvas')
      canvas.width = W
      canvas.height = H
      const ctx = canvas.getContext('2d')!

      // Draw light image as the base (full canvas)
      ctx.drawImage(lightImg, 0, 0)

      // Clip a diagonal triangle for the bottom-right half, then draw dark
      ctx.save()
      ctx.beginPath()
      ctx.moveTo(W, 0)
      ctx.lineTo(W, H)
      ctx.lineTo(0, H)
      ctx.closePath()
      ctx.clip()
      ctx.drawImage(darkImg, 0, 0)
      ctx.restore()

      // Return the composited image as base64 PNG
      return canvas.toDataURL('image/png').replace('data:image/png;base64,', '')
    },
    { light: lightB64, dark: darkB64 }
  )

  writeFileSync(`${OUTPUT_DIR}/23-chat-light-dark.png`, Buffer.from(compositeB64, 'base64'))
})

// ── Feature Showcase: Encryption & Whispers ──────────────────────
// Appended after the existing 01–24 set so their numbering stays stable
// for any external references (blog posts, docs embeds).

test('25 — Encrypted Chat (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'messages')
  // Ava's thread carries OpenPGP security context on its recent messages —
  // verified / TOFU / untrusted locks plus a "could not decrypt" fallback.
  // It auto-scrolls to the latest, framing the encryption badges.
  await selectItem(page, 'Ava Martinez')
  await capture(page, '25-chat-encrypted-dark')
})

test('26 — Encryption Settings (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'settings')
  // Open the Encryption category. OpenPGP is enabled in demo, so the panel
  // shows the "ready" status plus the account fingerprint and key-management
  // actions (back up / export / rotate).
  await page.getByText('Encryption', { exact: true }).first().click()
  await page.getByRole('button', { name: /^OpenPGP/ }).click()
  // Key details are collapsed by default; open the actual disclosure before
  // waiting for the demo fingerprint instead of capturing a hidden field.
  await page.getByRole('button', { name: 'Key details', exact: true }).click()
  const fingerprintPrefix = await page.evaluate(() =>
    (window as any).__demoClient.e2ee.getPlugin('openpgp').getOwnFingerprint().slice(0, 4) as string)
  await expect(page.locator('code').filter({ hasText: fingerprintPrefix }).first()).toBeVisible()
  await page.waitForTimeout(500)
  await capture(page, '26-settings-encryption-dark')
})

test('27 — Whisper in Room (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Team Chat')
  // Scroll the private "whisper" thread (XEP-0045 §7.5) into view — it renders
  // as a bounded "Private with Emma" container near the end of the room.
  const whisper = page.getByText('Private with Emma').first()
  if (await whisper.isVisible()) {
    await whisper.scrollIntoViewIfNeeded()
    await page.waitForTimeout(500)
  }
  await capture(page, '27-whisper-dark')
})

// ── Message Identity: sender colors, own-edge, new-message divider ────────
// Captures the Aurora message-identity slice (Task 7).
// Design Review has 4 distinct senders (Olivia, Emma, Mia, own/outgoing),
// so each sender name renders in a distinct Aurora-tuned hue.
// Outgoing messages show the subtle accent left-edge (.message-own-edge).
// Note: the new-messages divider is only visible when the room has unread
// messages on entry. In demo mode (unreadCount=0) the divider is not shown;
// the scene focuses on per-sender colors and the own-message edge instead.

test('30 — Message Identity — sender colors + own-edge (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Design Review')
  // Scroll to the top of the thread so multiple distinct senders are visible
  // with their colored names, and at least one own (outgoing) message is in frame.
  await page.evaluate(() => {
    const list = document.querySelector('[data-testid="message-list"], .message-list, [class*="messageList"]')
    if (list) list.scrollTop = 0
  })
  await page.waitForTimeout(600)
  await capture(page, '30-message-identity-dark')
})

test('30b — Message Identity — sender colors + own-edge (light)', async ({ page }) => {
  await waitForDemoReady(page, 'light')
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Design Review')
  await page.evaluate(() => {
    const list = document.querySelector('[data-testid="message-list"], .message-list, [class*="messageList"]')
    if (list) list.scrollTop = 0
  })
  await page.waitForTimeout(600)
  await capture(page, '30-message-identity-light')
})

// ── Emoji Autocomplete (0.17.2) ────────────────────────────────────
// Captures the colon-triggered emoji completion popover above the composer.
// The trigger needs at least two characters after the colon (see
// MIN_EMOJI_QUERY_LENGTH in useEmojiAutocomplete), and the popover is dismissed
// by a pointerdown outside it — so type into the textarea and never click away.
//
// ":check" is deliberate: it returns exactly 5 matches, and 5 rows are the most
// that fit the popover's max-h-48 without the last one being cut mid-text. Most
// queries saturate MAX_EMOJI_MATCHES (8) and render a clipped final row, which
// reads as sloppy in the marketing crops that reuse this shot.

test('31 — Emoji autocomplete in composer (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'messages')
  // James Chen's thread is text-only. Emma Wilson's ends with an image
  // attachment that sits right above the composer, and a screenshot-inside-a-
  // screenshot is a distracting grey slab in the marketing crops of this shot.
  await selectItem(page, 'James Chen')

  const composer = page.locator('textarea').first()
  await composer.click()
  // Leading words give the popover a realistic sentence to complete, and the
  // preceding space is what lets the colon register as a shortcode trigger.
  await composer.pressSequentially("That's the last one :check", { delay: 40 })
  await page.waitForSelector('[role="listbox"] [role="option"]', { timeout: 5_000 })
  await page.waitForTimeout(400)

  await capture(page, '31-emoji-autocomplete-dark')
})

// ── Read state: unread badges + the "New messages" divider ─────────
// One frame carrying both numeric unread surfaces the release rebuilt: the
// sidebar badge on a conversation left unread, and the divider marking where
// reading stopped in the conversation being read.
//
// Mia Thompson is seeded with one unread message and her thread is text-only,
// so the divider lands above the last message with nothing else competing for
// attention. Opening her conversation clears her own badge (that is the point),
// which is why the frame needs a SECOND conversation to carry one: Emma Wilson
// keeps her seeded two.

test('32 — Unread badge + new-message divider (dark)', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'messages')
  await selectItem(page, 'Mia Thompson')
  await page.waitForSelector('[data-new-message-marker]', { timeout: 10_000 })
  await capture(page, '32-read-state-dark')
})

// Captain's 0.18.0 correction: show the new room-avatar unread count without an @ mention badge.
test.describe('Release 0.18.0 media', () => {
  // Keep the approved crop crisp when enlarged in the 2× blog hero.
  test.use({ deviceScaleFactor: 4 })

  test('33 — Release 0.18.0 room read state (dark)', async ({ page }) => {
    await waitForDemoReady(page)
    await page.evaluate(() => {
      const client = (window as any).__demoClient
      const conversations = [
        { roomJid: 'design@conference.fluux.chat', nick: 'Emma', bodies: [
          'The updated desktop screenshots are ready to review.',
          'Could you check the mobile layout too?',
          'I kept the reading column comfortable on wide windows.',
        ] },
        { roomJid: 'team@conference.fluux.chat', nick: 'Sophia', bodies: [
          'The release checklist is ready for the next review.',
          'The history view keeps our place while we catch up.',
          'Thanks everyone — let’s check the final screenshots together.',
        ] },
      ]
      client.startAnimation(conversations.flatMap(({ roomJid, nick, bodies }, room) =>
        bodies.map((body, index) => ({
          delayMs: 0, action: 'room-message', data: {
            roomJid, incrementUnread: true, incrementMentions: false,
            message: {
              type: 'groupchat', id: `release-018-${room}-${index}`,
              stanzaId: `sid-release-018-${room}-${index}`, from: `${roomJid}/${nick}`,
              nick, body, timestamp: new Date(Date.now() + index), isOutgoing: false, roomJid,
            },
          },
        }))))
    })
    await navigateTo(page, 'rooms')
    // Widen the real sidebar so room names remain readable beside the avatar count.
    const divider = await page.locator('[role="separator"]').first().boundingBox()
    if (!divider) throw new Error('Sidebar resize handle is missing')
    await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2)
    await page.mouse.down()
    await page.mouse.move(divider.x + 140, divider.y + divider.height / 2, { steps: 10 })
    await page.mouse.up()
    const design = page.locator('[data-room-jid="design@conference.fluux.chat"]')
    await selectItem(page, 'Team Chat')
    await expect(design.getByLabel('3 unread messages')).toBeVisible()
    await expect(design.getByLabel(/^Mentions:/)).toHaveCount(0)
    await expect(page.locator('[data-new-message-marker]')).toHaveText('3 new messages')
    await expect(page.getByText('Thanks everyone — let’s check the final screenshots together.', { exact: true })).toBeVisible()
    // Approved closer crop: keep the joined-room avatar count readable in the hero.
    await capture(page, 'release-0.18.0-desktop-unread', { x: 56, y: 244, width: 344, height: 268 })
  })
})

// ── Glass Theme-Variant Scenes ─────────────────────────────────────
// Captures the .fluux-glass frost effect across themes to verify that the
// glass panel tints to each theme's surface (--fluux-chat-bg via color-mix)
// rather than rendering a fixed navy background.
// Scene 10-command-palette-dark (Aurora dark) is the existing reference.
// Scenes below add Aurora light + three accent themes: gruvbox, dracula,
// rose-pine. Each opens the command palette with Cmd+K after switching theme.

test('42 — Glass Palette Aurora light', async ({ page }) => {
  await waitForDemoReady(page, 'light')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await page.keyboard.press('Meta+k')
  await page.waitForTimeout(800)
  await capture(page, '42-glass-palette-aurora-light')
})

test('42b — Glass Palette Gruvbox', async ({ page }) => {
  await waitForDemoReady(page)
  await setTheme(page, 'gruvbox')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await page.keyboard.press('Meta+k')
  await page.waitForTimeout(800)
  await capture(page, '42b-glass-palette-gruvbox')
  await setTheme(page, 'aurora')
})

test('42c — Glass Palette Dracula', async ({ page }) => {
  await waitForDemoReady(page)
  await setTheme(page, 'dracula')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await page.keyboard.press('Meta+k')
  await page.waitForTimeout(800)
  await capture(page, '42c-glass-palette-dracula')
  await setTheme(page, 'aurora')
})

test('42d — Glass Palette Rose Pine', async ({ page }) => {
  await waitForDemoReady(page)
  await setTheme(page, 'rose-pine')
  await navigateTo(page, 'messages')
  await selectItem(page, 'Emma Wilson')
  await page.keyboard.press('Meta+k')
  await page.waitForTimeout(800)
  await capture(page, '42d-glass-palette-rose-pine')
  await setTheme(page, 'aurora')
})

// ── Occupant Panel Scenes (Task 4) ───────────────────────────────────
// Captures the Aurora Occupant Panel slice across three themes + both modes
// (Aurora light, gruvbox dark, dracula dark) to verify that:
//   - occupant names and their fallback avatars share the same per-person hue
//   - presence dots are ringed with the halo
//   - section labels sit on hairlines with small-caps styling
//   - everything is readable in light, dark, and accent themes
// Uses the same room + panel-open pattern as test 02/12 (Team Chat + Show members).

async function openOccupantPanel(page: Page): Promise<void> {
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Team Chat')
  const membersBtn = page.locator('button[aria-label="Show members"]')
  if (await membersBtn.isVisible()) {
    await membersBtn.click()
    await page.waitForTimeout(500)
  }
}

test('5x — Occupant Panel Aurora light', async ({ page }) => {
  await waitForDemoReady(page, 'light')
  await openOccupantPanel(page)
  await capture(page, '5x-occupant-panel-aurora-light')
})

test('5xb — Occupant Panel Gruvbox', async ({ page }) => {
  await waitForDemoReady(page)
  await setTheme(page, 'gruvbox')
  await openOccupantPanel(page)
  await capture(page, '5xb-occupant-panel-gruvbox')
  await setTheme(page, 'aurora')
})

test('5xc — Occupant Panel Dracula', async ({ page }) => {
  await waitForDemoReady(page)
  await setTheme(page, 'dracula')
  await openOccupantPanel(page)
  await capture(page, '5xc-occupant-panel-dracula')
  await setTheme(page, 'aurora')
})

// ── Accessibility Pane Scenes (Task 3 UI) ──────────────────────────
// Captures the new Accessibility settings pane (the Transparency control), in
// Aurora dark and light. NOTE: the settings view is a full-page pane, not one
// of the .fluux-glass modals -- those (ModalShell / ConfirmDialog / the command
// palette) are covered by the palette scenes above plus the ModalShell and
// CommandPalette unit tests; demo mode has no reliable trigger to open one.
// Filenames keep the historical "glass-modal" prefix to avoid churning the
// committed PNGs.

test('43 — Glass Modal Settings Aurora dark', async ({ page }) => {
  await waitForDemoReady(page)
  await navigateTo(page, 'settings')
  // Navigate to the new Accessibility pane to show the Transparency control.
  await page.getByText('Accessibility').first().click()
  await page.waitForTimeout(800)
  await capture(page, '43-glass-modal-aurora-dark')
})

test('43b — Glass Modal Settings Aurora light', async ({ page }) => {
  await waitForDemoReady(page, 'light')
  await navigateTo(page, 'settings')
  await page.getByText('Accessibility').first().click()
  await page.waitForTimeout(800)
  await capture(page, '43b-glass-modal-aurora-light')
})

// ── Empty State Scenes ──────────────────────────────────────────────────────
// Captures the Aurora empty-state redesign: accent-mark hero + display title
// + primary action (messages empty) and the directory-contact empty.
// Four themes: Aurora dark + Aurora light + gruvbox + dracula.
// The no-conversation/messages empty is reached by navigating to messages
// without selecting any item (demo auto-selects a recent conversation;
// navigating to 'messages' deselects it and shows the hero empty state).
// The directory empty shows the contact-directory view with nothing selected.

const emptyStateThemes: { id: string | null; mode: 'dark' | 'light'; label: string }[] = [
  { id: null, mode: 'dark', label: 'aurora-dark' },
  { id: null, mode: 'light', label: 'aurora-light' },
  { id: 'gruvbox', mode: 'dark', label: 'gruvbox' },
  { id: 'dracula', mode: 'dark', label: 'dracula' },
]

for (const theme of emptyStateThemes) {
  test(`6x — Empty messages ${theme.label}`, async ({ page }) => {
    await waitForDemoReady(page, theme.mode)
    if (theme.id) {
      await setTheme(page, theme.id)
    }
    // Navigate to messages view — in demo the last-active conversation may be
    // highlighted but clicking the nav icon deselects and shows the hero empty.
    await navigateTo(page, 'messages')
    await capture(page, `6x-empty-messages-${theme.label}`)
    if (theme.id) await setTheme(page, 'aurora')
  })
}

for (const theme of emptyStateThemes) {
  test(`6x — Empty directory ${theme.label}`, async ({ page }) => {
    await waitForDemoReady(page, theme.mode)
    if (theme.id) {
      await setTheme(page, theme.id)
    }
    // Navigate to directory without selecting a contact.
    await navigateTo(page, 'contacts')
    await capture(page, `6x-empty-directory-${theme.label}`)
    if (theme.id) await setTheme(page, 'aurora')
  })
}

// ── Settings Pane Scenes (Aurora settings/admin slice) ──────────────────────
// Captures two settings panes (Notifications and Appearance) across
// Aurora dark, Aurora light, and Gruvbox. These scenes verify that the
// SettingsSection/SettingsGroup/SettingsRow/Toggle/Select primitive kit
// renders with consistent rhythm across themes.

const settingsThemes: { id: string | null; mode: 'dark' | 'light'; label: string }[] = [
  { id: null, mode: 'dark', label: 'aurora-dark' },
  { id: null, mode: 'light', label: 'aurora-light' },
  { id: 'gruvbox', mode: 'dark', label: 'gruvbox' },
]

for (const theme of settingsThemes) {
  test(`7x — Settings Notifications ${theme.label}`, async ({ page }) => {
    await waitForDemoReady(page, theme.mode)
    if (theme.id) await setTheme(page, theme.id)
    await navigateTo(page, 'settings')
    await page.getByText('Notifications', { exact: true }).first().click()
    await page.waitForTimeout(800)
    await capture(page, `7x-settings-notifications-${theme.label}`)
    if (theme.id) await setTheme(page, 'aurora')
  })
}

for (const theme of settingsThemes) {
  test(`7x — Settings Appearance ${theme.label}`, async ({ page }) => {
    await waitForDemoReady(page, theme.mode)
    if (theme.id) await setTheme(page, theme.id)
    await navigateTo(page, 'settings')
    await page.getByText('Appearance', { exact: true }).first().click()
    await page.waitForTimeout(800)
    await capture(page, `7x-settings-appearance-${theme.label}`)
    if (theme.id) await setTheme(page, 'aurora')
  })
}

// ── Admin Breadcrumb Scene (Administration > Users > user detail) ────────────
// Opens the admin panel as admin, navigates to the Users category, seeds a
// user list so the list renders, then sets pendingSelectedUserJid to drive the
// AdminView effect that selects a user and shows the three-level breadcrumb:
//   Administration > Users > emma@domain
// Captured in Aurora dark, Aurora light, and Gruvbox.

async function openAdminUserBreadcrumb(page: Page): Promise<void> {
  // Demo mode already seeds isAdmin + full command list at startup.
  // Navigate to admin — view bootstraps on the overview (stats category).
  // The breadcrumb at this level shows: Administration (one crumb, overview).
  await navigateTo(page, 'admin')
  await page.waitForTimeout(800)

  // Click the "Users" sidebar button to switch to the users category.
  // AdminDashboard renders a button with the text 'Users' (from t('admin.categories.users')).
  // After clicking, AdminView fetches the user list via the DemoClient.
  const usersBtn = page.getByRole('button', { name: /^Users/i }).first()
  if (await usersBtn.isVisible()) {
    await usersBtn.click()
    // Wait for user list to load (DemoClient responds to #get-registered-users-list).
    await page.waitForTimeout(1500)
  }

  // The breadcrumb now shows: Administration > Users (two crumbs with clickable home).
  // Try clicking the first user row to reach the three-level breadcrumb:
  //   Administration > Users > emma@fluux.chat
  const firstUserBtn = page.locator('button').filter({ hasText: '@fluux.chat' }).first()
  if (await firstUserBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await firstUserBtn.click()
    await page.waitForTimeout(600)
  }
}

for (const theme of settingsThemes) {
  test(`7x — Admin Breadcrumb ${theme.label}`, async ({ page }) => {
    await waitForDemoReady(page, theme.mode)
    if (theme.id) await setTheme(page, theme.id)
    await openAdminUserBreadcrumb(page)
    await capture(page, `7x-admin-breadcrumb-${theme.label}`)
    if (theme.id) await setTheme(page, 'aurora')
  })
}

// ── Login Screen Scenes (Aurora auth/login slice) ────────────────────────────
// The demo auto-connects and bypasses LoginScreen. Instead we load the production
// entry (index.html) with a fresh context (no stored session) so the app starts
// in status='disconnected' and renders LoginScreen naturally.
// Theme is set via localStorage before navigation (ThemeProvider reads 'fluux-theme-store'
// on init), so the correct palette is active on first render.

async function waitForLoginReady(
  page: Page,
  themeId: string = 'fluux',
  colorScheme: 'dark' | 'light' = 'dark',
): Promise<void> {
  await page.emulateMedia({ colorScheme })
  // Seed the theme in localStorage before the page loads so ThemeProvider picks it up.
  await page.addInitScript((id) => {
    localStorage.setItem('fluux-theme-store', JSON.stringify({ activeThemeId: id }))
  }, themeId)
  await page.goto('/')
  // LoginScreen renders a form with name="login" and an input#jid field.
  await page.waitForSelector('input#jid', { timeout: 15_000 })
  // Freeze transitions and hide scrollbars for crisp capture.
  await page.addStyleTag({
    content: `
      *::-webkit-scrollbar { display: none !important; }
      * { scrollbar-width: none !important; caret-color: transparent !important; }
      *, *::before, *::after {
        transition-duration: 0s !important;
        animation-duration: 0s !important;
      }
    `,
  })
  await page.waitForTimeout(500)
}

const loginThemes: { themeId: string; colorScheme: 'dark' | 'light'; label: string }[] = [
  { themeId: 'fluux', colorScheme: 'dark', label: 'aurora-dark' },
  { themeId: 'fluux', colorScheme: 'light', label: 'aurora-light' },
  { themeId: 'gruvbox', colorScheme: 'dark', label: 'gruvbox' },
]

for (const entry of loginThemes) {
  test(`8x — Login screen ${entry.label}`, async ({ page }) => {
    await waitForLoginReady(page, entry.themeId, entry.colorScheme)
    await clearHover(page)
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${OUTPUT_DIR}/8x-login-${entry.label}.png`, type: 'png' })
  })
}

// ── Showcase Scenes (README and marketing) ─────────────────────────
// Captured from the curated `?scene=showcase` data rather than the test fixture,
// at 2× so they stay sharp when the README scales them down on a retina screen.

const SHOWCASE_URL = '/demo.html?scene=showcase'
const SHOWCASE_DIR = `${OUTPUT_DIR}/showcase`

async function openShowcase(page: Page, colorScheme: 'dark' | 'light' = 'dark') {
  await waitForDemoReady(page, colorScheme, SHOWCASE_URL, 'Emma Ward')
}

/** The Saved list with its "Venue confirmed" entry selected and shown in its conversation. */
async function openSavedVenue(page: Page) {
  await openShowcase(page)
  await navigateTo(page, 'saved')
  await expect(page.getByTestId('saved-row')).toHaveCount(5)
  await page.getByTestId('saved-row').filter({ hasText: 'Venue confirmed' }).click()
  await expect(page.getByRole('button', { name: 'Go to message', exact: true })).toBeVisible()
  const preview = page.getByTestId('saved-preview')
  await expect(preview.locator('[data-message-id="showcase-emma-1"].message-highlight-persistent')).toBeInViewport()
  await expect(preview.getByText('Could we have the poster ready by tomorrow?')).toBeInViewport()
}

/** Search "poster", narrowed to images with the Filters panel, with the matching message previewed. */
async function searchPosterImages(page: Page) {
  await openShowcase(page)
  await navigateTo(page, 'search')
  const input = page.getByRole('combobox')
  await input.fill('poster')
  // By message id: each row also quotes its neighbours, so row text names both messages.
  const textOnlyHit = page.locator('[data-search-result-id$="showcase-emma-2"]')
  const posterHit = page.locator('[data-search-result-id$="showcase-emma-4"]')
  await expect(textOnlyHit).toBeVisible()
  await expect(posterHit).toBeVisible()
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const filters = page.getByRole('dialog', { name: 'Filters' })
  await filters.getByRole('checkbox', { name: 'Images', exact: true }).check()
  await filters.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Remove With an image' })).toBeVisible()
  await expect(textOnlyHit).toHaveCount(0)
  await posterHit.click()
  await expect(page.getByText('You are viewing a search result preview')).toBeVisible()
  await expect(input).toHaveValue('poster')
  const poster = page.locator('[data-message-id="showcase-emma-4"].message-highlight-persistent img[alt="launch-night-poster.jpg"]')
  await expect(poster).toBeInViewport({ ratio: 1 })
  await expect(poster).not.toHaveJSProperty('naturalWidth', 0)
}

/**
 * Forward Launch Crew's livestream update from the app, then deliver that same stanza back as a
 * message from Olivia: the demo transport drops what it is given to send, so nobody else can send it.
 */
async function receiveForward(page: Page) {
  type Scope = Window & {
    __demoClient: DemoClient
    __chatStore: typeof chatStore
    __fluuxDiagnostics: typeof subscribeDiagnostics
    __forward?: { attrs: Record<string, string> }
  }
  await openShowcase(page)
  await page.evaluate(() => {
    const scope = window as unknown as Scope
    scope.__fluuxDiagnostics(event => {
      if (event.kind !== 'application-stanza-out') return
      if (event.stanza.name === 'message' && event.stanza.getChild('forwarded', 'urn:xmpp:forward:0')) scope.__forward = event.stanza
    })
  })
  await navigateTo(page, 'rooms')
  await selectItem(page, 'Launch Crew')
  const original = page.locator('[data-message-id="showcase-launch-3"][data-message-body]')
  await original.scrollIntoViewIfNeeded()
  await original.hover()
  await waitForActions(page, 'showcase-launch-3')
  await original.getByRole('button', { name: 'Forward message', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Forward message', exact: true })
  await picker.getByLabel('Chat or room').fill('Olivia')
  await picker.getByLabel('Chat or room').press('Enter')
  await picker.getByRole('textbox', { name: /comment/i }).fill('Good news for Thursday: Liam has the stream covered 🎥')
  await picker.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(picker).toBeHidden()
  await expect.poll(() => page.evaluate(() => (window as unknown as Scope).__forward?.attrs.to)).toBe(OLIVIA)

  await navigateTo(page, 'messages')
  await selectItem(page, 'Olivia Park')
  await page.evaluate(peer => {
    const scope = window as unknown as Scope
    const stanza = scope.__forward
    if (!stanza) throw new Error('The app sent no forward')
    // The outgoing copy leaves the thread, so the frame is what a recipient sees.
    scope.__chatStore.getState().removeMessage(peer, stanza.attrs.id)
    Object.assign(stanza.attrs, { from: `${peer}/phone`, to: 'you@fluux.chat/demo', id: 'showcase-forward' })
    ;(scope.__demoClient.messages as unknown as { handle(stanza: unknown): void }).handle(stanza)
  }, OLIVIA)

  const row = page.locator('[data-message-id="showcase-forward"][data-message-body]')
  await expect(row).toContainText('Good news for Thursday: Liam has the stream covered')
  await expect(page.locator('[data-forwarded-copy]')).toHaveCount(1)
  const card = row.locator('[data-forwarded-copy]')
  await expect(card).toContainText('Liam')
  await expect(card).toContainText('Launch Crew')
  await expect(card).toContainText('Livestream is ready, and the backup stream too')
  await expect(card.locator('[data-forward-differs]')).toHaveCount(0)
  return card
}

test.describe('Showcase', () => {
  test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })

  test.beforeAll(() => mkdirSync(SHOWCASE_DIR, { recursive: true }))

  test.beforeEach(async ({ page }) => {
    // The sidebar width is a user preference the demo does not reset. At the
    // default 288px most "first last" names truncate next to a timestamp.
    await page.addInitScript(() => localStorage.setItem('sidebar-width', '340'))
  })

  test('showcase — 1:1 chat (dark)', async ({ page }) => {
    await openShowcase(page)
    await selectItem(page, 'Emma Ward')
    await capture(page, 'showcase/01-chat-dark')
  })

  test('showcase — 1:1 chat (light)', async ({ page }) => {
    await openShowcase(page, 'light')
    await selectItem(page, 'Emma Ward')
    await capture(page, 'showcase/02-chat-light')
  })

  test('showcase — encrypted chat (dark)', async ({ page }) => {
    await openShowcase(page)
    await selectItem(page, 'Ava Reyes')
    await capture(page, 'showcase/03-encrypted-dark')
  })

  for (const colorScheme of ['dark', 'light'] as const) {
    test(`showcase — room with members (${colorScheme})`, async ({ page }) => {
      await openShowcase(page, colorScheme)
      await navigateTo(page, 'rooms')
      await selectItem(page, 'Launch Crew')
      await page.locator('button[aria-label="Show members"]').click()
      await page.waitForTimeout(500)
      await capture(page, `showcase/04-room-${colorScheme}`)
    })
  }

  test('showcase — command palette (dark)', async ({ page }) => {
    await openShowcase(page)
    await selectItem(page, 'Emma Ward')
    await page.keyboard.press('Meta+k')
    await page.waitForTimeout(800)
    await capture(page, 'showcase/05-command-palette-dark')
  })

  test('showcase — saved messages (dark)', async ({ page }) => {
    await openSavedVenue(page)
    await capture(page, 'showcase/06-saved-dark')
  })

  test('showcase — search (dark)', async ({ page }) => {
    await searchPosterImages(page)
    await capture(page, 'showcase/07-search-dark')
  })

  test('showcase — received forward (dark)', async ({ page }) => {
    const card = await receiveForward(page)
    await capture(page, 'showcase/08-forward-dark')

    // The card in the picture opens the seeded original, in a room the recipient has joined.
    await card.getByText('Launch Crew').click()
    await expect(page.getByRole('button', { name: 'Show room info: Launch Crew' })).toBeVisible()
    await expect(page.locator('[data-message-id="showcase-launch-3"].message-highlight')).toBeInViewport()
    expect(new URL(page.url()).hash).toContain(encodeURIComponent(LAUNCH_ROOM))
  })

  test('showcase — pinned conversations on desktop', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 620 })
    await openShowcase(page)
    const pins = page.getByRole('group', { name: 'Pinned conversations' })
    await expect(pins.locator(`[data-pin-jid="${EMMA}"]`)).toHaveText('Emma Ward')
    const roomPin = pins.locator(`[data-pin-jid="${DESIGN_ROOM}"]`)
    await roomPin.click()
    await expect(roomPin).toHaveAttribute('aria-current', 'true')
    await expect(page.getByRole('button', { name: 'Show room info: Design Studio' })).toBeVisible()
    const roomRow = page.locator(`[data-room-jid="${DESIGN_ROOM}"]`)
    await expect(roomRow.getByRole('img', { name: 'Pinned', exact: true })).toBeVisible()
    await capture(page, 'showcase/09-pinned-desktop-dark')
  })

  test('showcase — pinned rooms on phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await openShowcase(page)
    await navigateTo(page, 'rooms')
    const roomRows = page.locator('[data-room-jid]')
    await expect(roomRows.first()).toHaveAttribute('data-room-jid', DESIGN_ROOM)
    await expect(roomRows.first().getByRole('img', { name: 'Pinned', exact: true })).toBeVisible()
    await capture(page, 'showcase/09-pinned-phone-dark')
  })
})

// ── Saved messages and search (overview set) ───────────────────────
// The showcase data opens with five saved messages (apps/fluux/src/demo/showcase/saved.ts)
// and a poster thread to search; captured at the overview set's default size.
test.describe('Saved messages and find', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('sidebar-width', '340'))
  })

  test('09 — Search (dark)', async ({ page }) => {
    await searchPosterImages(page)
    await capture(page, '09-search-dark')
  })

  test('34 — Saved messages (dark)', async ({ page }) => {
    await openSavedVenue(page)
    await capture(page, '34-saved-dark')
  })

  test('35 — Save a message from the More menu (dark)', async ({ page }) => {
    await openShowcase(page)
    await selectItem(page, 'Emma Ward')
    const row = page.locator('[data-message-id="showcase-emma-4"][data-message-body]')
    await row.scrollIntoViewIfNeeded()
    await row.hover()
    await row.getByRole('button', { name: 'More options', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Save message', exact: true })).toBeVisible()
    await capture(page, '35-save-message-dark', undefined, { keepHover: true })
  })

  test('36 — Find in conversation (dark)', async ({ page }) => {
    await openShowcase(page)
    await selectItem(page, 'Emma Ward')
    await page.keyboard.press('ControlOrMeta+f')
    await page.keyboard.type('poster')
    await expect(page.getByText('2/2', { exact: true })).toBeVisible()
    await capture(page, '36-find-in-conversation-dark')
  })
})
