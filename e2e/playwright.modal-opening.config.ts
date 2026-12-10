import { defineConfig } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

requireLockedInstall()

export default defineConfig({
  testDir: '.', testMatch: 'modal-opening.ts', workers: 1, retries: 0, timeout: 120_000,
  outputDir: process.env.MODAL_FOCUS_RESULTS ?? 'test-results/modal-opening',
  use: { baseURL: 'http://127.0.0.1:5197', viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', trace: { mode: 'retain-on-failure', screenshots: false } },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }, { name: 'webkit', use: { browserName: 'webkit' } }],
  webServer: {
    cwd: '..', command: 'npm run dev -w @xmpp/fluux -- --host 127.0.0.1 --port 5197 --strictPort',
    url: 'http://127.0.0.1:5197', reuseExistingServer: false,
  },
})
