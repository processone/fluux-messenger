import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/locales/en.json'
import { setPlatformForTesting } from '@/platform'
import { useGraphicsAccelerationStore, type GraphicsAccelerationStatus } from '@/stores/graphicsAccelerationStore'
import { GraphicsAccelerationBanner } from './GraphicsAccelerationBanner'
import { PerformanceSettings } from './settings-components/PerformanceSettings'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

const text = en.settings.graphicsAcceleration
const off: GraphicsAccelerationStatus = {
  enabled: false, accelerated: false, trial: false, automatic: false, fellBack: false, restartNeeded: false, decidedBy: null,
}
const trial = { ...off, enabled: true, accelerated: true, trial: true }

let native: GraphicsAccelerationStatus
let refuseSave = false
let restorePlatform: () => void
const i18n = createInstance()

beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } })
})
beforeEach(() => {
  native = off
  refuseSave = false
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  useGraphicsAccelerationStore.setState({ status: null, saveFailed: false, shownInSettings: false })
  invoke.mockReset().mockImplementation(async (command: string, args?: { enabled: boolean }) => {
    if (command === 'graphics_acceleration_status') return native
    if (command === 'graphics_acceleration_set' || command === 'graphics_acceleration_keep') {
      if (refuseSave) throw new Error('read-only')
      const enabled = args?.enabled ?? true
      native = { ...native, enabled, trial: false, restartNeeded: enabled !== native.accelerated }
      return native
    }
  })
})
afterEach(() => { cleanup(); restorePlatform() })

const toggle = () => screen.getByRole('switch', { name: text.label })
const commands = () => invoke.mock.calls.map(([command]) => command as string)

/** The banner is always mounted, and loads what the settings row shows. */
const app = (inSettings: boolean) => (
  <I18nextProvider i18n={i18n}>
    <GraphicsAccelerationBanner />
    <main>{inSettings && <PerformanceSettings />}</main>
  </I18nextProvider>
)
async function start(status: GraphicsAccelerationStatus, inSettings: boolean) {
  native = status
  const { rerender } = render(app(inSettings))
  await waitFor(() => expect(useGraphicsAccelerationStore.getState().status).toEqual(status))
  return { showSettings: (shown: boolean) => rerender(app(shown)) }
}
const open = (status: GraphicsAccelerationStatus) => start(status, true)
const openElsewhere = (status: GraphicsAccelerationStatus) => start(status, false)
const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name })[0]) })
}

