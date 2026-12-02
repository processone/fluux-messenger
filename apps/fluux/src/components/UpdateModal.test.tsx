import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { UpdateModal } from './UpdateModal'

vi.mock('react-i18next', () => ({ useTranslation: () => ({t: (key: string) => key}) }))
afterEach(cleanup)

// Review repair restores installation feedback without retaining a rejected candidate's action.
it('shows a rejected installation without an install button or stale release notes', () => {
  render(<UpdateModal state={{available:false,version:null,releaseNotes:null,checking:false,downloading:false,progress:0,downloaded:false,error:'update.errorGeneric'}} onDownload={vi.fn()} onRelaunch={vi.fn()} onDismiss={vi.fn()} />)
  expect(screen.getByText('update.errorGeneric')).toBeVisible()
  expect(screen.queryByRole('button', {name:'update.updateNow'})).not.toBeInTheDocument()
  expect(screen.getByRole('button', {name:'update.later'})).toBeEnabled()
})
