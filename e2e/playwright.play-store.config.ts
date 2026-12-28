import { defineConfig } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

requireLockedInstall()

export default defineConfig({
  testDir: '.',
  testMatch: 'play-store-screenshots.ts',
  timeout: 120_000,
  fullyParallel: false,
  retries: 0,
  use: { baseURL: 'http://localhost:5173' },
  webServer: {
    cwd: '..',
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
})
