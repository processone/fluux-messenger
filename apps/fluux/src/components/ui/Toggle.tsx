interface ToggleProps {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  /**
   * Async-pending affordance: while true the toggle reads as "busy" rather
   * than "blocked" — it renders `cursor-wait` (taking precedence over the
   * `disabled` `cursor-not-allowed`) and ignores clicks. Carries the
   * `isToggling` state EncryptionSettings passes in.
   */
  loading?: boolean
  /** Native disabling a pending save would remove the user's keyboard focus. */
  preserveFocusWhileLoading?: boolean
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
}

export function Toggle({ checked, onChange, disabled = false, loading = false, preserveFocusWhileLoading = false, id, 'aria-label': ariaLabel, 'aria-describedby': ariaDescribedBy }: ToggleProps) {
  // `loading` implies non-interactive too: never fire onChange mid-operation.
  const inactive = disabled || loading
  // Off is an outline with a thumb in the same muted tone. No single fill shows
  // against both the card and a white thumb across the built-in themes.
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      disabled={disabled || (loading && !preserveFocusWhileLoading)}
      aria-disabled={inactive || undefined}
      aria-busy={loading || undefined}
      onClick={() => !inactive && onChange(!checked)}
      className={`relative w-9 h-5 rounded-full transition-colors flex-shrink-0 ${
        checked ? 'bg-fluux-brand' : 'ring-1 ring-inset ring-fluux-muted'
      } ${inactive ? 'opacity-50' : ''} ${
        loading ? 'cursor-wait' : inactive ? 'cursor-not-allowed' : 'cursor-pointer'
      }`}
    >
      <span
        className={`absolute top-0.5 start-0.5 size-4 rounded-full transition ${
          checked ? 'bg-white translate-x-4 rtl:-translate-x-4' : 'bg-fluux-muted scale-75'
        }`}
      />
    </button>
  )
}
