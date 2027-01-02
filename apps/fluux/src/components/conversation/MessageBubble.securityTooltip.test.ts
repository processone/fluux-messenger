import { beforeAll, describe, expect, it } from 'vitest'
import i18next from 'i18next'
import en from '@/i18n/locales/en.json'
import fr from '@/i18n/locales/fr.json'
import { formatSecurityTooltip } from './MessageBubble'

const i18n = i18next.createInstance()

describe('formatSecurityTooltip', () => {
  beforeAll(async () => {
    // The app keeps i18next's default separators, so ':' separates namespaces here too.
    await i18n.init({ lng: 'en', resources: { en: { translation: en }, fr: { translation: fr } } })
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

  it('words a failed signature and an unchecked one in the reader language', () => {
    const notes = ['Signature did not verify', 'Sender key not cached — signature not checked']
    const shown = (lng: string) => formatSecurityTooltip(i18n.getFixedT(lng), { protocolId: 'openpgp', trust: 'untrusted', notes }).split('\n').slice(1)
    expect(shown('en')).toEqual(notes)
    expect(shown('fr')).toEqual(['La vérification de la signature a échoué', "Clé de l'expéditeur non enregistrée — signature non vérifiée"])
  })

  it.each([
    ['SequoiaPgpPlugin: signcrypt message contains no signature', 'Le message ne contient aucune signature'],
    ['IPC timeout after 30 s', 'IPC timeout after 30 s'],
  ])('shows the error note "%s" as "%s"', (note, expected) => {
    expect(formatSecurityTooltip(i18n.getFixedT('fr'), { protocolId: 'openpgp', trust: 'rejected', notes: [note] }).split('\n')[1]).toBe(expected)
  })
})
