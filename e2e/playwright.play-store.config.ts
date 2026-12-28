import { defineConfig } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

requireLockedInstall()

export default defineConfig({
  testDir: '.',
  testMatch: 'play-store-screenshots.ts',
  timeout: 120_000,
  fullyParallel: false,
  retries: 0,
  use: { baseURL: 'http://localhost:5199' },
  webServer: {
    cwd: '..',
    command: 'npm run dev -w @xmpp/fluux -- --port 5199 --strictPort',
    url: 'http://localhost:5199',
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
