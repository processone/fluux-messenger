import { expect, test, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { setupInteraction, TARGET, waitForActions } from './harness/messageInteraction'
import { activateChat } from './harness/scrollHarness'

const eyes = '👀'
const editor = (page: Page) => page.locator('textarea.message-input')
const picker = (page: Page) => page.locator('em-emoji-picker')
const search = (page: Page) => picker(page).locator('input[type="search"]')
const result = (page: Page, emoji = eyes) => picker(page).getByRole('button', { name: emoji, exact: true })
const frenchPack = /\/emoji-search-fr[^/]*\.json$/
const conversation = '#/messages/emma%40fluux.chat'

async function bootFrenchDemo(page: Page) {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'fr'))
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate((hash) => {
    const demo = window as unknown as { __demoClient: { stopAnimation(): void } }
    demo.__demoClient.stopAnimation()
    location.hash = hash
  }, conversation)
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr')
  await expect(editor(page)).toBeVisible()
}

async function openComposerPicker(page: Page) {
  await editor(page).click()
  await page.locator('[class~="[grid-area:emoji]"] > button').click()
  await expect(search(page)).toBeVisible()
}

async function selectLanguage(page: Page, locale: string) {
  await page.evaluate(() => { location.hash = '#/settings/language' })
  await page.locator('#language-select').selectOption(locale)
  await expect(page.locator('html')).toHaveAttribute('lang', locale)
}

function composingKey(input: Locator, key: string) {
  return input.evaluate((element, key) => element.dispatchEvent(new KeyboardEvent('keydown', {
    key, isComposing: true, bubbles: true, composed: true, cancelable: true,
  })), key)
}

async function holdFrenchPack(page: Page) {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(frenchPack, async route => {
    await held
    await route.continue()
  })
  return release
}

// The approved picker-only change keeps English and typed shortcuts while adding the app language.
test('loads only the selected pack and keeps a keyboard selection while it arrives', async ({ page }) => {
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/\/emoji-search-.*\.json$/.test(path)) requests.push(path)
  })
  const release = await holdFrenchPack(page)
  const speechBubble = '🗨️'
  try {
    await bootFrenchDemo(page)
    expect(requests).toEqual([])
    await openComposerPicker(page)
    await expect(search(page)).toHaveAttribute('placeholder', 'Rechercher')
    await search(page).fill('eyes')
    await expect(result(page)).toHaveAttribute('aria-posinset', '1')
    await search(page).fill('chat')
    await expect(result(page, speechBubble)).toHaveAttribute('aria-posinset', '2')
    await search(page).press('ArrowRight')
    await expect(result(page, speechBubble)).toHaveAttribute('aria-selected', 'true')
    expect(requests).toEqual([expect.stringMatching(frenchPack)])
  } finally {
    release()
  }
  await expect(result(page, '🐈')).toHaveAttribute('aria-posinset', '1')
  await expect(result(page, speechBubble)).toHaveAttribute('aria-selected', 'true')
  await search(page).press('Enter')
  await expect(editor(page)).toHaveValue(speechBubble)

  await editor(page).fill('')
  await openComposerPicker(page)
  await search(page).fill('yeux')
  await expect(result(page)).toHaveCount(1)
  await expect(result(page)).toHaveAttribute('aria-posinset', '1')
  await search(page).press('Enter')
  await expect(editor(page)).toHaveValue(eyes)

  await editor(page).fill(':eyes')
  await expect(page.getByRole('option', { name: /:eyes:/ })).toBeVisible()
  await editor(page).fill(':yeux')
  await editor(page).press(':')
  await expect(editor(page)).toHaveValue(':yeux:')
  await editor(page).fill(':eyes')
  await editor(page).press(':')
  await expect(editor(page)).toHaveValue(eyes)

  for (const [locale, placeholder, term] of [['en', 'Search', 'eyes'], ['ar', 'البحث', 'عينان'], ['zh-CN', '搜索', '双眼']]) {
    await selectLanguage(page, locale)
    await page.evaluate((hash) => { location.hash = hash }, conversation)
    await editor(page).fill('')
    await openComposerPicker(page)
    await expect(search(page)).toHaveAttribute('placeholder', placeholder)
    await search(page).fill(term)
    await expect(result(page)).toHaveAttribute('aria-posinset', '1')
    if (locale === 'en') {
      await search(page).fill('yeux')
      await expect(picker(page).getByText('Search Results', { exact: true })).toBeVisible()
      await expect(result(page)).toHaveCount(0)
    }
    if (locale === 'zh-CN') {
      expect(await composingKey(search(page), 'Enter')).toBe(true)
      await expect(search(page)).toHaveValue(term)
      await expect(editor(page)).toHaveValue('')
      await search(page).press('Enter')
      await expect(editor(page)).toHaveValue(eyes)
      continue
    }
    await search(page).press('Escape')
    await expect(search(page)).toHaveValue('')
    await search(page).press('Escape')
    await expect(search(page)).not.toBeFocused()
    await page.keyboard.press('Escape')
    await expect(picker(page)).toHaveCount(0)
  }

  await selectLanguage(page, 'fr')
  await page.evaluate(() => { location.hash = '#/rooms/team%40conference.fluux.chat' })
  await page.getByRole('button', { name: 'Joindre un fichier', exact: true }).click()
  await page.getByRole('button', { name: 'Créer un sondage', exact: true }).click()
  const option = page.getByTitle("Cliquez pour changer l'emoji", { exact: true }).last()
  await option.click()
  await search(page).fill('yeux')
  await result(page).click()
  await expect(option).toHaveText(eyes)
})

