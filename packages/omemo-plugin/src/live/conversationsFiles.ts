import { randomBytes, randomUUID } from 'node:crypto'
import { decryptFile, encryptFile } from '@fluux/sdk/core'
import { expect } from 'vitest'
import type { LivePeer } from './messagingFixture'

function uploadUrl(raw: string) {
  const url = new URL(raw)
  if (url.origin !== 'https://localhost:45283' || !url.pathname.startsWith('/upload/') ||
    url.username || url.password || url.hash) throw new Error('Unexpected test upload URL')
  return url
}

export async function upload(fluux: LivePeer) {
  const original = randomBytes(32771)
  const { ciphertext, key, iv } = await encryptFile(original)
  const name = randomUUID() + '.bin'
  const slot = await fluux.slot({ name, size: ciphertext.length })
  const response = await fetch(uploadUrl(slot.putUrl), {
    method: 'PUT', redirect: 'error', body: Buffer.from(ciphertext),
    headers: { 'Content-Type': 'application/octet-stream', ...slot.headers },
  })
  expect(response.ok).toBe(true)
  const url = uploadUrl(slot.getUrl).href
  const body = 'FluuxFile' + randomUUID().replaceAll('-', '')
  const sent = await fluux.send({ to: 'legacy@localhost', body, attachment: {
    url, name, size: original.length, mediaType: 'application/octet-stream',
    encryption: { cipher: 'aes-256-gcm', key, iv },
  }, inspectExchange: true })
  expect(sent.code).toBeUndefined()
  expect(sent.id).toBeTruthy()
  expect(sent.captionId).toBeTruthy()
  return { sent, original, body }
}

export async function download(fluux: LivePeer, id: string, captionId: string, original: Buffer) {
  const file = await fluux.attachment({ peer: 'legacy@localhost', id, captionId })
  if (!file?.encryption) throw new Error('Missing decrypted OMEMO attachment reference')
  const response = await fetch(uploadUrl(file.url), { redirect: 'error' })
  expect(response.ok).toBe(true)
  const ciphertext = new Uint8Array(await response.arrayBuffer())
  expect(ciphertext.length).toBe(original.length + 16)
  const bytes = await decryptFile(ciphertext, file.encryption.key, file.encryption.iv)
  expect(original.equals(bytes)).toBe(true)
}
