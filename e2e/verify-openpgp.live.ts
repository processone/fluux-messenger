import { readFileSync } from 'node:fs'
import { test, expect, type Browser, type Page } from '@playwright/test'

// Intent: the approved live-verification dialog verifies an authenticated key after both people compare codes.
// This journey requires two disposable roster contacts on a loopback XMPP server and a loopback app.
const accountsFile = process.env.FLUUX_LIVE_ACCOUNTS
const evidence = process.env.FLUUX_LIVE_EVIDENCE
const app = process.env.FLUUX_LIVE_APP
const config = accountsFile ? JSON.parse(readFileSync(accountsFile, 'utf8')) as {
  ws: string; users: Record<'alice' | 'bob', { jid: string; password: string }>
} : null
const loopback = ['127.0.0.1', 'localhost', '[::1]']
if (config) {
  if (!app || !loopback.includes(new URL(app).hostname) || !loopback.includes(new URL(config.ws).hostname)) {
    throw new Error('Verification journey requires a loopback app and server')
  }
  if (Object.keys(config.users).sort().join() !== 'alice,bob' ||
      !Object.values(config.users).every(({ jid }) => /^[a-z][a-z0-9]{7,}@localhost$/.test(jid)) ||
      config.users.alice.jid === config.users.bob.jid) {
    throw new Error('Verification journey requires two distinct random local accounts')
  }
}
test.skip(!config || !evidence, 'Set FLUUX_LIVE_ACCOUNTS and FLUUX_LIVE_EVIDENCE for disposable-server proof')

async function connect(browser: Browser, name: 'alice' | 'bob'): Promise<Page> {
  const user = config!.users[name]
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await page.goto('/')
  await page.locator('#jid').fill(user.jid)
  await page.locator('input[type=password]').first().fill(user.password)
  await page.keyboard.press('Control+,')
  await page.locator('#server').fill(config!.ws)
  await page.getByText('Remember me').click()
  await page.getByRole('button', { name: 'Connect' }).click()
  await expect(page.getByRole('button', { name: 'Settings' })).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Encryption' }).click()
  await page.getByRole('button', { name: /^OpenPGP/ }).click()
  await page.getByRole('switch').first().click()
  const fields = page.locator('input[type=password]')
  await fields.nth(0).fill('disposable test passphrase')
  await fields.nth(1).fill('disposable test passphrase')
  await page.getByRole('button', { name: 'Set up', exact: true }).click()
  await expect(page.getByText('Your key is ready and published.')).toBeVisible({ timeout: 60_000 })
  return page
}

async function openContact(page: Page, peer: string) {
  await page.getByRole('button', { name: /^Contacts/ }).click()
  await page.getByText(peer, { exact: true }).first().dblclick()
  await expect(page.getByRole('combobox', { name: /^Message / })).toBeVisible()
}

test('two roster contacts verify their OpenPGP keys over a live exchange', async ({ browser }) => {
  const alice = await connect(browser, 'alice')
  const bob = await connect(browser, 'bob')
  const aliceName = config!.users.alice.jid.split('@')[0]
  const bobName = config!.users.bob.jid.split('@')[0]
  await openContact(alice, bobName)
  await openContact(bob, aliceName)

  const aliceChip = alice.getByRole('button', { name: /^Encrypted to .*Click to verify fingerprint$/ })
  const bobChip = bob.getByRole('button', { name: /^Encrypted to .*Click to verify fingerprint$/ })
  await expect(aliceChip).toBeVisible({ timeout: 30_000 })
  await expect(bobChip).toBeVisible({ timeout: 30_000 })
  await aliceChip.click()
  await alice.getByRole('button', { name: /^Verify .*OpenPGP key$/ }).click()
  const aliceDialog = alice.getByRole('dialog', { name: /^Verify .*OpenPGP key$/ })
  await aliceDialog.getByRole('button', { name: 'Start check' }).click()
  await expect(aliceDialog.getByText(/^Waiting for/)).toBeVisible()
  await alice.screenshot({ path: `${evidence}/verify-live-waiting.png` })

  const prompt = bob.getByRole('dialog', { name: 'Verify keys' })
  await expect(prompt.getByText(/wants to verify keys/)).toBeVisible()
  await bob.screenshot({ path: `${evidence}/verify-live-incoming.png` })
  await prompt.getByRole('button', { name: 'Accept' }).click()
  const bobDialog = bob.getByRole('dialog', { name: /^Verify .*OpenPGP key$/ })
  await expect(aliceDialog.locator('code').first()).toHaveText(/^\d{4}$/)
  await expect(bobDialog.locator('code').first()).toHaveText(/^\d{4}$/)
  const aliceCode = await aliceDialog.locator('code').first().innerText()
  const bobCode = await bobDialog.locator('code').first().innerText()
  await alice.screenshot({ path: `${evidence}/verify-live-alice-code.png` })
  await bob.screenshot({ path: `${evidence}/verify-live-bob-code.png` })
  await aliceDialog.getByRole('textbox').fill(bobCode)
  await bobDialog.getByRole('textbox').fill(aliceCode)
  await aliceDialog.getByRole('checkbox').check()
  await bobDialog.getByRole('checkbox').check()
  await aliceDialog.getByRole('button', { name: 'Codes match, verify' }).click()
  await bobDialog.getByRole('button', { name: 'Codes match, verify' }).click()
  await expect(alice.getByText('Fingerprint verified')).toBeVisible()
  await expect(bob.getByText('Fingerprint verified')).toBeVisible()
  await expect(alice.getByRole('button', { name: /^Encrypted to [^.]+$/ })).toBeVisible()
  await expect(bob.getByRole('button', { name: /^Encrypted to [^.]+$/ })).toBeVisible()
  await alice.screenshot({ path: `${evidence}/verify-live-alice-verified.png` })
  await bob.screenshot({ path: `${evidence}/verify-live-bob-verified.png` })
  await alice.context().close()
  await bob.context().close()
})
