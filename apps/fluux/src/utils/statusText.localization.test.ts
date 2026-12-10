import type { Contact } from '@fluux/sdk'
import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'
import { getTranslatedStatusText } from './statusText'

describe('last-seen wording in weeks', () => {
  // Regression: these locales previously reused their multi-week phrase for one week.
  it.each<[number, string, string]>([
    [1, 'de', 'Zuletzt gesehen vor 1 Woche'],
    [2, 'de', 'Zuletzt gesehen vor 2 Wochen'],
    [1, 'it', "Visto l'ultima volta 1 settimana fa"],
    [1, 'pt', 'Visto pela última vez há 1 semana'],
    [1, 'he', 'נראה לאחרונה לפני שבוע'],
    [1, 'ar', 'آخر ظهور منذ أسبوع واحد'],
    // Arabic needs the dual after منذ and the plural at three and four weeks.
    [2, 'ar', 'آخر ظهور منذ أسبوعين'],
    [3, 'ar', 'آخر ظهور منذ 3 أسابيع'],
    [4, 'ar', 'آخر ظهور منذ 4 أسابيع'],
  ])('formats %i week(s) in %s', async (weeks, language, expected) => {
    const { default: translation } = await import(`../i18n/locales/${language}.json`)
    const i18n = createInstance()
    await i18n.init({ lng: language, fallbackLng: false, resources: { [language]: { translation } } })
    const contact: Contact = {
      jid: 'mia@fluux.chat',
      name: 'Mia Thompson',
      presence: 'offline',
      subscription: 'both',
      lastSeen: new Date(Date.now() - weeks * 7 * 24 * 60 * 60 * 1000),
    }

    expect(getTranslatedStatusText(contact, i18n.t)).toBe(expected)
  })
})
