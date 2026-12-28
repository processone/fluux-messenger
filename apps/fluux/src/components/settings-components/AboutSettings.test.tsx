/** Intent FLM-2287 (captain): the Google Play privacy policy link is public and also reachable in the app. */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { AboutSettings } from './AboutSettings'

let language = 'en'
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language } }),
}))
vi.mock('@/hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ updaterEnabled: false }) }))
vi.mock('@/hooks/useIsMobileWeb', () => ({ useIsMobileWeb: () => true }))

describe('AboutSettings privacy policy link', () => {
  it('opens the English policy page outside the app', () => {
    language = 'en'
    render(<AboutSettings />)
    const link = screen.getByRole('link', { name: 'menu.privacyPolicy' })
    expect(link.getAttribute('href')).toBe('https://github.com/processone/fluux-messenger/blob/main/docs/PRIVACY.md')
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('opens the French policy page for a French interface', () => {
    language = 'fr-FR'
    render(<AboutSettings />)
    expect(screen.getByRole('link', { name: 'menu.privacyPolicy' }).getAttribute('href'))
      .toBe('https://github.com/processone/fluux-messenger/blob/main/docs/PRIVACY.fr.md')
  })
})
