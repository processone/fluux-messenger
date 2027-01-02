import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { E2EEPluginError } from '@fluux/sdk'
import { NoRecoveryAvailableError } from '@fluux/openpgp-plugin'
import { UnlockEncryptionDialog } from './UnlockEncryptionDialog'

const cachePassphrase = vi.fn()
const clearCachedPassphrase = vi.fn()
vi.mock('@fluux/openpgp-plugin', async importOriginal => ({
  ...(await importOriginal<typeof import('@fluux/openpgp-plugin')>()),
  cachePassphrase: (...a: unknown[]) => cachePassphrase(...a),
  clearCachedPassphrase: (...a: unknown[]) => clearCachedPassphrase(...a),
  getRememberPassphrasePreference: () => false,
  setRememberPassphrasePreference: vi.fn(),
}))

// i18n: return the key so we can assert by stable text fragments. `i18n` must
// be present too — BackupPassphraseDialog-style components that read
// `i18n.language` on mount would otherwise throw, silently defusing every
// assertion downstream of the render (the hollow-test pattern found in #1064).
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}))

function makeClient(unlock: ReturnType<typeof vi.fn>) {
  return {
    getJid: () => 'alice@example.com/web',
    e2ee: {
      getPlugin: () => ({
        // no hasNoLocalKey => dialog resolves to 'unlock' mode
        unlock,
      }),
    },
  } as unknown as Parameters<typeof UnlockEncryptionDialog>[0]['client']
}

beforeEach(() => {
  cachePassphrase.mockReset()
  clearCachedPassphrase.mockReset()
})

describe('a wrong passphrase', () => {
  const submit = async (passphrase: string) => {
    fireEvent.change(await screen.findByPlaceholderText('settings.encryption.unlockPassphrasePlaceholder'), {
      target: { value: passphrase },
    })
    fireEvent.click(screen.getByText('settings.encryption.unlockAction'))
  }

  it.each([
    ['wrong-passphrase', 'settings.encryption.wrongPassphrase'],
    ['wrong-passphrase-backup-unchecked', 'settings.encryption.wrongPassphraseBackupUnchecked'],
    ['wrong-passphrase-backup-unreadable', 'settings.encryption.wrongPassphrase settings.encryption.recoveryFailed'],
  ])('says what failed for %s, without the plugin detail, and allows a retry', async (code, message) => {
    const unlock = vi.fn().mockRejectedValueOnce(new E2EEPluginError('permanent', code, 'WebOpenPGPPlugin: wrong passphrase'))
      .mockResolvedValue({ recovered: false })
    const onClose = vi.fn()
    render(<UnlockEncryptionDialog client={makeClient(unlock)} onClose={onClose} />)

    await submit('not-the-passphrase')
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('WebOpenPGPPlugin')

    await submit('my-passphrase')
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(unlock).toHaveBeenLastCalledWith('my-passphrase')
  })

  it('leaves the text of a failure that is not about the passphrase', async () => {
    const unlock = vi.fn().mockRejectedValue(new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed'))
    render(<UnlockEncryptionDialog client={makeClient(unlock)} onClose={vi.fn()} />)

    await submit('my-passphrase')
    expect(await screen.findByText('Backup restore account changed')).toBeInTheDocument()
  })
})

describe('UnlockEncryptionDialog remember checkbox', () => {
  it('shows the checkbox in unlock mode', async () => {
    render(<UnlockEncryptionDialog client={makeClient(vi.fn())} onClose={vi.fn()} />)
    expect(await screen.findByText('settings.encryption.rememberPassphrase')).toBeTruthy()
  })

  it('caches the passphrase when the box is checked on confirm', async () => {
    const unlock = vi.fn().mockResolvedValue({ recovered: false })
    const onClose = vi.fn()
    render(<UnlockEncryptionDialog client={makeClient(unlock)} onClose={onClose} />)

    fireEvent.change(await screen.findByPlaceholderText('settings.encryption.unlockPassphrasePlaceholder'), {
      target: { value: 'my-passphrase' },
    })
    fireEvent.click(screen.getByLabelText('settings.encryption.rememberPassphrase'))
    fireEvent.click(screen.getByText('settings.encryption.unlockAction'))

    await waitFor(() => expect(unlock).toHaveBeenCalledWith('my-passphrase'))
    expect(cachePassphrase).toHaveBeenCalledWith('alice@example.com', 'my-passphrase')
    expect(clearCachedPassphrase).not.toHaveBeenCalled()
  })

  it('clears any prior cache when confirming with the box unchecked', async () => {
    const unlock = vi.fn().mockResolvedValue({ recovered: false })
    render(<UnlockEncryptionDialog client={makeClient(unlock)} onClose={vi.fn()} />)

    fireEvent.change(await screen.findByPlaceholderText('settings.encryption.unlockPassphrasePlaceholder'), {
      target: { value: 'my-passphrase' },
    })
    fireEvent.click(screen.getByText('settings.encryption.unlockAction'))

    await waitFor(() => expect(clearCachedPassphrase).toHaveBeenCalledWith('alice@example.com'))
    expect(cachePassphrase).not.toHaveBeenCalled()
  })
})

// A failed probe used to select `setup` — inviting a user whose local key
// is gone to generate a NEW key while a backup may sit on the server. A
// wrong `restore` guess only degrades to NoRecoveryAvailableError, which
// this dialog already handles; a wrong `setup` guess risks forking the
// identity. The asymmetry is why `unknown` must mean restore.
describe('inconclusive backup probe', () => {
  function clientWith(probe: 'present' | 'absent' | 'unknown') {
    return {
      e2ee: {
        getPlugin: (name: string) =>
          name === 'openpgp'
            ? { hasNoLocalKey: async () => true, probeSecretKeyBackup: async () => probe }
            : null,
      },
    } as unknown as Parameters<typeof UnlockEncryptionDialog>[0]['client']
  }

  it('offers restore, not setup, when the probe is inconclusive', async () => {
    render(<UnlockEncryptionDialog client={clientWith('unknown')} onClose={() => {}} />)

    expect(
      await screen.findByText('settings.encryption.unlockDialogRestoreTitle'),
    ).toBeInTheDocument()
    expect(
      screen.queryByText('settings.encryption.unlockDialogSetupTitle'),
    ).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('settings.encryption.restorePassphrasePlaceholder')).toBeInTheDocument()
  })

  it('offers setup when the server confirms there is no backup', async () => {
    // Control test: proves the fixture can reach setup mode, so the
    // assertions above discriminate between two live outcomes rather than
    // asserting a constant.
    render(<UnlockEncryptionDialog client={clientWith('absent')} onClose={() => {}} />)

    expect(
      await screen.findByText('settings.encryption.unlockDialogSetupTitle'),
    ).toBeInTheDocument()
    expect(screen.getAllByPlaceholderText('settings.encryption.unlockPassphrasePlaceholder')).toHaveLength(2)
    expect(screen.getByText('settings.encryption.unlockConfirmPassphraseLabel')).toBeInTheDocument()
  })

  it('names the restore field by the backup passphrase it asks for', async () => {
    render(<UnlockEncryptionDialog client={clientWith('present')} onClose={() => {}} />)

    expect(
      await screen.findByLabelText('settings.encryption.identityChoice.restorePassphraseLabel'),
    ).toHaveAttribute('name', 'passphrase')
  })

  it('names the passphrase and its confirmation by their own labels', async () => {
    render(<UnlockEncryptionDialog client={clientWith('absent')} onClose={() => {}} />)

    expect(
      await screen.findByLabelText('settings.encryption.unlockConfirmPassphraseLabel'),
    ).toHaveAttribute('name', 'confirm-passphrase')
    expect(
      screen.getByLabelText('settings.encryption.restorePassphraseLabel'),
    ).toHaveAttribute('name', 'passphrase')
  })
})