// Approved ranking decision: English prefixes must not crowd out exact French keywords.
test('shows the exact French keyword matches for cou first', async ({ page }) => {
  await bootFrenchDemo(page)
  await openComposerPicker(page)
  await search(page).fill('cou')
  for (const emoji of ['🦒', '🧣']) {
    await expect(result(page, emoji)).toHaveAttribute('aria-posinset', /^[12]$/)
  }
})

const completion = (page: Page) => page.locator('[role="listbox"][id$="-emoji-autocomplete"]')
const completionOption = (page: Page, shortcode: string) =>
  completion(page).getByRole('option').filter({ hasText: `:${shortcode}:` })

// Composer completion uses the same packs in the app language, and English shortcodes keep working.
test('completes French and Russian names in the composer and keeps English shortcodes', async ({ page }) => {
  const requests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/\/emoji-search-.*\.json$/.test(path)) requests.push(path)
  })
  await bootFrenchDemo(page)
  await editor(page).click()
  await editor(page).pressSequentially('Super')
  expect(requests).toEqual([])
  await editor(page).pressSequentially(' :yeux')
  await expect(completion(page).getByRole('option').first()).toHaveText(/:eyes:\s*yeux$/)
  expect(requests).toEqual([expect.stringMatching(frenchPack)])
  await editor(page).press('Enter')
  await expect(editor(page)).toHaveValue('Super 👀')

  await editor(page).fill(':singe')
  await expect(completion(page).getByRole('option').first()).toHaveText(/:monkey:\s*singe$/)
  await editor(page).fill(':heart')
  await expect(completion(page).getByRole('option').first()).toHaveText(/:heart:\s*cœur rouge$/)
  await editor(page).press(':')
  await expect(editor(page)).toHaveValue('❤️')

  await selectLanguage(page, 'ru')
  await page.evaluate((hash) => { location.hash = hash }, conversation)
  await editor(page).fill(':глаза')
  await expect(completion(page).getByRole('option').first()).toHaveText(/:eyes:\s*глаза$/)
  await editor(page).fill(':Улыб')
  await completionOption(page, 'grinning').filter({ hasText: /широко улыбается$/ }).click()
  await expect(editor(page)).toHaveValue('😀')
  expect(requests).toEqual([expect.stringMatching(frenchPack), expect.stringMatching(/\/emoji-search-ru[^/]*\.json$/)])

  await selectLanguage(page, 'en')
  await page.evaluate((hash) => { location.hash = hash }, conversation)
  await editor(page).fill(':heart')
  await expect(completion(page).getByRole('option').first()).toHaveText(/:heart:\s*Red Heart$/)
  await editor(page).fill(':yeux')
  await expect(completion(page)).toHaveCount(0)
})

// A long French name wraps in a narrow composer instead of being cut off.
test('shows a long French suggestion name whole in a narrow composer', async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 714 })
  await bootFrenchDemo(page)
  await editor(page).fill(':heart')
  const name = completionOption(page, 'heart_eyes').getByText('visage souriant avec yeux en forme de cœur', { exact: true })
  await expect(name).toBeVisible()
  expect(await name.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0)
})

