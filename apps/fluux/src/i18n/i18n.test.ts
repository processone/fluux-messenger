import { describe, it, expect, beforeAll } from 'vitest'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { supportedLanguages, languageNames } from './languages'
import { newMessagesText, serviceWorkerNotificationBaseLanguages } from '@/utils/swMessages'

// Auto-discover all locale files via Vite eager glob
const localeModules = import.meta.glob('./locales/*.json', { eager: true }) as Record<
  string,
  { default: Record<string, unknown> }
>

// Build a map of language code → translation object
const locales: Record<string, Record<string, unknown>> = {}
for (const [path, mod] of Object.entries(localeModules)) {
  const code = path.replace('./locales/', '').replace('.json', '')
  locales[code] = mod.default
}

const languageCodes = Object.keys(locales).sort()

// i18next plural suffixes — these keys are language-specific and don't need
// to match the English key set (e.g. French has yearsAgo_one, English doesn't).
const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other']
function isPluralVariant(key: string): boolean {
  return PLURAL_SUFFIXES.some(suffix => key.endsWith(suffix))
}

// Build i18next resources from eager-loaded locales
const resources: Record<string, { translation: Record<string, unknown> }> = {}
for (const [code, translations] of Object.entries(locales)) {
  resources[code] = { translation: translations }
}

// Create a dedicated i18n instance for tests with all resources loaded eagerly
const testI18n = i18n.createInstance()

/**
 * Recursively get all keys from a nested object as dot-notation paths
 */
function getAllKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = []

  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      keys.push(...getAllKeys(value as Record<string, unknown>, path))
    } else {
      keys.push(path)
    }
  }

  return keys.sort()
}

/**
 * Resolve a dot-notation key to its value in a nested object
 */
function resolveKey(obj: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce((o, k) => (o as Record<string, unknown>)?.[k], obj as unknown)
}

