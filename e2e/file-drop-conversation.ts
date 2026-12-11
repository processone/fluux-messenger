// Intent: FLM-196 option A (issue #957) — a file dropped on a sidebar conversation opens it and
// stages the file in its composer, keeping that conversation's draft; nothing is uploaded or
// sent until the user presses Send. FLM-1415 adds recipient feedback before release,
// without selecting the hovered conversation or changing how the drop is handled.
import { test, expect, type Locator, type Page } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { activateChat } from './harness/scrollHarness'

const FIRST = 'emma@fluux.chat'
const TARGET = 'ava@fluux.chat'
const proof = (name: string) => process.env.FLUUX_DROP_PROOF ? `${process.env.FLUUX_DROP_PROOF}/${name}.png` : undefined

async function boot(page: Page, { uploads: uploadSupported = true } = {}) {
  const uploads: string[] = []
  page.on('request', (r) => { if (r.method() === 'PUT' || r.method() === 'POST') uploads.push(`${r.method()} ${r.url()}`) })
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate((supported) => {
    const w = window as any
    w.__demoClient.stopAnimation()
    w.__demoClient.messages.sendChatState = async () => {}
    w.__sent = []
    w.__demoClient.messages.sendMessage = async (...args: unknown[]) => { w.__sent.push(args) }
    if (supported) w.__connectionStore.getState().setHttpUploadService({ jid: 'upload.fluux.chat', maxFileSize: 10_000_000 })
    else w.__connectionStore.getState().setHttpUploadService(null)
  }, uploadSupported)
  await activateChat(page, FIRST)
  return uploads
}

const row = (page: Page, jid: string) => page.locator(`[data-conv-id="${jid}"]`)
const markedRows = (page: Page) => page.locator('[data-conv-id][data-file-drop-target]')
const paperclip = (item: Locator) => item.locator('svg.lucide-paperclip')

const fileDrag = (page: Page, internal = false) => page.evaluateHandle((internal) => {
  const transfer = new DataTransfer()
  transfer.items.add(new File(['Review the launch schedule on Friday.'], 'notes.txt', { type: 'text/plain' }))
  if (internal) transfer.setData('text/html', '<a href="https://fluux.chat">Launch notes</a>')
  return transfer
}, internal)

type FileDrag = Awaited<ReturnType<typeof fileDrag>>

async function hover(item: Locator, dataTransfer: FileDrag) {
  await item.dispatchEvent('dragenter', { dataTransfer })
  await item.dispatchEvent('dragover', { dataTransfer })
}

async function dropOnRow(page: Page, jid: string) {
  const dataTransfer = await fileDrag(page)
  const item = row(page, jid)
  await hover(item, dataTransfer)
  await item.dispatchEvent('drop', { dataTransfer })
  await expect(markedRows(page)).toHaveCount(0)
  await dataTransfer.dispose()
}

async function resizeSidebar(page: Page, by: number) {
  const handle = (await page.locator('[role="separator"][aria-orientation="vertical"]').boundingBox())!
  const x = handle.x + handle.width / 2
  const y = handle.y + 100
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + by, y)
  await page.mouse.up()
}

const active = (page: Page) => page.evaluate(() => (window as any).__chatStore.getState().activeConversationId)

