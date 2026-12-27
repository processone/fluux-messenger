import { createStore } from 'zustand/vanilla'

/**
 * True once Android's store refused to erase the saved sign-in, until a later
 * erase or save it finishes replaces the record. Only keychain.ts sets it, as
 * each change finishes in the store's order; the sign-in form and the chat
 * view's toast (useSavedPasswordToast) show it. Kept for this launch only, and
 * apart from keychain.ts, which most tests replace.
 */
export const savedPasswordKept = createStore(() => false)
