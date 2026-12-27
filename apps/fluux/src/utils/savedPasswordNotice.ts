import { createStore } from 'zustand/vanilla'

/**
 * True while the latest Android erase of the saved sign-in in this launch went
 * unconfirmed. keychain.ts sets it, and clears it once a later erase or save
 * replaces the record; the sign-in form shows it. Kept apart from keychain.ts,
 * which most tests replace.
 */
export const savedPasswordKept = createStore(() => false)