test('the external file marker follows rows, then gives way to the pane prompt', async ({ page }) => {
  await boot(page)
  const emma = row(page, FIRST)
  const ava = row(page, TARGET)
  const pane = page.locator(`[data-conversation-thread="${FIRST}"]`)
  const prompt = pane.getByText('Drop file to upload', { exact: true })
  const transfer = await fileDrag(page)
  const internal = await fileDrag(page, true)

  await hover(ava, internal)
  await expect(markedRows(page)).toHaveCount(0)
  await ava.dispatchEvent('dragleave', { dataTransfer: internal })
  await resizeSidebar(page, 100)
  const height = (await ava.boundingBox())!.height
  await hover(ava, transfer)
  await expect(markedRows(page)).toHaveAttribute('data-conv-id', TARGET)
  await expect(ava).toHaveClass(/ring-inset/)
  await expect(paperclip(ava)).toBeVisible()
  await expect(ava.getByText('Attach file', { exact: true })).toBeVisible()
  const interactive = 'button, a[href], input, select, textarea, [tabindex], [contenteditable]:not([contenteditable="false"])'
  const cue = paperclip(ava).locator('..')
  expect(await cue.evaluate((element, selector) => element.matches(selector) || !!element.querySelector(selector), interactive)).toBe(false)
  expect((await ava.boundingBox())!.height).toBe(height)
  await expect(prompt).toHaveCount(0)
  expect(await active(page)).toBe(FIRST)

  await ava.dispatchEvent('dragleave', { dataTransfer: transfer })
  await resizeSidebar(page, -100)
  await hover(ava, transfer)
  await expect(paperclip(ava)).toBeVisible()
  await expect(ava.getByText('Attach file', { exact: true })).toBeHidden()
  const name = ava.getByText('Ava Martinez', { exact: true })
  expect(await name.evaluate(element => {
    const line = element.closest('p')!
    return line.scrollWidth <= line.clientWidth
  })).toBe(true)
  expect((await ava.boundingBox())!.height).toBe(height)

  await ava.dispatchEvent('dragleave', { dataTransfer: transfer })
  await hover(emma, transfer)
  await expect(markedRows(page)).toHaveAttribute('data-conv-id', FIRST)
  await expect(paperclip(emma)).toBeVisible()
  await expect(prompt).toHaveCount(0)

  await emma.dispatchEvent('dragleave', { dataTransfer: transfer })
  await hover(pane, transfer)
  await expect(markedRows(page)).toHaveCount(0)
  await expect(prompt).toBeVisible()
  await pane.dispatchEvent('dragleave', { dataTransfer: transfer })
  await expect(prompt).toHaveCount(0)
  expect(await active(page)).toBe(FIRST)
  await internal.dispose()
  await transfer.dispose()
})

