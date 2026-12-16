/**
 * Race a promise against a deadline, clearing the deadline's timer once the
 * race settles.
 *
 * A bare `Promise.race` with `setTimeout` leaves the timer pending after the
 * work finishes first: one stray timer per call, which keeps a Node host's
 * event loop alive until it fires.
 *
 * @param onDeadline - Produces the result when the deadline wins; throw from it
 *   to reject instead.
 */
export function raceDeadline<T, F>(
  promise: Promise<T>,
  ms: number,
  onDeadline: () => F,
): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<F>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onDeadline())
      } catch (error) {
        reject(error)
      }
    }, ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/** Stop waiting without transferring ownership of the work to this waiter. */
export function settleOnAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const abort = () => resolve(undefined)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
