/**
 * How long an upload may move no bytes and get no reply before it fails.
 * There is no limit on the whole transfer, so a large file on a slow link
 * finishes. The desktop transport keeps its own copy in `upload.rs`.
 */
export const UPLOAD_IDLE_TIMEOUT_MS = 60_000

export class UploadTimeoutError extends Error {
  constructor() {
    super('Upload timed out')
  }
}

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled')
  }
}

export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new UploadCancelledError()
}

/**
 * Settle with `work`, or reject as soon as `signal` aborts. Some steps (image
 * decoding, a slot request) cannot be interrupted, and Cancel must not wait for them.
 */
export function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new UploadCancelledError())
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
