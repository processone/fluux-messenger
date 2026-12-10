import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/locales/en.json'
import fr from '@/i18n/locales/fr.json'
import { setPlatformForTesting } from '@/platform'
import { MinimumLevelSelect } from './MinimumConnectionLevel'
import { TlsLevelHelp } from './TlsLevelHelp'

let restore = () => {}
afterEach(() => restore())

async function view(child: React.ReactNode, language = 'en', host: Parameters<typeof setPlatformForTesting>[0] = { shell: 'desktop', os: 'macos' }) {
  restore = setPlatformForTesting(host)
  const i18n = createInstance()
  await i18n.init({ lng: language, resources: { en: { translation: en }, fr: { translation: fr } }, interpolation: { escapeValue: false } })
  return render(<I18nextProvider i18n={i18n}>{child}</I18nextProvider>)
}

// The approved inline-help design owns the wording and disclosure state, not TLS classification. The sentence on a
// trusted certificate states the self-signed plan's decision that it meets a minimum, compared fingerprint or not.
describe('TLS inline reference', () => {
  it.each([
    ['en', 'About TLS levels', 'These levels describe TLS between Fluux and your server, not end-to-end message encryption or connections between servers.', 'Levels 1–3 require verified server identity, an approved cipher suite and an approved key exchange method. In the desktop app, a certificate you trusted for the account counts too, even if you did not compare its fingerprint.', 'TLS 1.2 with classical key exchange.', 'TLS 1.3 with classical key exchange.', 'TLS 1.3 with hybrid post-quantum key exchange (classical and ML-KEM).', 'Level 0 warns about an obsolete algorithm; it isn’t a minimum you can choose.'],
    ['fr', 'À propos des niveaux TLS', 'Ces niveaux décrivent la liaison TLS entre Fluux et votre serveur, pas le chiffrement de bout en bout des messages ni les connexions entre serveurs.', 'Les niveaux 1 à 3 exigent une identité de serveur vérifiée ainsi qu’une suite cryptographique et une méthode d’échange de clés autorisées. Dans l’application de bureau, un certificat que vous avez approuvé pour le compte compte aussi, même si vous n’avez pas comparé son empreinte.', 'TLS 1.2 avec échange de clés classique.', 'TLS 1.3 avec échange de clés classique.', 'TLS 1.3 avec échange de clés hybride post-quantique (classique et ML-KEM).', 'Le niveau 0 signale un algorithme obsolète ; il ne peut pas être choisi comme minimum.'],
  ])('renders the approved %s live glossary only after expansion', async (language, title, ...copy) => {
    await view(<TlsLevelHelp />, language)
    const summary = screen.getByText(title)
    const details = summary.closest('details')!
    expect(details).not.toHaveAttribute('open')
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    for (const text of copy) expect(screen.getByText(text)).not.toBeVisible()
    fireEvent.click(summary)
    expect(details).toHaveAttribute('open')
    await waitFor(() => expect(summary).toHaveAttribute('aria-expanded', 'true'))
    for (const text of copy) expect(screen.getByText(text)).toBeVisible()
    expect(within(details).queryByRole('status')).toBeNull()
    expect(within(details).getAllByRole('term')).toHaveLength(3)
    fireEvent.click(summary)
    expect(details).not.toHaveAttribute('open')
    await waitFor(() => expect(summary).toHaveAttribute('aria-expanded', 'false'))
  })

  it.each([
    ['en', 'About minimum levels', 'If you set a minimum, Fluux blocks sign-in when the connection doesn’t meet it.', 'Keeps normal negotiation without adding a TLS level requirement.', 'Accepts levels 1, 2 and 3.', 'Accepts levels 2 and 3.', 'Accepts only level 3.', 'New choices depend on what this app build can enforce, not the current connection level.'],
    ['fr', 'À propos des niveaux minimaux', 'Si vous fixez un niveau minimal, Fluux refuse la connexion si le niveau requis n’est pas atteint.', 'Conserve la négociation habituelle sans imposer de niveau TLS.', 'Accepte les niveaux 1, 2 et 3.', 'Accepte les niveaux 2 et 3.', 'Accepte uniquement le niveau 3.', 'Les nouveaux choix dépendent des niveaux que cette version de Fluux peut imposer, pas du niveau de la connexion en cours.'],
  ])('keeps the approved %s rule inside an independent guide after a disabled picker', async (language, title, rule, ...copy) => {
    const onChange = vi.fn()
    await view(<MinimumLevelSelect value={2} disabled onChange={onChange} />, language)
    const select = screen.getByRole('combobox')
    expect(select).toBeDisabled()
    expect(select).toHaveValue('2')
    expect(within(select).queryByRole('option', { name: /3/ })).toBeNull()
    const summary = screen.getByText(title)
    const details = summary.closest('details')!
    const note = details.previousElementSibling!
    expect(note).toHaveTextContent(language === 'fr' ? fr.connectionMinimum.description : en.connectionMinimum.description)
    expect(screen.getByText(rule)).not.toBeVisible()
    fireEvent.click(summary)
    expect(details).toHaveAttribute('open')
    await waitFor(() => expect(summary).toHaveAttribute('aria-expanded', 'true'))
    expect(details.querySelector('summary + div > :first-child')).toHaveTextContent(rule)
    for (const text of copy) expect(screen.getByText(text)).toBeVisible()
    expect(within(details).getAllByRole('term')).toHaveLength(7)
    expect(within(details).queryByText(/Level 0|niveau 0/)).toBeNull()
    expect(select).toHaveValue('2')
    expect(onChange).not.toHaveBeenCalled()
  })

  // The phone certificate plan requires the administrator fingerprint and leaves the encryption floor in force.
  it.each([
    ['ios', 'en', false, 'About TLS levels', 'A certificate trusted for this account after matching the fingerprint from your server administrator counts as verified identity. The connection must still meet the encryption requirements of the level.'],
    ['android', 'fr', true, 'À propos des niveaux minimaux', 'Un certificat approuvé pour ce compte après vérification de l’empreinte fournie par votre administrateur de serveur compte comme identité vérifiée. La connexion doit toujours respecter les exigences de chiffrement du niveau.'],
  ] as const)('explains phone certificate identity on %s in %s', async (os, language, minimum, title, explanation) => {
    await view(<TlsLevelHelp minimum={minimum} />, language, { shell: 'mobile', os })
    const summary = screen.getByRole('button', { name: title })
    fireEvent.click(summary)
    expect(screen.getByText(explanation, { exact: false })).toBeVisible()
    expect(screen.queryByText((language === 'fr' ? fr : en).tlsHelp.requirements)).not.toBeInTheDocument()
  })

  it.each([false, true])('adds no web disclosure (minimum=%s)', async minimum => {
    const { container } = await view(<TlsLevelHelp minimum={minimum} />, 'en', { shell: 'web' })
    expect(container).toBeEmptyDOMElement()
  })
})
