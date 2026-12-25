import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { TrustStateCompromisedBanner } from './TrustStateCompromisedBanner'
import { setOpenPGPTrustView, type OpenPGPTrustView } from '@/e2ee/openpgpTrustView'
import { useToastStore } from '@/stores/toastStore'
import type { TrustStateVerdict } from '@fluux/openpgp-plugin'

// Mock react-i18next — returns the key as the translation (avoids missing-key fallback noise)
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'en' },
  }),
}))

const navigate = vi.hoisted(() => vi.fn())
vi.mock('react-router', () => ({ useNavigate: () => navigate }))

// The OpenPGP plugin the banner asks to seal the trust state again, if any.
const sdk = vi.hoisted(() => ({ plugin: null as { resealTrustState(): Promise<void> } | null }))

// Mock @fluux/sdk — only useXMPPContext is needed by this component
vi.mock('@fluux/sdk', () => ({
  useXMPPContext: () => ({
    client: { e2ee: { getPlugin: () => sdk.plugin } },
  }),
}))

/** A plugin trust view whose verdict the test sets, as the plugin reports it. */
function pluginWithVerdict(initial: TrustStateVerdict) {
  let verdict = initial
  const listeners = new Set<(peers: readonly string[] | null) => void>()
  const view: OpenPGPTrustView = {
    getTrustState: () => verdict,
    getOwnKeyConflict: () => null,
    getKeyDecisions: () => ({}),
    subscribeTrustView: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  setOpenPGPTrustView(view, { onConversationSecurityChanged: () => () => {} })
  return {
    /** The plugin reports a trust change that leaves the verdict object as it was. */
    notify() {
      listeners.forEach((listener) => listener([]))
    },
    report(next: TrustStateVerdict) {
      verdict = next
      listeners.forEach((listener) => listener([]))
    },
  }
}

afterEach(() => {
  setOpenPGPTrustView(null)
  sdk.plugin = null
  navigate.mockReset()
  useToastStore.setState({ toasts: [] })
})

const silent: TrustStateVerdict['status'][] = ['uninitialized', 'sealed', 'pending-seal', 'awaiting-key']

describe('TrustStateCompromisedBanner', () => {
  it.each(silent)('renders nothing for status %s', (status) => {
    pluginWithVerdict({ status })
    const { container } = render(<TrustStateCompromisedBanner />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing before the plugin registers', () => {
    const { container } = render(<TrustStateCompromisedBanner />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the warning when the plugin reports the trust state compromised', () => {
    const plugin = pluginWithVerdict({ status: 'sealed' })
    render(<TrustStateCompromisedBanner />)
    expect(screen.queryByText('Check your OpenPGP trust decisions')).not.toBeInTheDocument()
    act(() => plugin.report({ status: 'compromised', details: ['verified peers differ'] }))
    expect(screen.getByText('Check your OpenPGP trust decisions')).toBeInTheDocument()
  })

  /** A person reaches the final step of the guide. */
  function openConfirmation() {
    fireEvent.click(screen.getByRole('button', { name: 'Show me how to check' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue to confirmation' }))
  }

  const save = () => screen.getByRole('button', { name: 'Save current decisions' })
  const acknowledge = () => screen.getByRole('checkbox', { name: /I've reviewed the decisions/ })

  it('opens the guide, not a repair, from the warning, and keeps diagnostics collapsed until asked', () => {
    const resealTrustState = vi.fn(() => Promise.resolve())
    sdk.plugin = { resealTrustState }
    pluginWithVerdict({ status: 'compromised', details: ['trust decisions differ'] })
    render(<TrustStateCompromisedBanner />)
    expect(screen.getByText('Check your OpenPGP trust decisions')).toBeInTheDocument()
    expect(screen.queryByText('Re-verify and continue')).not.toBeInTheDocument()
    expect(screen.queryByText('trust decisions differ')).not.toBeInTheDocument()
    const details = screen.getByRole('button', { name: 'Technical details' })
    expect(details).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(details)
    expect(details).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('trust decisions differ')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show me how to check' }))
    expect(screen.getByText(/OpenPGP fingerprint under Security details/)).toBeInTheDocument()
    expect(resealTrustState).not.toHaveBeenCalled()
  })

  it('never repairs when the person opens Contacts, goes back or keeps the warning', () => {
    const resealTrustState = vi.fn(() => Promise.resolve())
    sdk.plugin = { resealTrustState }
    pluginWithVerdict({ status: 'compromised' })
    render(<TrustStateCompromisedBanner />)
    fireEvent.click(screen.getByRole('button', { name: 'Show me how to check' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Contacts' }))
    expect(navigate).toHaveBeenCalledWith('/contacts')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    openConfirmation()
    fireEvent.click(screen.getByRole('button', { name: 'Keep warning' }))
    expect(screen.getByText('Check your OpenPGP trust decisions')).toBeInTheDocument()
    expect(resealTrustState).not.toHaveBeenCalled()
  })

  it('keeps Save disabled until the unchecked acknowledgement is ticked', () => {
    sdk.plugin = { resealTrustState: () => Promise.resolve() }
    pluginWithVerdict({ status: 'compromised' })
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    expect(acknowledge()).not.toBeChecked()
    expect(save()).toBeDisabled()
    fireEvent.click(acknowledge())
    expect(save()).toBeEnabled()
  })

  it('calls the repair once on a double click and shows success only once the plugin reports sealed', async () => {
    let finish!: () => void
    const plugin = pluginWithVerdict({ status: 'compromised' })
    const resealTrustState = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            plugin.report({ status: 'sealed' })
            resolve()
          }
        }),
    )
    sdk.plugin = { resealTrustState }
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    const saveButton = save()
    fireEvent.click(saveButton)
    fireEvent.click(saveButton)
    expect(resealTrustState).toHaveBeenCalledTimes(1)
    expect(useToastStore.getState().toasts).toEqual([])
    await act(async () => finish())
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'success', message: 'Current decisions saved as the new trusted record.' }),
    ])
  })

  it('keeps the warning and says so when the plugin returns without sealing', async () => {
    sdk.plugin = { resealTrustState: () => Promise.resolve() }
    pluginWithVerdict({ status: 'compromised' })
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    fireEvent.click(save())
    expect(await screen.findByRole('alert')).toHaveTextContent("Fluux didn't accept the current decisions")
    expect(useToastStore.getState().toasts).toEqual([])
    expect(acknowledge()).not.toBeChecked()
    expect(save()).toBeDisabled()
  })

  it('tells the person when the plugin cannot save decisions now instead of doing nothing', () => {
    sdk.plugin = null
    pluginWithVerdict({ status: 'compromised' })
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    fireEvent.click(save())
    expect(screen.getByRole('alert')).toHaveTextContent("OpenPGP can't save decisions right now")
  })

  it('asks for a fresh review when the verdict changes after the person ticked the box', () => {
    sdk.plugin = { resealTrustState: () => Promise.resolve() }
    const plugin = pluginWithVerdict({ status: 'compromised', details: ['trust decisions differ'] })
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    act(() => plugin.report({ status: 'compromised', details: ['verified peers differ'] }))
    expect(screen.getByText('Check your OpenPGP trust decisions')).toBeInTheDocument()
    openConfirmation()
    expect(acknowledge()).not.toBeChecked()
    expect(save()).toBeDisabled()
  })

  it('asks for a fresh review when the plugin reports a trust change that keeps the verdict object', () => {
    sdk.plugin = { resealTrustState: () => Promise.resolve() }
    const plugin = pluginWithVerdict({ status: 'compromised', details: ['trust decisions differ'] })
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    act(() => plugin.notify())
    expect(screen.getByText('Check your OpenPGP trust decisions')).toBeInTheDocument()
    openConfirmation()
    expect(acknowledge()).not.toBeChecked()
  })

  it('shows an unticked box and no old error when the confirmation is opened again', async () => {
    sdk.plugin = { resealTrustState: () => Promise.reject(new Error('refused once')) }
    pluginWithVerdict({ status: 'compromised' })
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    fireEvent.click(save())
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Keep warning' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show me how to check' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    openConfirmation()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(acknowledge()).not.toBeChecked()
    expect(save()).toBeDisabled()
  })

  it('still shows why the plugin refused when the verdict changed during the save', async () => {
    let refuse!: () => void
    const plugin = pluginWithVerdict({ status: 'compromised', details: ['a'] })
    sdk.plugin = {
      resealTrustState: () =>
        new Promise<void>((_, reject) => {
          refuse = () => reject(new Error('the trust state changed since you reviewed it'))
        }),
    }
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    fireEvent.click(save())
    act(() => plugin.report({ status: 'compromised', details: ['b'] }))
    await act(async () => refuse())
    expect(screen.getByRole('alert')).toHaveTextContent('the trust state changed since you reviewed it')
    expect(screen.getByText('Check your OpenPGP trust decisions')).toBeInTheDocument()
  })

  it('moves keyboard focus into the panel when the person goes back or keeps the warning', () => {
    sdk.plugin = { resealTrustState: () => Promise.resolve() }
    pluginWithVerdict({ status: 'compromised' })
    render(<TrustStateCompromisedBanner />)
    const alertHeading = () => screen.getByRole('heading', { name: 'Check your OpenPGP trust decisions' })
    expect(alertHeading()).not.toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Show me how to check' }))
    expect(screen.getByRole('heading', { name: /How to check/ })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(alertHeading()).toHaveFocus()
    openConfirmation()
    expect(screen.getByRole('heading', { name: /new reference/ })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Keep warning' }))
    expect(alertHeading()).toHaveFocus()
  })

  it('tells the person why the plugin refused to seal the trust state again', async () => {
    // As the plugin refuses while trust data of an earlier version waits to be moved.
    const refusal = new Error(
      'SequoiaPgpPlugin: trust decisions cannot be saved until the trust data of an earlier version is moved; restart the app to try again',
    )
    sdk.plugin = { resealTrustState: () => Promise.reject(refusal) }
    pluginWithVerdict({ status: 'compromised', details: ['trust decisions differ'] })
    render(<TrustStateCompromisedBanner />)
    openConfirmation()
    fireEvent.click(acknowledge())
    fireEvent.click(save())
    expect(await screen.findByRole('alert')).toHaveTextContent(refusal.message)
    expect(acknowledge()).not.toBeChecked()
    expect(save()).toBeDisabled()
  })
})
