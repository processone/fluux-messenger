import { defineConfig } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

requireLockedInstall()
export default defineConfig({
  testDir: '.', testMatch: 'desktop-updates.ts', workers: 1, retries: 0, timeout: 60_000,
  outputDir: process.env.FLUUX_UPDATE_RESULTS || '/tmp/fluux-update-browser-results',
  use: {baseURL:'http://127.0.0.1:5191', viewport:{width:1000,height:700}, reducedMotion:'reduce', trace:'retain-on-failure'},
  projects:[{name:'chromium',use:{browserName:'chromium'}},{name:'webkit',use:{browserName:'webkit'}}],
  webServer:{cwd:'..',command:'npm run build:sdk && npm run dev -w @xmpp/fluux -- --host 127.0.0.1 --port 5191 --strictPort',url:'http://127.0.0.1:5191',reuseExistingServer:false},
})
