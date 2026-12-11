import { expect, test, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'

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
      const committed = await search(page).evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', isComposing: true, bubbles: true, composed: true, cancelable: true,
      })))
      expect(committed).toBe(true)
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