test('at minimum width with larger text the paperclip gives the recipient its name line', async ({ page }) => {
  await boot(page)
  const baseFont = await page.locator('html').evaluate(element => parseFloat(getComputedStyle(element).fontSize))
  const textScalePercent = 110
  await page.evaluate(({ jid, size }) => {
    const w = window as any
    w.__chatStore.getState().updateConversationName(jid, 'Ava')
    w.__settingsStore.getState().setFontSize(size)
  }, { jid: TARGET, size: textScalePercent })
  await expect.poll(() => page.locator('html').evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeCloseTo(baseFont * textScalePercent / 100, 1)
  await resizeSidebar(page, -250)
  await expect(page.locator('aside')).toHaveCSS('width', '200px')
  const ava = row(page, TARGET)
  const transfer = await fileDrag(page)

  for (const list of ['Conversations', 'Archive']) {
    if (list === 'Archive') {
      await ava.click({ button: 'right' })
      await page.getByRole('button', { name: 'Archive', exact: true }).click()
      await page.getByRole('button', { name: 'Show archived conversations' }).click()
    }
    const name = ava.getByText('Ava', { exact: true })
    await expect(name).toBeVisible()
    const nameWidth = () => name.evaluate(element => {
      const p = element.closest('p')!
      return { visible: p.clientWidth, full: p.scrollWidth, bottom: p.getBoundingClientRect().bottom }
    })
    const before = await nameWidth()
    expect(before.visible, `${list}: the recipient name fits before hover`).toBe(before.full)
    const height = (await ava.boundingBox())!.height
    await hover(ava, transfer)
    await expect(paperclip(ava)).toBeVisible()
    await expect(ava.getByText('Attach file', { exact: true })).toBeHidden()
    const after = await nameWidth()
    expect(after.visible).toBe(before.visible)
    expect((await paperclip(ava).boundingBox())!.y).toBeGreaterThanOrEqual(after.bottom)
    expect((await ava.boundingBox())!.height).toBe(height)
    await ava.dispatchEvent('dragleave', { dataTransfer: transfer })
  }
  await transfer.dispose()
})

test('an archived conversation gives the same row feedback without selecting it', async ({ page }) => {
  await boot(page)
  await row(page, TARGET).click({ button: 'right' })
  await page.getByRole('button', { name: 'Archive', exact: true }).click()
  await page.getByRole('button', { name: 'Show archived conversations' }).click()
  const ava = row(page, TARGET)
  const transfer = await fileDrag(page)
  await hover(ava, transfer)
  await expect(markedRows(page)).toHaveAttribute('data-conv-id', TARGET)
  await expect(paperclip(ava)).toBeVisible()
  expect(await active(page)).toBe(FIRST)
  await ava.dispatchEvent('dragleave', { dataTransfer: transfer })
  await expect(markedRows(page)).toHaveCount(0)
  await transfer.dispose()
})

test('a file dropped on another conversation opens it and stages the file without sending', async ({ page }) => {
  const uploads = await boot(page)

  await dropOnRow(page, TARGET)

  await expect.poll(() => active(page)).toBe(TARGET)
  await expect(page.getByText('notes.txt').first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Remove attachment' })).toBeVisible()
  const shot = proof('staged-on-target')
  if (shot) await page.screenshot({ path: shot, animations: 'disabled' })
  expect(await page.evaluate(() => (window as any).__sent.length)).toBe(0)
  expect(uploads).toEqual([])
})

test('the target keeps its draft, and leaving drops the file but not the draft', async ({ page }) => {
  const uploads = await boot(page)
  await activateChat(page, TARGET)
  const field = page.getByPlaceholder(/^Message /).first()
  await field.fill('draft for Ava')
  await activateChat(page, FIRST)

  await dropOnRow(page, TARGET)

  await expect.poll(() => active(page)).toBe(TARGET)
  await expect(page.getByRole('button', { name: 'Remove attachment' })).toBeVisible()
  await expect(page.getByPlaceholder(/^Message /).first()).toHaveValue('draft for Ava')
  const shot = proof('draft-kept-with-file')
  if (shot) await page.screenshot({ path: shot, animations: 'disabled' })
  expect(await page.evaluate(() => (window as any).__sent.length)).toBe(0)
  expect(uploads).toEqual([])

  await activateChat(page, FIRST)
  await activateChat(page, TARGET)
  await expect(page.getByRole('button', { name: 'Remove attachment' })).toHaveCount(0)
  await expect(page.getByPlaceholder(/^Message /).first()).toHaveValue('draft for Ava')
})

test('a drop on the already open conversation stages the file there', async ({ page }) => {
  const uploads = await boot(page)

  await dropOnRow(page, FIRST)

  await expect(page.getByRole('button', { name: 'Remove attachment' })).toBeVisible()
  expect(await active(page)).toBe(FIRST)
  expect(uploads).toEqual([])
})

test('when uploads are unsupported a drop stages nothing and the draft is untouched', async ({ page }) => {
  const uploads = await boot(page, { uploads: false })
  await activateChat(page, TARGET)
  await page.getByPlaceholder(/^Message /).first().fill('draft for Ava')
  await activateChat(page, FIRST)

  const transfer = await fileDrag(page)
  const ava = row(page, TARGET)
  await hover(ava, transfer)
  await expect(markedRows(page)).toHaveAttribute('data-conv-id', TARGET)
  await expect(ava).toHaveClass(/ring-inset/)
  await expect(paperclip(ava)).toHaveCount(0)
  await expect(ava.getByText('Attach file', { exact: true })).toHaveCount(0)
  await ava.dispatchEvent('drop', { dataTransfer: transfer })
  await expect(markedRows(page)).toHaveCount(0)
  await transfer.dispose()

  await expect.poll(() => active(page)).toBe(TARGET)
  await expect(page.getByRole('button', { name: 'Remove attachment' })).toHaveCount(0)
  await expect(page.getByText('notes.txt')).toHaveCount(0)
  await expect(page.getByPlaceholder(/^Message /).first()).toHaveValue('draft for Ava')
  const shot = proof('unsupported-upload-draft-kept')
  if (shot) await page.screenshot({ path: shot, animations: 'disabled' })
  expect(await page.evaluate(() => (window as any).__sent.length)).toBe(0)
  expect(uploads).toEqual([])
})
