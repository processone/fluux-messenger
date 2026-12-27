import { defineConfig, devices } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

requireLockedInstall()

export default defineConfig({
  testDir: '.',
  testMatch: 'verify-openpgp.live.ts',
  timeout: 300_000,
  workers: 1,
  retries: 0,
  expect: { timeout: 10_000 },
  reporter: 'list',
  use: { actionTimeout: 15_000, ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, baseURL: process.env.FLUUX_LIVE_APP },
})
