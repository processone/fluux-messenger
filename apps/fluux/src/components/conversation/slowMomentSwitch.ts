/**
 * The switch that decides whether the slow-moment sampler runs.
 *
 * Desktop builds (not the mobile apps) sample always, because the point is a log from a reporter
 * who never turned anything on. The web build stays silent; the demo document turns sampling on in
 * memory for `?slowMoments=1`, which is how the browser tests and the overhead comparison use it.
 *
 * Apart from scrollGestureTelemetry.ts because the virtualizer imports that module, which puts it
 * in the scripts' TypeScript project, where `@/platform` does not resolve.
 */
import { platform } from '@/platform'

let enabledForDocument = false

export function enableSlowMomentSampling(): void {
  enabledForDocument = true
}

export function isSlowMomentSamplingEnabled(): boolean {
  if (enabledForDocument) return true
  try {
    return platform().shell === 'desktop'
  } catch {
    return false
  }
}
