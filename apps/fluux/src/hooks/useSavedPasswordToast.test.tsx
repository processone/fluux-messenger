import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useSavedPasswordToast } from './useSavedPasswordToast'
import { useToastStore } from '@/stores/toastStore'
import { savedPasswordKept } from '@/utils/savedPasswordNotice'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))

// FLM-2167 review: the chat view tells the person about a saved password
// Android refused to erase, in full through its data-loss warning, and stops
// once a later erase is confirmed, so it never advises clearing all data for
// a password that is gone.
describe('useSavedPasswordToast', () => {
  beforeEach(() => {
    savedPasswordKept.setState(false, true)
    useToastStore.setState({ toasts: [] })
  })

  it('shows the whole refused erase warning while it stands and removes it once the password is gone', () => {
    renderHook(() => useSavedPasswordToast())
    expect(useToastStore.getState().toasts).toEqual([])

    act(() => savedPasswordKept.setState(true, true))
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: 'login.savedPasswordNotErased', wrap: true }),
    ])

    act(() => savedPasswordKept.setState(false, true))
    expect(useToastStore.getState().toasts).toEqual([])
  })
})
