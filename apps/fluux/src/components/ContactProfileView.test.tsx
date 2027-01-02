import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import i18next from 'i18next'
import { I18nextProvider } from 'react-i18next'
import type { Contact } from '@fluux/sdk'
import type { OmemoPeerIdentity } from '@fluux/omemo-plugin'
import en from '@/i18n/locales/en.json'
import { ContactProfileView } from './ContactProfileView'
import { useToastStore } from '@/stores/toastStore'
import { useContactSecurityRequestStore } from '@/stores/contactSecurityRequestStore'

const e2ee = vi.hoisted(() => ({
  setIdentityTrust: vi.fn(async () => {}),
  getOwnFingerprint: vi.fn<() => Promise<string | null>>(async () => 'OWN1234'),
}))

const encState = vi.hoisted(() => ({
  current: null as unknown,
  oneKey: {
    kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'ABCD1234', trust: 'verified',
    identityId: 'ABCD1234', canClearVerification: true,
    groups: [{
      protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true,
      identities: [{ id: 'ABCD1234', fingerprint: 'ABCD1234', trust: 'verified', usedForEncryption: true, allowedDecisions: ['tofu'] }],
    }],
  },
}))

vi.mock('@/hooks/useConversationEncryptionState', () => ({
  useConversationEncryptionState: () => encState.current ?? encState.oneKey,
}))

// Mock hooks used by ContactProfileView that aren't covered by the global
// @fluux/sdk mock in test-setup.ts
vi.mock('@fluux/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk')>()
  return {
    ...actual,
    useXMPPContext: () => ({
      client: {
        e2ee,
      },
    }),
    useBlocking: () => ({
      blockJid: vi.fn().mockResolvedValue(undefined),
      unblockJid: vi.fn().mockResolvedValue(undefined),
    }),
  }
})

vi.mock('@fluux/sdk/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk/react')>()
  return {
    ...actual,
    useConnectionStore: vi.fn((selector) => {
      const state = {
        status: 'online',
        jid: 'me@example.com',
        windowVisible: true,
      }
      return selector ? selector(state) : state
    }),
    useBlockingStore: vi.fn((selector) => {
      const state = { blockedJids: new Set<string>() }
      return selector ? selector(state) : state
    }),
    useLastActivity: vi.fn(),
  }
})

// Mock app-level stores
vi.mock('@/stores/conversationPlaintextOverrideStore', () => ({
  useConversationPlaintextOverrideStore: (selector: (s: { setForcedPlaintext: ReturnType<typeof vi.fn> }) => unknown) => {
    const state = { setForcedPlaintext: vi.fn() }
    return selector ? selector(state) : state
  },
}))

vi.mock('@/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks')>()
  return {
    ...actual,
    useWindowDrag: () => ({ dragRegionProps: {} }),
  }
})

const contact = {
  jid: 'sofia@process-one.net', name: 'Sofia', presence: 'online', subscription: 'both',
  groups: ['Team'],
} as Contact

const props = {
  contact,
  onStartConversation: vi.fn(),
  onRemoveContact: vi.fn(),
  onRenameContact: vi.fn(async () => {}),
  onFetchNickname: vi.fn(async () => null),
  onFetchProfileDetails: vi.fn(async () => ({ org: 'ProcessOne' })),
}

