import { expect, test } from '@playwright/test'
import { bootDemo } from './harness/demoBoot'
import { readFileSync } from 'node:fs'

const en = JSON.parse(readFileSync(new URL('../apps/fluux/src/i18n/locales/en.json', import.meta.url), 'utf8'))

// Accepted channel plan: real settings rendering and input; the native bridge is a stand-in, not OS/install proof.
test('Beta confirmation, saved selection, newer Stable offers and forward-only waiting', async ({page}) => {
  const open = async () => {
    await bootDemo(page, '/demo.html?tutorial=false')
    await page.evaluate(async () => {
      const w = window as any
      w.__demoClient.stopAnimation()
      await w.__i18n.changeLanguage('en')
      w.__updateFixture = w.__installDesktopUpdateFixture()
      location.hash = '/settings/updates'
    })
    await expect(page.getByLabel(en.update.channel)).toBeEnabled()
  }
  const noInstall = async () => {
    expect(await page.evaluate(() => (window as any).__updateFixture.calls.filter((command: string) => command === 'desktop_update_install'))).toEqual([])
  }
  await open()
  await expect(page.getByLabel(en.update.channel)).toHaveValue('stable')
  await page.getByLabel(en.update.channel).selectOption('beta')
  await expect(page.getByText(en.update.betaWarning)).toBeVisible()
  await test.info().attach('Beta confirmation',{body:await page.screenshot(),contentType:'image/png'})
  await page.getByRole('button',{name:en.common.cancel,exact:true}).click()
  await expect(page.getByText(en.update.betaWarning)).toHaveCount(0)
  await expect(page.getByLabel(en.update.channel)).toHaveValue('stable')
  await page.getByLabel(en.update.channel).selectOption('beta')
  await page.getByRole('button',{name:en.update.chooseBeta,exact:true}).click()
  await expect(page.getByLabel(en.update.channel)).toHaveValue('beta')
  await expect(page.getByText('0.16.0',{exact:true})).toBeVisible()
  await test.info().attach('Beta offers newer Stable',{body:await page.screenshot(),contentType:'image/png'})
  await noInstall()
  await open()
  await expect(page.getByLabel(en.update.channel)).toHaveValue('beta')
  await page.getByLabel(en.update.channel).selectOption('stable')
  await expect(page.getByText(en.update.waitingForStable)).toBeVisible()
  await expect(page.getByText('0.16.0',{exact:true})).toHaveCount(0)
  await expect(page.getByText(en.update.upToDate)).toHaveCount(0)
  await test.info().attach('Stable waits without downgrade',{body:await page.screenshot(),contentType:'image/png'})
  await noInstall()
})
