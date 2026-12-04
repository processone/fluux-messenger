import { defineConfig, devices } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

requireLockedInstall()

/**
 * Composited-window checks for macOS WebKit. Playwright's screencast frames are the window
 * server's picture of the test window, and each stream takes one of its image buffers; several
 * at once can end the macOS login session (see WEBKIT_TRACE in playwright.e2e.config.ts). This
 * config therefore enforces one worker and keeps traces free of screenshots. It is not part of
 * `test:e2e`: run it with `npm run test:scroll-header-window` on a Mac.
 */
const port = Number(process.env.FLUUX_E2E_PORT ?? 4173)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('FLUUX_E2E_PORT must be a valid local port')

export default defineConfig({
  testDir: '.',
  testMatch: 'scroll-header-edge-window.ts',
  timeout: 180_000,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${port}`, trace: { mode: 'retain-on-failure', screenshots: false } },
  projects: [{ name: 'webkit', use: devices['Desktop Safari'] }],
  webServer: {
    cwd: '..',
    command: `npm run build:e2e && npm run preview -w @xmpp/fluux -- --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/demo.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
  },
})
