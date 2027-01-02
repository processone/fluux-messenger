import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { SessionRepairNotice } from './SessionRepairNotice'

const { confirm, manager } = vi.hoisted(() => {
  const confirm = vi.fn().mockResolvedValue(true)
  const offers = [{ conversation: 'room@conference.test', device: { jid: 'alice@test', deviceId: '123', version: 'legacy' } }]
  const manager = { getAccountJid: () => 'me@test', sessionRepairs: { snapshot: () => offers, subscribe: () => () => {}, confirm } }
  return { confirm, manager }
})
vi.mock('@fluux/sdk', () => ({ useXMPPContext: () => ({ client: { e2ee: manager } }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

it('requires explicit confirmation and scopes the notice to the account and room', async () => {
  const renderNotice = (account: string, conversation = 'room@conference.test') =>
    <SessionRepairNotice account={account} conversation={conversation} />
  const view = render(renderNotice('other@test'))
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(renderNotice('me@test', 'other-room@conference.test'))
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(renderNotice('me@test'))
  expect(screen.getByText(/alice@test/)).toBeVisible()
  fireEvent.click(screen.getByRole('button'))
  fireEvent.click(screen.getByText('common.cancel'))
  await waitFor(() => expect(screen.queryByText('common.cancel')).toBeNull())
  expect(confirm).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button'))
  fireEvent.click(screen.getByText('contacts.encryption.confirmRepair'))
  expect(confirm).toHaveBeenCalledExactlyOnceWith(manager.sessionRepairs.snapshot()[0])
})