describe('i18n', () => {
  beforeAll(async () => {
    await testI18n
      .use(initReactI18next)
      .init({
        resources,
        lng: 'en',
        fallbackLng: 'en',
        debug: false,
        interpolation: {
          escapeValue: false,
        },
      })
  })

  const enKeys = getAllKeys(locales['en'])
  const keysByLang = Object.fromEntries(
    languageCodes.map(code => [code, getAllKeys(locales[code])])
  )

  describe('translation key parity', () => {
    const nonEnglish = languageCodes.filter(code => code !== 'en')

    it.each(nonEnglish)('%s should have all English keys', (code) => {
      const missing = enKeys.filter(key => !keysByLang[code].includes(key))
      expect(missing).toEqual([])
    })

    it.each(nonEnglish)('%s should only have extra keys for plural forms or explicit locale overrides', (code) => {
      const extra = keysByLang[code].filter(key => !enKeys.includes(key) && !isPluralVariant(key))
      expect(extra).toEqual(code === 'fr' ? ['settings.systemTray.title_windows'] : [])
    })

    it('uses the requested French tray heading only in the Windows context', () => {
      const french = testI18n.getFixedT('fr')
      const english = testI18n.getFixedT('en')
      expect(french('settings.systemTray.title', { context: 'windows' })).toBe('Zone de notification (près de l’horloge)')
      expect(french('settings.systemTray.title')).toBe('Zone de notification')
      expect(english('settings.systemTray.title', { context: 'windows' })).toBe('System tray')
    })

    it.each(languageCodes)('%s should not have empty translation values', (code) => {
      const keys = keysByLang[code]
      const emptyKeys = keys.filter(key => {
        const value = resolveKey(locales[code], key)
        return value === '' || value === null || value === undefined
      })
      expect(emptyKeys).toEqual([])
    })

    // These strings first shipped with their English text copied into other languages, which the
    // key checks above cannot see: the Forward strings, the encryption on/off texts of the chat
    // header and composer, and the reaction notification for a message with nothing to quote. The
    // closed-poll preview is listed too: it reached readers in English from the SDK. So are the
    // reply line and the tooltips that were first written in English in the components.
    // Danish and Norwegian "Send" is the language's own word, not a copied placeholder.
    const forwardKeys = enKeys.filter(key => key.startsWith('chat.forward'))
    const copiedFromEnglish = [
      ...forwardKeys,
      'chat.encryption.blocked',
      'chat.encryption.blockedTooltip',
      'chat.encryption.disableEncryption',
      'chat.encryption.enableEncryption',
      'chat.encryption.plaintextForced',
      'chat.encryption.plaintextForcedTooltip',
      'reactions.mentionNoPreview',
      'preview.pollClosed',
      'chat.replyingTo',
      'chat.searchInConversation',
      'chat.copyCode',
      'chat.codeCopied',
      'chat.expandCode',
      'console.entryTypeEvents',
      'console.entryTypePackets',
      ...enKeys.filter(key => key.startsWith('chat.encryption.tooltip.note.')),
    ]
    const sameAsEnglish: Record<string, string[]> = { da: ['chat.forwardSend'], nb: ['chat.forwardSend'] }
    it.each(nonEnglish)('%s should translate every string first copied from English', (code) => {
      expect(forwardKeys.length).toBeGreaterThan(0)
      expect(copiedFromEnglish.filter(key => typeof resolveKey(locales['en'], key) !== 'string')).toEqual([])
      const english = copiedFromEnglish.filter(key => !sameAsEnglish[code]?.includes(key) &&
        resolveKey(locales[code], key) === resolveKey(locales['en'], key))
      expect(english).toEqual([])
    })

    // The label joins a passphrase word and a confirm word, so a comparison with the whole English
    // label would accept one that is only half translated.
    it.each(nonEnglish)('%s should not keep the English confirm word in the passphrase label', (code) => {
      const key = 'settings.encryption.unlockConfirmPassphraseLabel'
      expect(resolveKey(locales['en'], key)).toMatch(/\bconfirm\b/i)
      expect(resolveKey(locales[code], key)).not.toMatch(/\bconfirm\b/i)
    })

    // The texts that name the passphrase of an OpenPGP key or backup.
    const passphrasePrompts = [
      'backupAcknowledgment', 'backupConflictMessage', 'backupCopy', 'backupDescription', 'backupDialogWarning',
      'backupRegenerate', 'backupReplaceOwnMessage', 'backupReplaceUnconfirmedMessage', 'backupReplaceUnknownMessage',
      'identityChoice.importFromFileBody', 'identityChoice.restoreFromServerBody', 'identityChoice.restoreFromServerUnknown',
      'identityChoice.restorePassphraseLabel', 'identityChoice.restorePassphrasePlaceholder', 'importFileDialogBody',
      'keyFilePassphrasePlaceholder', 'lockedBannerBody', 'notProtectedAtRest', 'rememberPassphrase', 'restoreDialogBody',
      'restoreFailed', 'restorePassphraseLabel', 'restorePassphrasePlaceholder', 'rotateBackupFailed',
      'rotateConfirmMessageWithBackup', 'savePassphraseManagerLabel', 'statusLocked', 'unlockConfirmPassphraseLabel',
      'unlockDialogBody', 'unlockDialogRestoreBody', 'unlockDialogSetupBody', 'unlockNoRecoveryBody',
      'unlockPassphraseMismatch', 'unlockPassphrasePlaceholder', 'unlockPassphraseTooShort',
    ]
    // These also name a password manager or the password of a Mac.
    const promptsNamingAPassword = ['backupDialogBody', 'exportFileDialogBody', 'recoveryKeyFileBody', 'savePassphraseManagerFallback']
    // Each language's term for passphrase, then the other terms it must not switch to.
    const passphraseTerms: Record<string, [term: RegExp, otherTerms: RegExp]> = {
      ar: [/عبار\S+ (ال)?سري/, /(عبار|كلم)\S+ (ال)?مرور/],
      be: [/парольн\S+ фраз/i, /парол(?!ьн\S+ фраз)/i],
      bg: [/парол/i, /паролн\S+ фраз/i],
      ca: [/frases?( de pas)?/i, /contrasen/i],
      cs: [/hesl/i, /přístupov\S+ fráz/i],
      da: [/adgangssætning/i, /adgangskode/i],
      de: [/passphrase/i, /passwor/i],
      el: [/φράσ/i, /συνθηματικ|κωδικ/i],
      en: [/passphrase/i, /password/i],
      es: [/frases?( de contraseña)?/i, /(?<!frases? de )contraseña/i],
      et: [/paroolifraas/i, /parool(?!ifraas)/i],
      fi: [/tunnuslause/i, /sala(sana|lause)/i],
      fr: [/phrases?( secrètes?)?/i, /(phrase|mot)s? de passe/i],
      ga: [/ph?asfhrás/i, /pasfhoca|frása (focal )?faire|pharséal/i],
      he: [/משפטי? ה?סיסמה/, /(?<!משפטי? ה?)סיסמ|הצירוף|צירוף זה/],
      hr: [/lozin[kc]/i, /zapork|pristupn\S+ fraz/i],
      hu: [/jelmondat/i, /jelsz/i],
      is: [/aðgangsorð/i, /lykilorð|lykils?setning|aðgangssetning/i],
      it: [/passphrase/i, /password/i],
      ko: [/암호 문구/, /암호문|비밀번호/],
      lt: [/slaptažodin\S+ fraz/i, /slaptafraz|slaptažod(?!in\S+ fraz)/i],
      lv: [/paroles frāz/i, /parol(?!es frāz)|ieejas frāz/i],
      mt: [/frażi(jiet)?( sigriet[ai])?/i, /pass(frażi|phrase|word)|kelma sigrieta/i],
      nb: [/passordsetning/i, /passord(?!setning)|passfrase|nøkkelfrase/i],
      nl: [/wachtwoordzin/i, /wachtwoord(?!zin)|wachtzin/i],
      pl: [/hase?ł/i, /fraz\S* hasł/i],
      pt: [/frases?-passe/i, /senha|frase (secreta|de acesso)|palavra-passe/i],
      ro: [/fraz/i, /parol|expresi\S+ de acces/i],
      ru: [/парольн\S+ фраз/i, /парол(?!ьн\S+ фраз)/i],
      sk: [/hesl/i, /prístupov\S+ fráz/i],
      sl: [/gesl/i, /gesl\S* fraz/i],
      sv: [/lösenfras/i, /lösenord/i],
      uk: [/парольн\S+ фраз/i, /парол(?!ьн\S+ фраз)/i],
      'zh-CN': [/密码短语/, /密码(?!短语)|口令/],
    }
    it.each(languageCodes)('%s should keep one term for passphrase in the OpenPGP prompts', (code) => {
      const [term, otherTerms] = passphraseTerms[code]
      const text = (prompt: string) => String(resolveKey(locales[code], `settings.encryption.${prompt}`))
      expect([...passphrasePrompts, ...promptsNamingAPassword].filter(prompt => !term.test(text(prompt)))).toEqual([])
      expect(passphrasePrompts.filter(prompt => otherTerms.test(text(prompt)))).toEqual([])
    })

    // 암호문 means ciphertext; 암호 문구 means passphrase.
    it('names a passphrase, not ciphertext, in Korean', () => {
      const passphraseKeys = enKeys.filter(key => /passphrase/i.test(String(resolveKey(locales['en'], key))))
      expect(passphraseKeys.length).toBeGreaterThan(0)
      expect(passphraseKeys.filter(key => String(resolveKey(locales['ko'], key)).includes('암호문'))).toEqual([])
    })

    // vienpusis means one-way; ištisinis means end-to-end.
    it.each(['unlockDialogSetupTitle', 'unlockDialogTitle'])('names end-to-end, not one-way, encryption in the Lithuanian %s', (key) => {
      const title = resolveKey(locales['lt'], `settings.encryption.${key}`)
      expect(title).toContain('ištisinį šifravimą')
      expect(title).not.toMatch(/vienpus/i)
    })

    const setupAndUnlockTitles = ['unlockDialogSetupTitle', 'unlockDialogTitle']
    const dialogTitles = [...setupAndUnlockTitles, 'unlockDialogRestoreTitle']
    it.each([
      ...dialogTitles.map(key => ({ code: 'ga', key, term: 'criptiú ó cheann go ceann' })),
      ...dialogTitles.map(key => ({ code: 'bg', key, term: 'шифроването от край до край' })),
      ...setupAndUnlockTitles.map(key => ({ code: 'pl', key, term: 'szyfrowanie end-to-end' })),
      ...setupAndUnlockTitles.map(key => ({ code: 'ar', key, term: 'التشفير من طرف إلى طرف' })),
      { code: 'lt', key: 'unlockDialogRestoreTitle', term: 'ištisinį šifravimą' },
      { code: 'lt', key: 'openpgpLabel', term: 'ištisinis šifravimas' },
    ])('uses the established end-to-end encryption term in $code $key', ({ code, key, term }) => {
      expect(resolveKey(locales[code], `settings.encryption.${key}`)).toContain(term)
    })
  })

  // A locale is only really shipped once three lists agree: the JSON file exists,
  // `supportedLanguages` registers it with i18next, and the Settings picker offers it.
  // `ko` shipped registered-but-unlisted, so a Korean browser got a Korean UI while the
  // picker read "English" and no user could select Korean at all. Nothing checked that,
  // so CI was green. These assertions are that check.
  describe('locale registration parity', () => {
    const pickerCodes: string[] = languageNames.map(l => l.code)
    const registeredCodes: string[] = [...supportedLanguages]
    const registeredBaseCodes = registeredCodes.map(code => code.toLowerCase().split('-')[0])

    it('offers every registered language in the settings picker', () => {
      const unselectable = registeredCodes.filter(code => !pickerCodes.includes(code))
      expect(unselectable).toEqual([])
    })

    it('registers every language offered in the settings picker', () => {
      const unregistered = pickerCodes.filter(code => !registeredCodes.includes(code))
      expect(unregistered).toEqual([])
    })

    it('ships a locale file for every registered language', () => {
      const withoutTranslations = registeredCodes.filter(code => !languageCodes.includes(code))
      expect(withoutTranslations).toEqual([])
    })

    it('registers every locale file that ships', () => {
      const unregistered = languageCodes.filter(code => !registeredCodes.includes(code))
      expect(unregistered).toEqual([])
    })

    it('gives the picker a non-empty display name for every language', () => {
      const unnamed = languageNames.filter(l => !l.name.trim()).map(l => l.code)
      expect(unnamed).toEqual([])
    })

    // The service worker cannot run i18next, so it carries its own string table keyed by
    // base language. A locale missing there silently renders notifications in English.
    it('has a service-worker notification form for every registered base language', () => {
      const englishText = newMessagesText('en', 3)
      const fallingBackToEnglish = registeredCodes.filter(
        code => code !== 'en' && newMessagesText(code, 3) === englishText
      )
      expect(fallingBackToEnglish).toEqual([])
    })

    it('registers every service-worker notification base language', () => {
      const unregistered = serviceWorkerNotificationBaseLanguages.filter(
        code => !registeredBaseCodes.includes(code)
      )
      expect(unregistered).toEqual([])
    })
  })

  describe('interpolation', () => {
    it('should interpolate reconnecting status with seconds and attempt', () => {
      const result = testI18n.t('status.reconnectingIn', { seconds: 5, attempt: 2 })
      expect(result).toBe('Reconnecting in 5s (attempt 2)')
    })

    it('should interpolate version in about dialog', () => {
      const result = testI18n.t('about.version', { version: '1.2.3' })
      expect(result).toBe('Version 1.2.3')
    })

    it('should interpolate nickname in room tooltip', () => {
      const result = testI18n.t('rooms.asNickname', { nickname: 'TestUser' })
      expect(result).toBe('as TestUser')
    })
  })

  describe('plural forms for months/years ago', () => {
    it('should use singular form for French years', async () => {
      await testI18n.changeLanguage('fr')
      expect(testI18n.t('presence.yearsAgo', { count: 1 })).toBe('il y a 1 an')
      expect(testI18n.t('presence.yearsAgo', { count: 3 })).toBe('il y a 3 ans')
    })

    it('should use singular form for German months and years', async () => {
      await testI18n.changeLanguage('de')
      expect(testI18n.t('presence.monthsAgo', { count: 1 })).toBe('vor 1 Monat')
      expect(testI18n.t('presence.monthsAgo', { count: 6 })).toBe('vor 6 Monaten')
      expect(testI18n.t('presence.yearsAgo', { count: 1 })).toBe('vor 1 Jahr')
      expect(testI18n.t('presence.yearsAgo', { count: 2 })).toBe('vor 2 Jahren')
    })

    it('should use singular form for Spanish months and years', async () => {
      await testI18n.changeLanguage('es')
      expect(testI18n.t('presence.monthsAgo', { count: 1 })).toBe('hace 1 mes')
      expect(testI18n.t('presence.monthsAgo', { count: 5 })).toBe('hace 5 meses')
      expect(testI18n.t('presence.yearsAgo', { count: 1 })).toBe('hace 1 año')
      expect(testI18n.t('presence.yearsAgo', { count: 3 })).toBe('hace 3 años')
    })

    it('should use correct Polish plural forms for years', async () => {
      await testI18n.changeLanguage('pl')
      expect(testI18n.t('presence.yearsAgo', { count: 1 })).toBe('1 rok temu')
      expect(testI18n.t('presence.yearsAgo', { count: 2 })).toBe('2 lata temu')
      expect(testI18n.t('presence.yearsAgo', { count: 5 })).toBe('5 lat temu')
    })

    it('should use correct Czech plural forms for years', async () => {
      await testI18n.changeLanguage('cs')
      expect(testI18n.t('presence.yearsAgo', { count: 1 })).toBe('před 1 rokem')
      expect(testI18n.t('presence.yearsAgo', { count: 3 })).toBe('před 3 roky')
      expect(testI18n.t('presence.yearsAgo', { count: 5 })).toBe('před 5 lety')
    })

    it('should use abbreviated form for English (no plural distinction)', async () => {
      await testI18n.changeLanguage('en')
      expect(testI18n.t('presence.monthsAgo', { count: 1 })).toBe('1mo ago')
      expect(testI18n.t('presence.monthsAgo', { count: 6 })).toBe('6mo ago')
      expect(testI18n.t('presence.yearsAgo', { count: 1 })).toBe('1y ago')
      expect(testI18n.t('presence.yearsAgo', { count: 3 })).toBe('3y ago')
    })

    // `count` (numeric) drives i18next's plural-form selection; `displayCount`
    // (formatUnreadCount) is what actually gets interpolated into the template — real
    // call sites (roomTooltip.ts, JumpToLastReadPill, NewMessageMarker) always pass both.
    it('should use English singular and plural for unread messages', async () => {
      await testI18n.changeLanguage('en')
      expect(testI18n.t('rooms.unreadMessages', { count: 1, displayCount: '1' })).toBe('1 unread message')
      expect(testI18n.t('rooms.unreadMessages', { count: 37, displayCount: '37' })).toBe('37 unread messages')
    })

    it('should use French singular and plural for unread messages', async () => {
      await testI18n.changeLanguage('fr')
      expect(testI18n.t('rooms.unreadMessages', { count: 1, displayCount: '1' })).toBe('1 message non lu')
      expect(testI18n.t('rooms.unreadMessages', { count: 4, displayCount: '4' })).toBe('4 messages non lus')
    })

    it('should use correct Polish plural forms for unread messages', async () => {
      await testI18n.changeLanguage('pl')
      expect(testI18n.t('rooms.unreadMessages', { count: 1, displayCount: '1' })).toBe('1 nieprzeczytana wiadomość')
      expect(testI18n.t('rooms.unreadMessages', { count: 3, displayCount: '3' })).toBe('3 nieprzeczytane wiadomości')
      expect(testI18n.t('rooms.unreadMessages', { count: 12, displayCount: '12' })).toBe('12 nieprzeczytanych wiadomości')
    })

    // The store saturates at 999, and formatUnreadCount renders that
    // (and anything past it) as "999+" while `count` keeps driving plural selection.
    it('renders the capped displayCount for a saturated unread count (998/999/1000)', async () => {
      await testI18n.changeLanguage('en')
      expect(testI18n.t('rooms.unreadMessages', { count: 998, displayCount: '998' })).toBe('998 unread messages')
      expect(testI18n.t('rooms.unreadMessages', { count: 999, displayCount: '999+' })).toBe('999+ unread messages')
      expect(testI18n.t('rooms.unreadMessages', { count: 1000, displayCount: '999+' })).toBe('999+ unread messages')
    })

    // Korean has a single plural category, so both forms share one template — but it still
    // has to interpolate `displayCount` to get the cap, not the raw `count`.
    it('renders the capped displayCount in Korean too', async () => {
      await testI18n.changeLanguage('ko')
      expect(testI18n.t('rooms.unreadMessages', { count: 3, displayCount: '3' })).toBe('읽지 않은 메시지 3개')
      expect(testI18n.t('rooms.unreadMessages', { count: 1000, displayCount: '999+' })).toBe('읽지 않은 메시지 999+개')
      expect(testI18n.t('chat.newMessagesCount', { count: 1000, displayCount: '999+' })).toBe('새 메시지 999+개')
    })
  })

  describe('language switching', () => {
    it.each(languageCodes)('should switch to %s and resolve login.connect', async (code) => {
      await testI18n.changeLanguage(code)
      expect(testI18n.language).toBe(code)
      // Verify the key resolves to the locale value, not the raw key
      const value = testI18n.t('login.connect')
      expect(value).toBe(resolveKey(locales[code], 'login.connect'))
    })

    it('should fall back to English for unknown language', async () => {
      await testI18n.changeLanguage('ja')
      expect(testI18n.t('login.connect')).toBe('Connect')
    })
  })

  describe('translation content', () => {
    it.each(languageCodes)('%s: the unconfirmed-keys advice leads to the Try again button of both settings pages', async (code) => {
      await testI18n.changeLanguage(code)
      const advice = testI18n.t('settings.encryption.keysUnconfirmed')
      for (const label of ['settings.title', 'settings.categories.encryption', 'settings.encryption.omemoName', 'settings.encryption.openpgpName', 'contacts.encryption.tryAgain']) {
        expect(advice).toContain(testI18n.t(label))
      }
    })

    it('should have correct English translations for key UI elements', async () => {
      await testI18n.changeLanguage('en')
      expect(testI18n.t('sidebar.messages')).toBe('Messages')
      expect(testI18n.t('sidebar.rooms')).toBe('Rooms')
      expect(testI18n.t('presence.online')).toBe('Online')
      expect(testI18n.t('common.save')).toBe('Save')
      expect(testI18n.t('common.cancel')).toBe('Cancel')
    })

    it('should have correct French translations for key UI elements', async () => {
      await testI18n.changeLanguage('fr')
      expect(testI18n.t('sidebar.messages')).toBe('Messages')
      expect(testI18n.t('sidebar.rooms')).toBe('Salons')
      expect(testI18n.t('presence.online')).toBe('En ligne')
      expect(testI18n.t('common.save')).toBe('Enregistrer')
      expect(testI18n.t('common.cancel')).toBe('Annuler')
    })

    it('should have correct German translations for key UI elements', async () => {
      await testI18n.changeLanguage('de')
      expect(testI18n.t('sidebar.messages')).toBe('Nachrichten')
      expect(testI18n.t('sidebar.rooms')).toBe('Räume')
      expect(testI18n.t('presence.online')).toBe('Online')
      expect(testI18n.t('common.save')).toBe('Speichern')
      expect(testI18n.t('common.cancel')).toBe('Abbrechen')
    })

    it('should have correct Italian translations for key UI elements', async () => {
      await testI18n.changeLanguage('it')
      expect(testI18n.t('sidebar.messages')).toBe('Messaggi')
      expect(testI18n.t('sidebar.rooms')).toBe('Stanze')
      expect(testI18n.t('presence.online')).toBe('In linea')
      expect(testI18n.t('common.save')).toBe('Salva')
      expect(testI18n.t('common.cancel')).toBe('Annulla')
    })

    it('should have correct Polish translations for key UI elements', async () => {
      await testI18n.changeLanguage('pl')
      expect(testI18n.t('sidebar.messages')).toBe('Wiadomości')
      expect(testI18n.t('sidebar.rooms')).toBe('Pokoje')
      expect(testI18n.t('presence.online')).toBe('Dostępny')
      expect(testI18n.t('common.save')).toBe('Zapisz')
      expect(testI18n.t('common.cancel')).toBe('Anuluj')
    })

    it('should have correct Dutch translations for key UI elements', async () => {
      await testI18n.changeLanguage('nl')
      expect(testI18n.t('sidebar.messages')).toBe('Berichten')
      expect(testI18n.t('sidebar.rooms')).toBe('Groepen')
      expect(testI18n.t('presence.online')).toBe('Online')
      expect(testI18n.t('common.save')).toBe('Opslaan')
      expect(testI18n.t('common.cancel')).toBe('Annuleren')
    })

    it('should have correct Portuguese translations for key UI elements', async () => {
      await testI18n.changeLanguage('pt')
      expect(testI18n.t('sidebar.settings')).toBe('Definições')
      expect(testI18n.t('presence.online')).toBe('Online')
      expect(testI18n.t('common.save')).toBe('Guardar')
      expect(testI18n.t('common.cancel')).toBe('Cancelar')
    })

    it('should have correct Swedish translations for key UI elements', async () => {
      await testI18n.changeLanguage('sv')
      expect(testI18n.t('sidebar.messages')).toBe('Meddelanden')
      expect(testI18n.t('sidebar.rooms')).toBe('Rum')
      expect(testI18n.t('presence.online')).toBe('Online')
      expect(testI18n.t('common.save')).toBe('Spara')
      expect(testI18n.t('common.cancel')).toBe('Avbryt')
    })

    it('should have correct Norwegian translations for key UI elements', async () => {
      await testI18n.changeLanguage('nb')
      expect(testI18n.t('sidebar.messages')).toBe('Meldinger')
      expect(testI18n.t('sidebar.rooms')).toBe('Rom')
      expect(testI18n.t('presence.online')).toBe('Pålogget')
      expect(testI18n.t('common.save')).toBe('Lagre')
      expect(testI18n.t('common.cancel')).toBe('Avbryt')
    })

    it('should have correct Danish translations for key UI elements', async () => {
      await testI18n.changeLanguage('da')
      expect(testI18n.t('sidebar.messages')).toBe('Beskeder')
      expect(testI18n.t('sidebar.rooms')).toBe('Rum')
      expect(testI18n.t('presence.online')).toBe('Online')
      expect(testI18n.t('common.save')).toBe('Gem')
      expect(testI18n.t('common.cancel')).toBe('Annuller')
    })

    it('should have correct Finnish translations for key UI elements', async () => {
      await testI18n.changeLanguage('fi')
      expect(testI18n.t('sidebar.messages')).toBe('Viestit')
      expect(testI18n.t('sidebar.rooms')).toBe('Huoneet')
      expect(testI18n.t('presence.online')).toBe('Paikalla')
      expect(testI18n.t('common.save')).toBe('Tallenna')
      expect(testI18n.t('common.cancel')).toBe('Peruuta')
    })

    it('should have correct Bulgarian translations for key UI elements', async () => {
      await testI18n.changeLanguage('bg')
      expect(testI18n.t('sidebar.messages')).toBe('Съобщения')
      expect(testI18n.t('sidebar.rooms')).toBe('Стаи')
      expect(testI18n.t('presence.online')).toBe('На линия')
      expect(testI18n.t('common.save')).toBe('Запази')
      expect(testI18n.t('common.cancel')).toBe('Отказ')
    })

    it('should have correct Croatian translations for key UI elements', async () => {
      await testI18n.changeLanguage('hr')
      expect(testI18n.t('sidebar.messages')).toBe('Poruke')
      expect(testI18n.t('sidebar.rooms')).toBe('Sobe')
      expect(testI18n.t('presence.online')).toBe('Na mreži')
      expect(testI18n.t('common.save')).toBe('Spremi')
      expect(testI18n.t('common.cancel')).toBe('Odustani')
    })

    it('should have correct Slovak translations for key UI elements', async () => {
      await testI18n.changeLanguage('sk')
      expect(testI18n.t('sidebar.messages')).toBe('Správy')
      expect(testI18n.t('sidebar.rooms')).toBe('Miestnosti')
      expect(testI18n.t('presence.online')).toBe('Online')
      expect(testI18n.t('common.save')).toBe('Uložiť')
      expect(testI18n.t('common.cancel')).toBe('Zrušiť')
    })

    it('should have correct Slovenian translations for key UI elements', async () => {
      await testI18n.changeLanguage('sl')
      expect(testI18n.t('sidebar.messages')).toBe('Sporočila')
      expect(testI18n.t('sidebar.rooms')).toBe('Sobe')
      expect(testI18n.t('presence.online')).toBe('Na spletu')
      expect(testI18n.t('common.save')).toBe('Shrani')
      expect(testI18n.t('common.cancel')).toBe('Prekliči')
    })

    it('should have correct Lithuanian translations for key UI elements', async () => {
      await testI18n.changeLanguage('lt')
      expect(testI18n.t('sidebar.messages')).toBe('Žinutės')
      expect(testI18n.t('sidebar.rooms')).toBe('Kambariai')
      expect(testI18n.t('presence.online')).toBe('Prisijungęs')
      expect(testI18n.t('common.save')).toBe('Išsaugoti')
      expect(testI18n.t('common.cancel')).toBe('Atšaukti')
    })

    it('should have correct Latvian translations for key UI elements', async () => {
      await testI18n.changeLanguage('lv')
      expect(testI18n.t('sidebar.messages')).toBe('Ziņojumi')
      expect(testI18n.t('sidebar.rooms')).toBe('Istabas')
      expect(testI18n.t('presence.online')).toBe('Tiešsaistē')
      expect(testI18n.t('common.save')).toBe('Saglabāt')
      expect(testI18n.t('common.cancel')).toBe('Atcelt')
    })

    it('should have correct Estonian translations for key UI elements', async () => {
      await testI18n.changeLanguage('et')
      expect(testI18n.t('sidebar.messages')).toBe('Sõnumid')
      expect(testI18n.t('sidebar.rooms')).toBe('Toad')
      expect(testI18n.t('presence.online')).toBe('Võrgus')
      expect(testI18n.t('common.save')).toBe('Salvesta')
      expect(testI18n.t('common.cancel')).toBe('Tühista')
    })

    it('should have correct Irish translations for key UI elements', async () => {
      await testI18n.changeLanguage('ga')
      expect(testI18n.t('sidebar.messages')).toBe('Teachtaireachtaí')
      expect(testI18n.t('sidebar.rooms')).toBe('Seomraí')
      expect(testI18n.t('presence.online')).toBe('Ar líne')
      expect(testI18n.t('common.save')).toBe('Sábháil')
      expect(testI18n.t('common.cancel')).toBe('Cealaigh')
    })

    it('should have correct Maltese translations for key UI elements', async () => {
      await testI18n.changeLanguage('mt')
      expect(testI18n.t('sidebar.messages')).toBe('Messaġġi')
      expect(testI18n.t('sidebar.rooms')).toBe('Kmamar')
      expect(testI18n.t('presence.online')).toBe('Onlajn')
      expect(testI18n.t('common.save')).toBe('Issejvja')
      expect(testI18n.t('common.cancel')).toBe('Ikkanċella')
    })

    it('should have correct Icelandic translations for key UI elements', async () => {
      await testI18n.changeLanguage('is')
      expect(testI18n.t('sidebar.messages')).toBe('Skilaboð')
      expect(testI18n.t('sidebar.rooms')).toBe('Herbergi')
      expect(testI18n.t('presence.online')).toBe('Á netinu')
      expect(testI18n.t('common.save')).toBe('Vista')
      expect(testI18n.t('common.cancel')).toBe('Hætta við')
    })

    it('should have correct Russian translations for key UI elements', async () => {
      await testI18n.changeLanguage('ru')
      expect(testI18n.t('sidebar.messages')).toBe('Сообщения')
      expect(testI18n.t('sidebar.rooms')).toBe('Конференции')
      expect(testI18n.t('presence.online')).toBe('В сети')
      expect(testI18n.t('common.save')).toBe('Сохранить')
      expect(testI18n.t('common.cancel')).toBe('Отмена')
    })

    it('should have correct Belarusian translations for key UI elements', async () => {
      await testI18n.changeLanguage('be')
      expect(testI18n.t('sidebar.messages')).toBe('Паведамленні')
      expect(testI18n.t('sidebar.rooms')).toBe('Пакоі')
      expect(testI18n.t('presence.online')).toBe('У сетцы')
      expect(testI18n.t('common.save')).toBe('Захаваць')
      expect(testI18n.t('common.cancel')).toBe('Адмяніць')
    })

    it('should have correct Ukrainian translations for key UI elements', async () => {
      await testI18n.changeLanguage('uk')
      expect(testI18n.t('sidebar.messages')).toBe('Повідомлення')
      expect(testI18n.t('sidebar.rooms')).toBe('Кімнати')
      expect(testI18n.t('presence.online')).toBe('В мережі')
      expect(testI18n.t('common.save')).toBe('Зберегти')
      expect(testI18n.t('common.cancel')).toBe('Скасувати')
    })

    it('should have correct Simplified Chinese translations for key UI elements', async () => {
      await testI18n.changeLanguage('zh-CN')
      expect(testI18n.t('sidebar.messages')).toBe('消息')
      expect(testI18n.t('sidebar.rooms')).toBe('房间')
      expect(testI18n.t('presence.online')).toBe('在线')
      expect(testI18n.t('common.save')).toBe('保存')
      expect(testI18n.t('common.cancel')).toBe('取消')
    })
  })
})
