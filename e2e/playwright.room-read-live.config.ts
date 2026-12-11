import { defineConfig, devices } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

requireLockedInstall()

// Disposable loopback server only. This never uses the signed-in app profile.
export default defineConfig({
  testDir: '.',
  testMatch: 'room-read-markers.live.ts',
  timeout: 300_000,
  workers: 1,
  retries: 0,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: { actionTimeout: 15_000, viewport: { width: 1280, height: 800 }, baseURL: process.env.FLUUX_LIVE_APP },
  projects: [
    // The existing native-focus journey uses a headed window.
    { name: 'room-read-chromium', grepInvert: /idle room refocus/, use: { ...devices['Desktop Chrome'], headless: false } },
    { name: 'refocus-chromium', grep: /idle room refocus/, use: devices['Desktop Chrome'] },
    { name: 'refocus-webkit', grep: /idle room refocus/, use: devices['Desktop Safari'] },
  ],
})