test('keeps the highlighted completion when the French pack arrives', async ({ page }) => {
  const release = await holdFrenchPack(page)
  try {
    await bootFrenchDemo(page)
    await editor(page).fill(':wow')
    await expect(completion(page).getByRole('option')).toHaveCount(3)
    await editor(page).press('ArrowDown')
    await expect(completionOption(page, 'grey_exclamation')).toHaveAttribute('aria-selected', 'true')
  } finally {
    release()
  }
  await expect(completion(page).getByRole('option').first()).toHaveText(/:star-struck:/)
  await expect(completionOption(page, 'grey_exclamation')).toHaveAttribute('aria-selected', 'true')
  await editor(page).press('Enter')
  await expect(editor(page)).toHaveValue('❕')
})

test('ignores a French download that completes after switching to English', async ({ page }) => {
  const release = await holdFrenchPack(page)
  try {
    await bootFrenchDemo(page)
    const request = page.waitForRequest(frenchPack)
    await openComposerPicker(page)
    await request
    await selectLanguage(page, 'en')
    await page.evaluate((hash) => { location.hash = hash }, conversation)
    await openComposerPicker(page)
    await expect(search(page)).toHaveAttribute('placeholder', 'Search')
    const response = page.waitForResponse(frenchPack)
    release()
    expect(await (await response).finished()).toBeNull()
    await search(page).fill('yeux')
    await expect(picker(page).getByText('Search Results', { exact: true })).toBeVisible()
    await expect(result(page)).toHaveCount(0)
  } finally {
    release()
  }
})

// Picker review: reaction overlays must not consume input-method navigation or cancellation.
test('leaves composing keys to the input method in both desktop reaction pickers', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'fr'))
  const { row, body, list } = await setupInteraction(page, 'chat')
  const content = body.locator('[data-msg-text]')
  await content.hover()
  await waitForActions(page)
  const reaction = row.getByRole('button', { name: 'Plus de réactions', exact: true })
  await reaction.click()
  await expect(list).toHaveAttribute('data-message-interaction', TARGET)
  await expect(row.locator('[data-message-panel="reactions"]')).toBeVisible()
  await expect.poll(() => picker(page).evaluate(el => (el as HTMLElement).style.maxHeight)).toMatch(/px$/)
  await search(page).fill('yeux')
  await expect(result(page)).toBeVisible()
  for (const key of ['Home', 'End', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown']) {
    expect(await composingKey(search(page), key), key).toBe(true)
  }
  await search(page).press('Home')
  expect(await search(page).evaluate(el => (el as HTMLInputElement).selectionStart)).toBe(0)
  await reaction.click()
  await expect(picker(page)).toHaveCount(0)

  await content.click({ button: 'right' })
  const menu = page.getByRole('menu', { name: "Plus d'options" })
  await menu.getByRole('button', { name: 'Plus de réactions', exact: true }).click()
  await search(page).fill('yeux')
  await expect(result(page)).toBeVisible()
  expect(await composingKey(search(page), 'Escape')).toBe(true)
  await expect(menu).toBeVisible()
  await expect(search(page)).toHaveValue('yeux')
  await search(page).press('Escape')
  await expect(menu).toBeHidden()
})

