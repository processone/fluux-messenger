import { platform } from '@/platform'

/**
 * Mark <html> when the native iPhone app should let each screen paint under the
 * status bar. Only the native iOS shell on an iPhone: the iPad keeps its padded
 * layout, and the web and home-screen app keep the status bar iOS reserves.
 * CSS keys the removal of #root's top padding and each screen's own top padding
 * on this one attribute, so the two always change together.
 */
export function installEdgeTop(): void {
  if (platform().shell !== 'mobile' || platform().os !== 'ios') return
  // An iPad's WKWebView may report a Mac user agent; only an iPhone reports "iPhone".
  if (!/iPhone/.test(navigator.userAgent ?? '')) return
  document.documentElement.dataset.edgeTop = 'true'
}
