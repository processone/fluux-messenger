import { useEffect, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useToastStore } from '@/stores/toastStore'
import { savedPasswordKept } from '@/utils/savedPasswordNotice'

/**
 * The chat view's toast for a saved Android password the store refused to
 * erase, shown while that stays so: a later confirmed erase or save removes
 * it. The sign-in form shows the same state inline.
 */
export function useSavedPasswordToast() {
  const { t } = useTranslation()
  const kept = useSyncExternalStore(savedPasswordKept.subscribe, savedPasswordKept.getState)
  useEffect(() => {
    if (!kept) return
    const { addToast, removeToast } = useToastStore.getState()
    // Unwrapped toasts stop at three lines, which on a phone cuts off the
    // closing warning that clearing storage deletes all local data.
    const id = addToast('error', { text: t('login.savedPasswordNotErased'), wrap: true }, 0)
    return () => removeToast(id)
  }, [kept, t])
}
