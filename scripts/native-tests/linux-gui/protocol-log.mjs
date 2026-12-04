import { appendFile } from 'node:fs/promises'

export function createProtocolLog(path) {
  let pending = Promise.resolve()
  let failure
  return {
    write(event) {
      // Teardown can be much later: an unhandled rejection here would end the
      // worker before it can retain the journey error or close the session.
      pending = pending.then(() => failure ? undefined : appendFile(path, `${JSON.stringify(event)}\n`))
        .catch(error => { failure = error })
      return pending
    },
    async flush() {
      await pending
      if (failure) throw failure
    },
  }
}
