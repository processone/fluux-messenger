import { join } from 'node:path'

// The serial CI run shares compiler modules only. Each test still owns its sources and binaries.
export function swiftModuleCache(scratch, simulator = false) {
  const root = process.env.FLUUX_SWIFT_MODULE_CACHE
  return root ? join(root, simulator ? 'simulator' : 'host') : join(scratch, 'cache')
}