describe('UnlockEncryptionDialog import from file', () => {
  const file = '-----BEGIN PGP PRIVATE KEY BLOCK-----\n'

  /** Opens the dialog, fails to unlock with no backup to fall back on, and chooses a key file. */
  async function chooseKeyFile() {
    const importKeyFromFile = vi.fn().mockResolvedValue({ fingerprint: 'ab'.repeat(20) })
    const plugin = {
      unlock: vi.fn().mockRejectedValue(new NoRecoveryAvailableError(true)),
      pickKeyFile: vi.fn().mockResolvedValue(file),
      importKeyFromFile,
    }
    const client = { getJid: () => 'alice@example.com/web', e2ee: { getPlugin: () => plugin } } as unknown as
      Parameters<typeof UnlockEncryptionDialog>[0]['client']
    const onClose = vi.fn()
    render(<UnlockEncryptionDialog client={client} onClose={onClose} />)

    fireEvent.change(screen.getByPlaceholderText('settings.encryption.unlockPassphrasePlaceholder'), { target: { value: 'typed to unlock' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.unlockAction' }))
    fireEvent.click(await screen.findByRole('button', { name: 'settings.encryption.importFileAction' }))
    const field = await screen.findByPlaceholderText('settings.encryption.keyFilePassphrasePlaceholder')
    return { importKeyFromFile, onClose, field }
  }

  it.each([
    ['with spaces around it', '  the passphrase of this key '],
    ['made only of spaces', '   '],
  ])('asks for the passphrase of the chosen file, %s, instead of trying the one typed to unlock', async (_kind, filePassphrase) => {
    const { importKeyFromFile, onClose, field } = await chooseKeyFile()
    expect(importKeyFromFile).not.toHaveBeenCalled()
    // Every space in a key's own passphrase is part of it.
    fireEvent.change(field, { target: { value: filePassphrase } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.encryption.importFileAction' }))

    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
    expect(importKeyFromFile).toHaveBeenCalledExactlyOnceWith(file, filePassphrase)
  })

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))],
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
  ])('names the prompt as a dialog and returns to the import button on %s', async (_way, leave) => {
    const { onClose } = await chooseKeyFile()
    expect(screen.getByRole('dialog', { name: 'settings.encryption.importFileDialogTitle' })).toBeInTheDocument()
    leave()
    expect(await screen.findByRole('dialog', { name: 'settings.encryption.unlockDialogTitle' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.encryption.importFileAction' })).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()
  })
})
