import { beforeAll, describe, expect, it } from 'vitest'
import i18next from 'i18next'
import en from '@/i18n/locales/en.json'
import { formatSecurityTooltip } from './MessageBubble'

const i18n = i18next.createInstance()

describe('formatSecurityTooltip', () => {
  beforeAll(async () => {
    // The app keeps i18next's default separators, so ':' separates namespaces here too.
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  })

  it.each([
    ['omemo:2', 'Encrypted · OMEMO · trusted'],
    ['openpgp', 'Encrypted · OpenPGP · trusted'],
  ])('names the protocol of a message encrypted with %s', (protocolId, expected) => {
    expect(formatSecurityTooltip(i18n.t, { protocolId, trust: 'tofu' })).toBe(expected)
  })

  it('shows the id of a protocol it has no name for', () => {
    expect(formatSecurityTooltip(i18n.t, { protocolId: 'other:1', trust: 'tofu' })).toBe('Encrypted · other:1 · trusted')
  })
})
