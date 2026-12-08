// Intent: requested change, keep the upload spinner but step it to 8 positions a second.
import { test, expect } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

test('the upload spinner turns through 8 positions a second', async ({ page }) => {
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

  const spinner = page.locator('.composer-actions svg[class*="lucide-loader"]')
  await expect(spinner).toBeVisible()
  const turn = await spinner.evaluate((el) => {
    const [spin] = el.getAnimations()
    const state = spin.playState
    spin.pause()
    const positions = new Set<string>()
    for (let ms = 0; ms < 1000; ms += 5) {
      spin.currentTime = ms
      positions.add(getComputedStyle(el).transform)
    }
    const { duration, iterations } = spin.effect!.getTiming()
    return { state, positions: positions.size, duration, iterations }
  })

  expect(turn).toEqual({ state: 'running', positions: 8, duration: 1000, iterations: Infinity })
})
