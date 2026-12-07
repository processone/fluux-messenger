/**
 * The server side of SCRAM-SHA-1 (RFC 5802) for tests, written on node:crypto
 * independently of the client mechanism under test. Passwords must be ASCII:
 * neither side applies SASLprep.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'

const hmac = (key: Buffer, text: string) => createHmac('sha1', key).update(text).digest()

export interface ScramSha1Server {
  /** Answer the client-first message (gs2 header included) with the server-first message. */
  first(clientFirst: string): string
  /** Check the client-final message's proof and compute the server-final signature. */
  final(clientFinal: string): { proofValid: boolean; signature: string }
}

export function scramSha1Server(password: string, options: { salt?: Buffer; nonce?: string; iterations?: number } = {}): ScramSha1Server {
  const salt = options.salt ?? randomBytes(16)
  const nonce = options.nonce ?? randomBytes(18).toString('base64')
  const iterations = options.iterations ?? 4096
  let clientFirstBare = ''
  let serverFirst = ''
  return {
    first(clientFirst) {
      clientFirstBare = clientFirst.split(',').slice(2).join(',')
      const clientNonce = clientFirstBare.split(',').find(attr => attr.startsWith('r='))?.slice(2) ?? ''
      serverFirst = `r=${clientNonce}${nonce},s=${salt.toString('base64')},i=${iterations}`
      return serverFirst
    },
    final(clientFinal) {
      const proofAt = clientFinal.lastIndexOf(',p=')
      const authMessage = `${clientFirstBare},${serverFirst},${clientFinal.slice(0, proofAt)}`
      const salted = pbkdf2Sync(password, salt, iterations, 20, 'sha1')
      const clientKey = hmac(salted, 'Client Key')
      const storedKey = createHash('sha1').update(clientKey).digest()
      const clientSignature = hmac(storedKey, authMessage)
      const expectedProof = Buffer.from(clientKey.map((byte, i) => byte ^ clientSignature[i]))
      const proof = Buffer.from(clientFinal.slice(proofAt + 3), 'base64')
      return {
        proofValid: expectedProof.equals(proof),
        signature: hmac(hmac(salted, 'Server Key'), authMessage).toString('base64'),
      }
    },
  }
}
