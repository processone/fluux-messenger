import type { Contact } from '@fluux/sdk'
import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'
import { getTranslatedStatusText } from './statusText'

describe('one-week last-seen wording', () => {
  // Regression: these locales previously reused their multi-week phrase for one week.
  it.each([
    ['de', 'Zuletzt gesehen vor 1 Woche'],
    ['it', "Visto l'ultima volta 1 settimana fa"],
    ['pt', 'Visto pela última vez há 1 semana'],
    ['he', 'נראה לאחרונה לפני שבוע'],
    ['ar', 'آخر ظهور منذ أسبوع واحد'],
  ])('uses the singular in %s', async (language, expected) => {
    const { default: translation } = await import(`../i18n/locales/${language}.json`)
    const i18n = createInstance()
    await i18n.init({ lng: language, fallbackLng: false, resources: { [language]: { translation } } })
    const contact: Contact = {
      jid: 'mia@fluux.chat',
      name: 'Mia Thompson',
      presence: 'offline',
      subscription: 'both',
      lastSeen: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
    }

    expect(getTranslatedStatusText(contact, i18n.t)).toBe(expected)
  })
})
