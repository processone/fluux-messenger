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

  const shown = (lng: string, notes: string[]) =>
    formatSecurityTooltip(i18n.getFixedT(lng), { protocolId: 'openpgp', trust: 'untrusted', notes }).split('\n').slice(1)

  it('words a failed signature and an unchecked one in the reader language', () => {
    expect(shown('fr', ['Signature did not verify', 'Sender key not cached — signature not checked']))
      .toEqual(['La vérification de la signature a échoué', "Clé de l'expéditeur non enregistrée — signature non vérifiée"])
  })

  it('keeps every note as written in English', () => {
    const notes = [
      'Could not decrypt', 'Could not decrypt (malformed)', 'Could not decrypt (not-addressed)',
      'Could not decrypt (session needs repair)', 'Signature did not verify', 'Signature did not verify against sender key',
      'Sender key not cached — signature not checked', 'Signature verified but signer is not in the eligible key set',
      'Re-verification failed', 'SequoiaPgpPlugin: signcrypt message contains no signature',
      'WebOpenPGPPlugin: signcrypt signature did not verify against available sender key',
    ]
    expect(shown('en', notes)).toEqual(notes)
    // The same notes are all translated for other readers.
    expect(shown('fr', notes).filter((note, i) => note === notes[i])).toEqual([])
  })

  it.each([
    ['WebOpenPGPPlugin: signcrypt message contains no signature', 'WebOpenPGPPlugin: Le message ne contient aucune signature'],
    // Another producer's message is not ours to reword, even when it ends like one of our notes.
    ['Archive: Could not decrypt', 'Archive: Could not decrypt'],
    ['Archive: signcrypt message contains no signature', 'Archive: signcrypt message contains no signature'],
  ])('shows the error note "%s" as "%s"', (note, expected) => {
    expect(shown('fr', [note])).toEqual([expected])
  })
})
