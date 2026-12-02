import { expect, test } from '@playwright/test'
import en from '../apps/fluux/src/i18n/locales/en.json'

// Accepted channel plan: real settings rendering and input; the native bridge is a stand-in, not OS/install proof.
test('Beta confirmation, saved selection, newer Stable offers and forward-only waiting', async ({page}) => {
  await page.route('**/update-channel-harness.html', route => route.fulfill({contentType:'text/html',body:'<html lang="en"><body><main style="padding:40px;max-width:900px;margin:auto"><h1 style="font-size:20px;margin-bottom:24px">Updates</h1><div id="settings"></div></main></body></html>'}))
  await page.addInitScript(() => {
    Object.defineProperty(navigator,'platform',{value:'MacIntel'})
    Object.defineProperty(navigator,'userAgent',{value:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'})
    Object.assign(window,{
      __TAURI_OS_PLUGIN_INTERNALS__:{platform:'macos'},
      __updateCalls:[],
      __TAURI_INTERNALS__:{invoke:async (command: string, args?: {channel:string}) => {
        const calls = Reflect.get(window,'__updateCalls') as string[]
        calls.push(command)
        if (command === 'desktop_update_channel') {localStorage.setItem('fixture-channel',args!.channel); return}
        const channel = localStorage.getItem('fixture-channel') || 'stable'
        if (command === 'desktop_update_state' || command === 'desktop_update_check') return {
          channel,installedVersion:'0.16.0-beta.5',version:command === 'desktop_update_check' && channel === 'beta' ? '0.16.0' : null,
          releaseNotes:channel === 'beta' ? 'Fluux Messenger 0.16.0' : null,waitingForStable:command === 'desktop_update_check' && channel === 'stable',noRelease:false,downloaded:false,
        }
        if (command === 'desktop_update_install') throw new Error('This renderer journey never authorizes installation')
      }},
    })
  })
  const open = async () => {
    await page.goto('/update-channel-harness.html')
    await page.addScriptTag({type:'module',content:`
      import RefreshRuntime from '/@react-refresh';
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
      await import('/src/index.css'); await import('/src/i18n/index.ts');
      const react = await import('/node_modules/.vite/deps/react.js');
      const dom = await import('/node_modules/.vite/deps/react-dom_client.js');
      const {UpdatesSettings} = await import('/src/components/settings-components/UpdatesSettings.tsx');
      (dom.default || dom).createRoot(document.getElementById('settings')).render((react.default || react).createElement(UpdatesSettings));
    `})
    await expect(page.getByLabel(en.update.channel)).toBeEnabled()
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
  await open()
  await expect(page.getByLabel(en.update.channel)).toHaveValue('beta')
  await page.getByLabel(en.update.channel).selectOption('stable')
  await expect(page.getByText(en.update.waitingForStable)).toBeVisible()
  await expect(page.getByText('0.16.0',{exact:true})).toHaveCount(0)
  await expect(page.getByText(en.update.upToDate)).toHaveCount(0)
  await test.info().attach('Stable waits without downgrade',{body:await page.screenshot(),contentType:'image/png'})
  expect(await page.evaluate(() => (Reflect.get(window,'__updateCalls') as string[]).filter(command => command === 'desktop_update_install'))).toEqual([])
})
