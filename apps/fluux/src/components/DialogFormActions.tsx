interface DialogFormActionsProps {
  cancelLabel: string
  submitLabel: string
  submitDisabled: boolean
  onCancel: () => void
}

export function DialogFormActions({ cancelLabel, submitLabel, submitDisabled, onCancel }: DialogFormActionsProps) {
  return (
    <div className="flex gap-2">
      <button
        type="button"
        onClick={onCancel}
        className="flex-1 px-4 py-2 text-fluux-text bg-fluux-bg rounded hover:bg-fluux-hover transition-colors"
      >
        {cancelLabel}
      </button>
      <button
        type="submit"
        disabled={submitDisabled}
        className="flex-1 px-4 py-2 text-fluux-text-on-accent bg-fluux-brand rounded hover:bg-fluux-brand/80 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        {submitLabel}
      </button>
    </div>
  )
}
