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
    const id = addToast('error', t('login.savedPasswordNotErased'), 0)
    return () => removeToast(id)
  }, [kept, t])
}