describe('graphics acceleration setting', () => {
  it('reports the mounted page before anything else', async () => {
    await open(off)
    expect(commands()).toEqual(['graphics_acceleration_page_ready', 'graphics_acceleration_status'])
  })

  it('asks nothing of other platforms and shows nothing there', async () => {
    restorePlatform()
    restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
    render(<I18nextProvider i18n={i18n}><GraphicsAccelerationBanner /><PerformanceSettings /></I18nextProvider>)
    await act(async () => {})
    expect(invoke).not.toHaveBeenCalled()
    expect(screen.queryByRole('switch', { name: text.label })).not.toBeInTheDocument()
  })

  it('offers a restart once it is turned on, and restarts only on request', async () => {
    await open(off)
    expect(screen.queryByText(text.trialTitle)).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(toggle()) })
    expect(toggle()).toBeChecked()
    expect(screen.getByText(text.restartNeeded)).toBeVisible()
    expect(commands()).not.toContain('graphics_acceleration_restart')
    await click(en.update.restart)
    expect(commands()).toContain('graphics_acceleration_restart')
  })

  it.each([['the banner', false], ['Settings', true]])('stops asking once the user keeps it in %s', async (_, inSettings) => {
    const { showSettings } = await start(trial, inSettings)
    await click(text.keep)
    expect(commands()).toContain('graphics_acceleration_keep')
    for (const shown of [false, true]) {
      showSettings(shown)
      expect(screen.queryByText(text.trialTitle)).not.toBeInTheDocument()
    }
    expect(toggle()).toBeChecked()
  })

  it.each([
    ['question', trial, text.trialTitle],
    ['fallback notice', { ...off, fellBack: true }, text.fellBack],
  ])('shows the %s once: in Settings while the row is there, in the banner elsewhere', async (_, status, message) => {
    const { showSettings } = await openElsewhere(status)
    const row = () => within(screen.getByRole('main')).queryByText(message)
    expect(screen.getAllByText(message)).toHaveLength(1)
    expect(row()).not.toBeInTheDocument()
    showSettings(true)
    expect(screen.getAllByText(message)).toHaveLength(1)
    expect(row()).toBeVisible()
    showSettings(false)
    expect(screen.getAllByText(message)).toHaveLength(1)
    expect(row()).not.toBeInTheDocument()
  })

  it('still offers to keep it in Settings after the banner is dismissed', async () => {
    const { showSettings } = await openElsewhere(trial)
    await click(en.common.dismiss)
    expect(screen.queryByText(text.trialTitle)).not.toBeInTheDocument()
    showSettings(true)
    expect(screen.getByText(text.trialTitle)).toBeVisible()
    expect(commands()).not.toContain('graphics_acceleration_keep')
    await click(text.keep)
    expect(commands()).toContain('graphics_acceleration_keep')
  })

  it('turns it off, then restarts', async () => {
    await openElsewhere(trial)
    await click(text.turnOff)
    expect(invoke).toHaveBeenCalledWith('graphics_acceleration_set', { enabled: false })
    expect(commands().slice(-2)).toEqual(['graphics_acceleration_set', 'graphics_acceleration_restart'])
  })

  it('does not restart when turning it off could not be saved', async () => {
    const { showSettings } = await openElsewhere(trial)
    refuseSave = true
    await click(text.turnOff)
    expect(commands()).not.toContain('graphics_acceleration_restart')
    expect(screen.getByText(text.saveFailed)).toBeVisible()
    showSettings(true)
    expect(screen.getByText(text.saveFailed)).toBeVisible()
    expect(toggle()).toBeChecked()
  })

  it('explains a fallback until the user turns it on again', async () => {
    await open({ ...off, fellBack: true })
    expect(screen.getByText(text.fellBack)).toBeVisible()
    await act(async () => { fireEvent.click(toggle()) })
    expect(screen.queryByText(text.fellBack)).not.toBeInTheDocument()
  })

  it('names the variable that decides instead', async () => {
    await open({ ...off, enabled: true, decidedBy: 'FLUUX_GPU' })
    expect(screen.getByText(/^FLUUX_GPU is set in the environment/)).toBeVisible()
    expect(screen.queryByText(text.restartNeeded)).not.toBeInTheDocument()
    expect(toggle()).toBeEnabled()
  })

  it('explains a trial that Fluux started by itself, and only that one', async () => {
    const { showSettings } = await openElsewhere({ ...trial, automatic: true })
    expect(screen.getByText(text.trialAutomatic)).toBeVisible()
    expect(screen.getByText(text.trialDescription)).toBeVisible()
    showSettings(true)
    expect(screen.getByText(`${text.trialAutomatic} ${text.trialDescription}`)).toBeVisible()

    act(() => useGraphicsAccelerationStore.setState({ status: trial }))
    for (const shown of [true, false]) {
      showSettings(shown)
      expect(screen.queryByText(text.trialAutomatic, { exact: false })).not.toBeInTheDocument()
      expect(screen.getByText(text.trialDescription)).toBeVisible()
    }
  })

  it('says effects are drawn without the graphics card only while that is true', async () => {
    const note = en.settings.performance.softwareRenderingNote
    await open(off)
    expect(screen.getByText(note)).toBeVisible()
    act(() => useGraphicsAccelerationStore.setState({ status: { ...off, enabled: true, restartNeeded: true } }))
    expect(screen.getByText(note)).toBeVisible()
    act(() => useGraphicsAccelerationStore.setState({ status: { ...trial, trial: false } }))
    expect(screen.queryByText(note)).not.toBeInTheDocument()
  })
})
