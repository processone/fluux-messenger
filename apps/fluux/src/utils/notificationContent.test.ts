import { describe, expect, it } from 'vitest'
import type { Conversation, Message, Room, RoomMessage } from '@fluux/sdk'
import fixtures from '../../../../tests/fixtures/notification-content.json'
import de from '@/i18n/locales/de.json'
import en from '@/i18n/locales/en.json'
import fr from '@/i18n/locales/fr.json'
import { buildLocalMessageNotification, systemMessageNotificationTitle } from './localMessageNotification'
import { buildPushNotification, type PushPayloadData } from './pushNotificationCoalesce'

const locales: Record<string, unknown> = { de, en, fr }

const translator = (language: string) => (key: string, options?: Record<string, unknown>): string => {
  let value: unknown = locales[language]
  for (const part of key.split('.')) value = (value as Record<string, unknown>)[part]
  if (typeof value !== 'string') throw new Error(`Missing fixture translation: ${key}`)
  return value.replace(/{{(\w+)}}/g, (_, name: string) => String(options?.[name] ?? ''))
}

describe('shared notification content contract v1', () => {
  it('uses the supported fixture version and current localized words', () => {
    expect(fixtures.version).toBe(1)
    expect(fixtures.words).toEqual(en.notificationPreview)
  })
  for (const fixture of fixtures.cases) {
    if ('app' in fixture && fixture.app) {
      const input = fixture.app
      for (const web of [false, true]) it(`${fixture.id}: app ${web ? 'web' : 'native'}`, () => {
        const room = 'room' in input && input.room
        const name = 'name' in input ? input.name : room ? 'Team' : 'Alice'
        const common = { id: 'one', from: 'alice@example.test', timestamp: new Date(0), isOutgoing: false, ...input.message }
        const unreadCount = 'count' in input ? input.count : 1
        const target = room
          ? { kind: 'room' as const, entity: { jid: 'team@conference.example.test', name, unreadCount } as Room,
            message: { ...common, type: 'groupchat', roomJid: 'team@conference.example.test', nick: 'Alice' } as RoomMessage }
          : { kind: 'chat' as const, entity: { id: 'alice@example.test', name, unreadCount } as Conversation,
            message: { ...common, type: 'chat', conversationId: 'alice@example.test' } as Message }
        const language = 'language' in input ? input.language as string : 'en'
        const built = buildLocalMessageNotification(target, translator(language), language, web)
        const expected = web ? input.web : input.expected
        expect(built ? { title: built.title, body: built.body } : null).toEqual(expected)
        // FLM-431: ordinary iOS/macOS titles change, never the shared web/other-native policy.
        if (!web && built) {
          for (const os of ['ios', 'macos', 'android', 'windows', 'linux', 'unknown']) {
            const title = systemMessageNotificationTitle(target, built.title, os)
            expect(title).toBe((os === 'ios' || os === 'macos') && 'systemTitle' in input ? input.systemTitle : built.title)
          }
        }
      })
    }
    if ('push' in fixture && fixture.push) it(`${fixture.id}: service worker push`, () => {
      const input = fixture.push!
      const built = buildPushNotification(input.payload as PushPayloadData, {
        existingCount: input.existingCount ?? 0, isAndroid: false, locale: 'en',
      })
      expect({ title: built.title, body: built.options.body }).toEqual(input.expected)
    })
  }
})
