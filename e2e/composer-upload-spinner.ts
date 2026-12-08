import { test, expect, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

/** Send an attachment whose PUT reports 40 % and never finishes. */
async function holdAnUpload(page: Page) {
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => {
    const w = window as any
    w.__demoClient.stopAnimation()
    w.__demoClient.messages.sendChatState = async () => {}
    w.__demoClient.server.requestUploadSlot = async () => ({
      putUrl: 'https://upload.fluux.chat/notes.txt', getUrl: 'https://upload.fluux.chat/notes.txt', headers: {},
    })
    // The PUT reports 40 % and never finishes: the fill only exists above 0 %, and must hold while it is read.
    XMLHttpRequest.prototype.send = function () {
      this.upload.onprogress?.call(this, { lengthComputable: true, loaded: 40, total: 100 } as ProgressEvent)
    }
    XMLHttpRequest.prototype.abort = () => { w.__uploadAborted = true }
    w.__connectionStore.getState().setHttpUploadService({ jid: 'upload.fluux.chat', maxFileSize: 10_000_000 })
  })
  await activateChat(page, 'emma@fluux.chat')
  await page.locator('.composer-actions input[type="file"]').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes'),
  })
  const input = page.getByPlaceholder('Message Emma Wilson', { exact: true })
  await input.fill('Meeting notes')
  await input.press('Enter')
}

// Intent: issue #2195, the upload ring is not animated; an animated icon costs processor time for the whole upload.
test('the upload indicator stays still while an attachment uploads', async ({ page }) => {
  // Reduced motion collapses animations, which would hide a returning spin.
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await holdAnUpload(page)

  const icon = page.locator('.composer-actions [data-testid="upload-ring"]')
  await expect(icon).toBeVisible()
  await expect(icon.getByTestId('upload-ring-fill')).toHaveAttribute('stroke-dasharray', '40 100')
  expect(await icon.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0)
})

// Intent: a held upload can be cancelled; nothing is sent and the draft and file stay.
test('Cancel upload stops a held upload and keeps the draft', async ({ page }) => {
  await holdAnUpload(page)
  const input = page.getByPlaceholder('Message Emma Wilson', { exact: true })

  await page.getByRole('button', { name: 'Cancel upload' }).click()

  await expect(page.locator('[data-testid="upload-ring"]')).toHaveCount(0)
  await expect(input).toHaveValue('Meeting notes')
  await expect(page.getByRole('button', { name: 'Remove attachment' })).toBeVisible()
  expect(await page.evaluate(() => (window as any).__uploadAborted)).toBe(true)
})

