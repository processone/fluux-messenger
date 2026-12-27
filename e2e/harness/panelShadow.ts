import type { Locator } from '@playwright/test'

export function readPanelShadow(panel: Locator) {
  return panel.evaluate(el => {
    const css = getComputedStyle(el)
    // WebKit can serialize "inset" last. Exclude commas within colors
    // before checking each shadow, including the dark theme's inner highlight.
    const layers = css.boxShadow.replace(/\([^)]*\)/g, '').split(',')
    return {
      cachedShadow: css.borderImageSource.startsWith('url('),
      outerShadow: css.boxShadow !== 'none' && layers.some(layer => !layer.includes('inset')),
      shadow: css.boxShadow,
      source: css.borderImageSource,
      size: [el.clientWidth, el.clientHeight],
    }
  })
}
