import { expect, test } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import type { chatStore } from '@fluux/sdk/stores'
import { bootDemo, reloadDemo } from './harness/demoBoot'

const conversation = 'emma@fluux.chat'
const id = 'omemo-omitted-device'

// FLM-2007: the desktop renderer shows the terminal receive reason rather than the stored placeholder.
// Real wire classification and message-cache writes are covered by the SDK/plugin compatibility test.
test('explains OMEMO 2 omission in the chat and its preview after reload', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'en')
    // The demo normally clears its cache at boot. Preserve only this journey's disposable message cache.
    const deleteDatabase = IDBFactory.prototype.deleteDatabase
    IDBFactory.prototype.deleteDatabase = function (name) {
      return deleteDatabase.call(this, name === 'fluux-message-cache' ? 'unused-demo-cache' : name)
    }
  })
  await bootDemo(page, '/demo.html?tutorial=false')
  await page.evaluate(({ conversation, id }) => {
    const demo = window as unknown as { __demoClient: DemoClient }
    demo.__demoClient.stopAnimation()
    demo.__demoClient.emitSDK('chat:message', {
      isLiveArrival: true,
      message: {
        id, type: 'chat', conversationId: conversation, from: conversation, timestamp: new Date(), isOutgoing: false,
        originId: undefined, stanzaId: undefined,
        body: '[Encrypted message: could not decrypt]', contentAvailability: { state: 'failed', reason: 'not-addressed' },
        securityContext: { protocolId: 'omemo:2', trust: 'untrusted' },
      },
    })
  }, { conversation, id })
  const conversationRow = page.locator(`[data-conv-id="${conversation}"]`)
  await conversationRow.click()

  const bubble = page.locator(`[data-message-id="${id}"][data-message-body]`)
  const heading = 'Device not included'
  const help = 'Read this message on a device that can already open it, or ask the sender to verify this device and resend the message with fresh encryption.'
  async function expectNotice() {
    await expect(bubble.getByText(heading, { exact: true })).toBeVisible()
    await expect(bubble.getByText(help, { exact: true })).toBeVisible()
    await expect(bubble.getByText('[Encrypted message: could not decrypt]', { exact: true })).toHaveCount(0)
    await expect(bubble.getByRole('button', { name: /retry|click to unlock|enable it in the settings/i })).toHaveCount(0)
    await expect(conversationRow.getByText(heading, { exact: true })).toBeVisible()
  }
  await expectNotice()
  await expect.poll(() => page.evaluate(async ({ conversation, id }) => {
    const demo = window as unknown as { __chatStore: typeof chatStore }
    return (await demo.__chatStore.getState().loadMessagesFromCache(conversation, { peek: true }))
      .find(row => row.id === id)?.contentAvailability
  }, { conversation, id })).toEqual({ state: 'failed', reason: 'not-addressed' })

  const secondJid = 'ava@fluux.chat'
  await page.locator(`[data-conv-id="${secondJid}"]`).click()
  const secondChat = page.getByRole('heading', { name: 'Ava Martinez' })
  await expect(secondChat).toBeVisible()
  // The saved view is written after render; wait for it so this reload does not reopen Emma automatically.
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage)
    .filter(key => key.startsWith('xmpp-view-state'))
    .map(key => JSON.parse(sessionStorage.getItem(key)!) as { sidebarView: string; activeConversationId?: string })
    .find(view => view.sidebarView === 'messages')?.activeConversationId)).toBe(secondJid)
  await reloadDemo(page)
  await page.evaluate(() => (window as unknown as { __demoClient: DemoClient }).__demoClient.stopAnimation())
  await expect(secondChat).toBeVisible()
  await expect(bubble).toHaveCount(0)
  await conversationRow.click()
  await expectNotice()
})