// FLM-2027: the emoji grid, not the held conversation, owns wheel input over the picker.
for (const entry of ['toolbar', 'right-click'] as const) {
  const edge = entry === 'toolbar' ? 'top of the emoji grid' : 'clipped end of the emoji grid'
  for (const target of ['emoji grid', edge, 'conversation'] as const) {
    test(`${entry}: wheel over the ${target} stays on that surface`, async ({ page }) => {
      const short = target === 'clipped end of the emoji grid'
      await page.setViewportSize({ width: 1000, height: short ? 390 : 700 })
      await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
      await bootDemo(page, '/demo.html?tutorial=false&scene=showcase')
      await page.evaluate(() => (window as unknown as { __demoClient: { stopAnimation(): void } }).__demoClient.stopAnimation())
      await activateChat(page, 'emma@fluux.chat')
      const message = page.locator('[data-message-body="That looks gorgeous. Sending it to the printer right now"]')
      const text = message.locator('[data-msg-text]')
      const more = { name: 'More reactions', exact: true } as const
      if (entry === 'toolbar') {
        await text.hover()
        await message.getByRole('button', more).click()
      } else {
        await text.click({ button: 'right' })
        await page.getByRole('menu', { name: 'More options' }).getByRole('button', more).click()
      }

      const host = picker(page)
      const grid = host.locator('.scroll')
      const list = page.locator('[data-message-list]')
      const menu = page.getByRole('menu', { name: 'More options' })
      const clippedBottom = () => grid.evaluate(el => {
        const scrollbox = (el.getRootNode() as ShadowRoot).host.closest('[role="menu"]')!
        return el.getBoundingClientRect().bottom - scrollbox.getBoundingClientRect().bottom
      })
      await expect(grid).toBeVisible()
      if (short) {
        // Start at the end of the catalog, with its bottom still clipped by the outer menu.
        await grid.evaluate(el => { el.scrollTop = el.scrollHeight })
        await expect.poll(clippedBottom).toBeGreaterThan(1)
      }
      const point = await grid.evaluate((element, target) => {
        const root = element.getRootNode() as ShadowRoot
        const surface = target === 'conversation' ? document.querySelector('[data-message-list]')! : element
        const rect = surface.getBoundingClientRect()
        for (const row of [0.5, 0.35, 0.65]) for (const column of [0.5, 0.2, 0.8]) {
          const x = Math.round(rect.left + rect.width * column)
          const y = Math.round(rect.top + rect.height * row)
          const hit = document.elementFromPoint(x, y)
          if (target === 'conversation' ? hit !== root.host && surface.contains(hit) && !hit?.closest('[data-message-panel]')
            : hit === root.host && element.contains(root.elementFromPoint(x, y))) return { x, y }
        }
        throw new Error(`No visible wheel target in the ${target}`)
      }, target)
      await page.mouse.move(point.x, point.y)
      await expect(host).toBeVisible()
      const before = await list.evaluate(el => el.scrollTop)
      if (target === 'emoji grid') {
        const gridBefore = await grid.evaluate(el => el.scrollTop)
        expect(await grid.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(gridBefore)
        await page.mouse.wheel(0, 240)
        await expect.poll(() => page.evaluate((top) => {
          const grid = document.querySelector('em-emoji-picker')?.shadowRoot?.querySelector('.scroll')
          return !grid ? 'dismissed' : grid.scrollTop > top ? 'scrolled' : 'unchanged'
        }, gridBefore), { message: 'A wheel inside the grid must scroll it without dismissing the picker' }).toBe('scrolled')
        await expect(host).toBeVisible()
        expect(await list.evaluate(el => el.scrollTop)).toBe(before)
      } else if (target === 'top of the emoji grid') {
        expect(before).toBeGreaterThan(0)
        expect(await grid.evaluate(el => el.scrollTop)).toBe(0)
        const settledWheel = await page.evaluateHandle(() => ({
          received: new Promise<boolean>(resolve => document.addEventListener('wheel', (event) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(event.isTrusted)))
          }, { capture: true, once: true, passive: true })),
        }))
        await page.mouse.wheel(0, -160)
        expect(await settledWheel.evaluate(wheel => wheel.received)).toBe(true)
        await expect(host).toBeVisible()
        expect(await list.evaluate(el => el.scrollTop)).toBe(before)
      } else if (short) {
        const menuBefore = await menu.evaluate(el => el.scrollTop)
        await page.mouse.wheel(0, 160)
        await expect.poll(() => menu.evaluate(el => el.scrollTop)).toBeGreaterThan(menuBefore)
        await expect.poll(clippedBottom).toBeLessThanOrEqual(1)
        await expect(host).toBeVisible()
        expect(await list.evaluate(el => el.scrollTop)).toBe(before)
      } else {
        expect(before).toBeGreaterThan(0)
        await page.mouse.wheel(0, -160)
        await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeLessThan(before)
        await expect(host).toHaveCount(0)
      }
    })
  }
}

test.describe('touch reactions', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 700 } })

  test('selects a localized reaction without focusing search when the picker opens', async ({ page }) => {
    await bootFrenchDemo(page)
    const message = page.locator('[data-message-body][data-message-id]').last()
    const content = message.locator('[data-msg-chrome]')
    await expect(content).toBeVisible()
    await expect(message.locator('[data-reaction-emoji="👀"]')).toHaveCount(0)
    await content.dispatchEvent('touchstart')
    const menu = page.getByRole('dialog', { name: "Plus d'options" })
    await expect(menu).toBeVisible()
    await content.dispatchEvent('touchend')
    await menu.getByRole('button', { name: 'Plus de réactions' }).tap()
    await expect(search(page)).toBeVisible()
    await expect(search(page)).not.toBeFocused()
    await search(page).fill('yeux')
    await result(page).tap()
    await expect(menu).toBeHidden()
    await expect(message.locator('[data-reaction-emoji="👀"]')).toBeVisible()
  })
})
