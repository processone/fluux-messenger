import { test, expect } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

// Intent: issue #2195, the upload ring is not animated; an animated icon costs processor time for the whole upload.
test('the upload indicator stays still while an attachment uploads', async ({ page }) => {
  // Reduced motion collapses animations, which would hide a returning spin.
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(() => {
    const w = window as any
    w.__demoClient.stopAnimation()
    w.__demoClient.messages.sendChatState = async () => {}
    // A slot that never arrives keeps the composer uploading.
    w.__demoClient.server.requestUploadSlot = () => new Promise(() => {})
    w.__connectionStore.getState().setHttpUploadService({ jid: 'upload.fluux.chat', maxFileSize: 10_000_000 })
  })
  await activateChat(page, 'emma@fluux.chat')
  await page.locator('.composer-actions input[type="file"]').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes'),
  })
  await page.getByPlaceholder('Message Emma Wilson', { exact: true }).press('Enter')

  const icon = page.locator('.composer-actions [data-testid="upload-ring"]')
  await expect(icon).toBeVisible()
  expect(await icon.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0)
})