describe('ContactProfileView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    encState.current = null
  })

  it('shows the card grid and no tab bar', () => {
    render(<ContactProfileView {...props} />)
    expect(screen.getByText('Team')).toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
  })

  it('opens the security detail when the glance card is clicked', () => {
    render(<ContactProfileView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Verified and encrypted' }))
    expect(screen.getByText('Security details')).toBeInTheDocument()
  })

  // Issue #1452: Review keys on a conversation's held-keys notice lands on this contact's keys.
  it('opens the security detail when a conversation asked to review this contact\'s keys', () => {
    useContactSecurityRequestStore.getState().requestContactSecurity(contact.jid)
    render(<ContactProfileView {...props} />)
    expect(screen.getByText('Security details')).toBeInTheDocument()
    expect(useContactSecurityRequestStore.getState().jid).toBeNull()
  })

  it('does not open the security detail for a request about another contact', () => {
    useContactSecurityRequestStore.getState().requestContactSecurity('someone@example.com')
    render(<ContactProfileView {...props} />)
    expect(screen.queryByText('Security details')).not.toBeInTheDocument()
    useContactSecurityRequestStore.getState().clearContactSecurityRequest()
  })

  it.each([
    { localRead: 'unavailable', ownFingerprint: null },
    { localRead: 'delayed', ownFingerprint: 'eaeffb730583a2f32f27fc91c5007fdc5729fec41498adea7fdbb6ed75196648' },
  ])(
    'verifies the selected OMEMO device when the local fingerprint is $localRead',
    async ({ ownFingerprint }) => {
      const laptop: OmemoPeerIdentity = {
        id: '88394539', deviceId: 88394539, version: 'omemo2', label: 'Laptop',
        fingerprint: '7c92e1a3cbbe04ac8340a82dc0dcf21105d951d2e596fce43f986325795d4a1b',
        trust: 'tofu', usedForEncryption: true, allowedDecisions: ['verified'],
      }
      const phone: OmemoPeerIdentity = {
        id: '131988235', deviceId: 131988235, version: 'omemo2', label: 'Phone',
        fingerprint: '9c3d42223ae166a71633570dcb766366348e353bdc411628c550fe75e5cf9316',
        trust: 'unknown', usedForEncryption: false, allowedDecisions: ['verified'],
      }
      encState.current = {
        kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', trust: 'tofu',
        groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [phone, laptop] }],
      }
      let resolveOwn!: (fingerprint: string | null) => void
      e2ee.getOwnFingerprint.mockReturnValueOnce(new Promise((resolve) => { resolveOwn = resolve }))
      const i18n = i18next.createInstance()
      await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
      render(<I18nextProvider i18n={i18n}><ContactProfileView {...props} /></I18nextProvider>)
      fireEvent.click(screen.getByRole('button', { name: 'Encrypted, not verified' }))
      const laptopRow = screen.getByText('Laptop · OMEMO 2').closest<HTMLElement>('[data-testid="identity-row"]')!
      fireEvent.click(within(laptopRow).getByRole('button', { name: 'Trust' }))

      const heading = screen.getByRole('heading', { name: "Verify Sofia's OMEMO device" })
      const dialog = within(heading.closest('.fluux-glass')!)
      const peerFingerprint = dialog.getByText('7c92 e1a3 cbbe 04ac 8340 a82d c0dc f211 05d9 51d2 e596 fce4 3f98 6325 795d 4a1b')
      const confirm = dialog.getByRole('button', { name: 'Fingerprints match, verify' })
      expect(dialog.getByText('OMEMO 2 · Device ID 88394539')).toBeVisible()
      expect(dialog.getByText(/Compare every digit and letter/)).toBeVisible()
      expect(peerFingerprint).toBeVisible()
      expect(peerFingerprint).toHaveAttribute('dir', 'ltr')
      expect(dialog.queryByRole('textbox')).not.toBeInTheDocument()
      expect(dialog.queryByText('Your fingerprint')).not.toBeInTheDocument()
      expect(confirm).toBeEnabled()
      await act(async () => resolveOwn(ownFingerprint))
      if (ownFingerprint) {
        expect(dialog.getByText('eaef fb73 0583 a2f3 2f27 fc91 c500 7fdc 5729 fec4 1498 adea 7fdb b6ed 7519 6648')).toHaveAttribute('dir', 'ltr')
      } else {
        expect(dialog.queryByText('Your fingerprint')).not.toBeInTheDocument()
      }
      fireEvent.click(confirm)
      await waitFor(() => expect(e2ee.setIdentityTrust).toHaveBeenCalledExactlyOnceWith('omemo:2', contact.jid, '88394539', 'verified'))
    },
  )

  it('keeps the profile verification dialog open when saving is refused', async () => {
    const identity: OmemoPeerIdentity = {
      id: '88394539', deviceId: 88394539, version: 'omemo2', label: 'Laptop',
      fingerprint: '7c92e1a3cbbe04ac8340a82dc0dcf21105d951d2e596fce43f986325795d4a1b',
      trust: 'tofu', usedForEncryption: true, allowedDecisions: ['verified'],
    }
    encState.current = {
      kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', trust: 'tofu',
      groups: [{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: true, identities: [identity] }],
    }
    e2ee.setIdentityTrust.mockRejectedValueOnce(new Error('keys changed'))
    const i18n = i18next.createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    render(<I18nextProvider i18n={i18n}><ContactProfileView {...props} /></I18nextProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Encrypted, not verified' }))
    fireEvent.click(within(screen.getByTestId('identity-row')).getByRole('button', { name: 'Trust' }))
    const heading = screen.getByRole('heading', { name: "Verify Sofia's OMEMO device" })
    fireEvent.click(within(heading.closest('.fluux-glass')!).getByRole('button', { name: 'Fingerprints match, verify' }))
    await waitFor(() => expect(useToastStore.getState().toasts.some((toast) => toast.type === 'error' && toast.message === 'keys changed')).toBe(true))
    expect(screen.getByRole('heading', { name: "Verify Sofia's OMEMO device" })).toBeVisible()
  })

  it('removes a verification through the SDK for the key in use', async () => {
    render(<ContactProfileView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Verified and encrypted' }))
    fireEvent.click(screen.getByRole('button', { name: /removeVerification|Remove verification/ }))
    fireEvent.click(screen.getAllByRole('button', { name: /removeVerification|Remove verification/ }).at(-1)!)
    await waitFor(() => expect(e2ee.setIdentityTrust).toHaveBeenCalledWith('openpgp', contact.jid, 'ABCD1234', 'tofu'))
  })

  it('shows a failed trust decision to the person instead of dropping it', async () => {
    e2ee.setIdentityTrust.mockRejectedValueOnce(new Error('keys changed'))
    render(<ContactProfileView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Verified and encrypted' }))
    fireEvent.click(screen.getByRole('button', { name: /removeVerification|Remove verification/ }))
    fireEvent.click(screen.getAllByRole('button', { name: /removeVerification|Remove verification/ }).at(-1)!)
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some((t) => t.type === 'error' && t.message === 'keys changed')).toBe(true),
    )
  })

  it('still sends the decision for the key the dialog opened for when a second key arrives, so the SDK can refuse it visibly', async () => {
    const { rerender } = render(<ContactProfileView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Verified and encrypted' }))
    fireEvent.click(screen.getByRole('button', { name: /removeVerification|Remove verification/ }))
    // The contact now has two keys: no decision is offered and the state carries no key id.
    encState.current = { kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', fingerprint: 'ABCD1234', trust: 'tofu', partlyVerified: true }
    e2ee.setIdentityTrust.mockRejectedValueOnce(new Error('decision not allowed'))
    rerender(<ContactProfileView {...props} />)
    fireEvent.click(screen.getAllByRole('button', { name: /removeVerification|Remove verification/ }).at(-1)!)
    await waitFor(() => expect(e2ee.setIdentityTrust).toHaveBeenCalledWith('openpgp', contact.jid, 'ABCD1234', 'tofu'))
    await waitFor(() =>
      expect(useToastStore.getState().toasts.some((t) => t.type === 'error' && t.message === 'decision not allowed')).toBe(true),
    )
  })

  describe('keyboard focus when a key check replaces the pressed control', () => {
    const identity = encState.oneKey.groups[0].identities[0]
    const withDecision = (trust: string, decision: string) => ({
      ...encState.oneKey, trust, groups: [{ ...encState.oneKey.groups[0], identities: [{ ...identity, trust, allowedDecisions: [decision] }] }],
    })
    const press = (name: RegExp) => {
      const button = screen.getAllByRole('button', { name }).at(-1)!
      button.focus()
      fireEvent.click(button)
    }

    it.each([
      ['turning encryption off', encState.oneKey, /disableForContact|Disable encryption for this contact/, { kind: 'plaintextForced' }, /enableEncryption|Re-enable encryption/],
      ['turning encryption on', { kind: 'plaintextForced' }, /enableEncryption|Re-enable encryption/, { ...encState.oneKey, groups: [] }, /disableForContact|Disable encryption for this contact/],
      ['a trust decision', withDecision('tofu', 'untrusted'), /distrustButton|Don't trust this key/, withDecision('untrusted', 'tofu'), /trustButton|Trust this key/],
    ])('stays in the security details after %s, and Tab reaches what replaced it', (_action, before, pressed, after, next) => {
      useContactSecurityRequestStore.getState().requestContactSecurity(contact.jid)
      encState.current = before
      const { rerender } = render(<ContactProfileView {...props} />)
      const details = screen.getByRole('group', { name: 'Security details' })
      press(pressed)
      encState.current = { kind: 'checking' }
      rerender(<ContactProfileView {...props} />)
      expect(details).toHaveFocus()
      encState.current = after
      rerender(<ContactProfileView {...props} />)
      expect(details).toHaveFocus()
      fireEvent.keyDown(details, { key: 'Tab' })
      expect(within(details).getByRole('button', { name: next })).toHaveFocus()
    })

    it.each([
      ['keeps its own focus', false],
      ['loses its own focused control', true],
    ])('returns to the security details only once a confirmation in front closes, when that one %s', async (_name, lost) => {
      useContactSecurityRequestStore.getState().requestContactSecurity(contact.jid)
      const { rerender } = render(<ContactProfileView {...props} />)
      const details = screen.getByRole('group', { name: 'Security details' })
      press(/removeVerification|Remove verification/)
      const title = screen.getByRole('heading', { name: /removeVerification|Remove verification/ })
      const confirm = within(title.closest<HTMLElement>('.fluux-glass')!).getByRole('button', { name: /removeVerification|Remove verification/ })
      confirm.focus()
      if (lost) confirm.blur()
      encState.current = { kind: 'checking' }
      rerender(<ContactProfileView {...props} />)
      expect(lost ? document.body : confirm).toHaveFocus()
      fireEvent.click(confirm)
      await waitFor(() => expect(title).not.toBeInTheDocument())
      expect(e2ee.setIdentityTrust).toHaveBeenCalledExactlyOnceWith('openpgp', contact.jid, 'ABCD1234', 'tofu')
      expect(details).toHaveFocus()
      encState.current = withDecision('tofu', 'verified')
      rerender(<ContactProfileView {...props} />)
      fireEvent.keyDown(details, { key: 'Tab' })
      expect(within(details).getByRole('button', { name: /Verify fingerprint|verifyButton/ })).toHaveFocus()
    })

    it('leaves focus on a control the key check keeps', () => {
      useContactSecurityRequestStore.getState().requestContactSecurity(contact.jid)
      const { rerender } = render(<ContactProfileView {...props} />)
      screen.getByRole('button', { name: /disableForContact|Disable encryption for this contact/ }).focus()
      const back = screen.getAllByRole('button', { name: 'Back' }).at(-1)!
      back.focus()
      encState.current = { kind: 'checking' }
      rerender(<ContactProfileView {...props} />)
      expect(back).toHaveFocus()
    })
  })
})
