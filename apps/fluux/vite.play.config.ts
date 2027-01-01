import { defineConfig, mergeConfig } from 'vite'
import base from './vite.config.ts'

// Only the Google Play build selects this file (`npm run build:play`, started by the Play
// configuration overlay), so About, copied version info and diagnostics report the Play
// version while every other build keeps the package version.
export default defineConfig(async (env) => {
  const version = process.env.FLUUX_PLAY_DISPLAY_VERSION
  if (!version || !/^\d+\.\d+\.\d+(-(alpha|beta|rc)\.\d+)?$/.test(version)) {
    throw new Error('FLUUX_PLAY_DISPLAY_VERSION must be a Fluux display version')
  }
  const config = typeof base === 'function' ? await base(env) : await base
  return mergeConfig(config, { define: { __APP_VERSION__: JSON.stringify(version) } })
})
