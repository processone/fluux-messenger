import assert from 'node:assert/strict'

// Prosody's file log is "date time source<TAB>level<TAB>message"; the source's last word is the connection.
export function checkProsodyLog(text, signIns, name) {
  const encrypted = new Set()
  let authenticated = 0
  for (const line of text.split('\n')) {
    const [source, , message] = line.split('\t')
    const connection = source?.split(' ').pop()
    if (message?.startsWith('Stream encrypted')) encrypted.add(connection)
    if (message?.startsWith('Authenticated as')) {
      // c2s_require_encryption makes this implied; the check shows the log order instead of assuming it.
      assert.ok(encrypted.has(connection), `${name}: an authentication came before the stream was encrypted`)
      authenticated += 1
    }
  }
  assert.equal(authenticated, signIns, `${name}: Prosody saw ${authenticated} authentications, the window ${signIns} sign-ins`)
  return { authenticated, streamsEncrypted: encrypted.size }
}
