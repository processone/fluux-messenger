import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { DemoClient } from '@fluux/sdk/demo'
import { createInstance } from 'i18next'
import fr from '../apps/fluux/src/i18n/locales/fr.json' with { type: 'json' }
import { arrive, jidFor, keepJson, setupInteraction, TARGET, type ConversationKind } from './harness/messageInteraction'

type DemoWindow = typeof window & {
  __demoClient: DemoClient
  __i18n: { changeLanguage(language: string): Promise<unknown> }
  __reactionNotificationCalls: string[]
}

const proof = process.env.FLUUX_REACTION_BANNER_PROOF
const preview = 'Oui, ça va'
const t = await createInstance().init({
  lng: 'fr',
  fallbackLng: false,
  resources: { fr: { translation: fr } },
  interpolation: { escapeValue: false },
})

test.use({ video: proof ? { mode: 'on', size: { width: 1280, height: 800 } } : 'off' })

async function react(page: Page, kind: ConversationKind, reactor: string, emojis: string[]) {
  await page.evaluate(({ kind, jid, messageId, reactor, emojis }) => {
    const client = (window as DemoWindow).__demoClient
    if (kind === 'chat') {
      client.emitSDK('chat:reactions', { conversationId: jid, messageId, reactorJid: reactor, emojis, isLive: true })
    } else {
      client.emitSDK('room:reactions', { roomJid: jid, messageId, reactorNick: reactor, emojis, isLive: true })
    }
  }, { kind, jid: jidFor(kind), messageId: TARGET, reactor, emojis })
}

async function observeSystemNotifications(page: Page) {
  await page.evaluate(() => {
    const calls = (window as DemoWindow).__reactionNotificationCalls
    calls.length = 0
    const serviceWorker = navigator.serviceWorker
    const registration = {
      showNotification: async () => { calls.push('showNotification') },
      getNotifications: async () => {
        calls.push('getNotifications')
        return [{ close: () => { calls.push('close delivered notification') } }]
      },
    }
    Object.defineProperties(serviceWorker, {
      getRegistration: { value: async () => registration },
      ready: { value: Promise.resolve(registration) },
    })
  })
}

for (const kind of ['chat', 'room'] as const) {
  test(`${kind}: a live withdrawal only clears the reaction banner it owns`, async ({ page }, info) => {
    await page.addInitScript(() => {
      const calls: string[] = []
      ;(window as DemoWindow).__reactionNotificationCalls = calls
      Object.defineProperty(window, 'Notification', { value: class {
        static permission = 'granted'
        constructor() { calls.push('new Notification') }
        close() { calls.push('close Notification') }
      } })
    })
    const { row, list } = await setupInteraction(page, kind, false, true, preview)
    await page.evaluate(async () => { await (window as DemoWindow).__i18n.changeLanguage('fr') })
    await arrive(page, kind, ['reaction-banner-tail'], true, 'Merci pour la confirmation.')
    await expect(list.getByText('Merci pour la confirmation.', { exact: true })).toBeVisible()
    await observeSystemNotifications(page)

    const see = page.getByRole('button', { name: t('reactions.see'), exact: true })
    const badge = (emoji: string) => row.locator(`[data-reaction-emoji="${emoji}"]`)
    const label = (name: string, emoji: string) => page.getByText(t('reactions.mention', { name, emoji, preview }), { exact: true })
    const first = kind === 'chat' ? 'emma@fluux.chat' : 'Adrien'
    const firstName = kind === 'chat' ? 'emma' : first
    const capture = async (stage: string) => {
      if (proof) await page.screenshot({ path: join(proof, `${kind}-${info.project.name}-${stage}.png`) })
    }
    const readings: Record<string, string[]> = {}
    const record = async (stage: string) => {
      readings[stage] = await see.evaluateAll(buttons => buttons.map(button => button.previousElementSibling?.textContent ?? ''))
    }

    await react(page, kind, first, ['🤞'])
    await expect(label(firstName, '🤞')).toBeVisible()
    await expect(badge('🤞')).toBeVisible()
    await record('original')
    await react(page, kind, first, ['👍'])
    await expect(label(firstName, '👍')).toBeVisible()
    await expect(see).toHaveCount(1)
    await expect(badge('🤞')).toHaveCount(0)
    await expect(badge('👍')).toBeVisible()
    await record('replacement')

    let owner = first
    let lastEmoji = '👍'
    if (kind === 'room') {
      owner = 'Emma'
      lastEmoji = '❤️'
      await react(page, kind, owner, [lastEmoji])
      await expect(label(owner, lastEmoji)).toBeVisible()
      await expect(see).toHaveCount(1)
      await react(page, kind, first, [])
      await expect(badge('👍')).toHaveCount(0)
      await expect(badge(lastEmoji)).toBeVisible()
      await expect(label(owner, lastEmoji)).toBeVisible()
      await expect(see).toHaveCount(1)
      await record('after another reactor withdraws')
    }

    await capture('owner-visible')
    await react(page, kind, owner, [])
    await expect(badge(lastEmoji)).toHaveCount(0)
    await capture('owner-withdrawn')
    await record('after the owner withdraws')
    await expect(see).toHaveCount(0)

    await react(page, kind, owner, ['🤞'])
    await expect(see).toBeVisible()
    await see.locator('..').getByRole('button', { name: t('common.dismiss'), exact: true }).click({ timeout: 5000 })
    await expect(see).toHaveCount(0)
    await react(page, kind, owner, [])
    await expect(badge('🤞')).toHaveCount(0)
    await expect(see).toHaveCount(0)
    await record('after manual dismissal and withdrawal')

    const notificationCalls = await page.evaluate(() => (window as DemoWindow).__reactionNotificationCalls)
    expect(notificationCalls).toEqual([])
    await keepJson('rendered-reaction-states', { browser: info.project.name, kind, banners: readings, notificationCalls })
  })
}
