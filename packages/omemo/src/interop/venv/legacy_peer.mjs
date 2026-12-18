import { createInterface } from 'node:readline'
import { OmemoAccount, MemoryStore, b64encode, b64decode } from '../../../dist/index.js'

const protocol = 'legacy'
const options = { protocol }
const ownJid = 'alice@localhost'
const peerJid = 'bob@localhost'
const store = new MemoryStore()
if (process.argv[2]) {
  const { seed, pub } = JSON.parse(process.argv[2])
  const deviceId = (crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff) || 1
  await store.saveIdentity({ edSeed: Buffer.from(seed, 'hex'), edPub: Buffer.from(pub, 'hex'), deviceId })
}
const account = await OmemoAccount.create(store, (n) => crypto.getRandomValues(new Uint8Array(n)))
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
const bundleBytes = (bundle, convert) => ({
  ...bundle,
  ik: convert(bundle.ik), spk: convert(bundle.spk), spkSig: convert(bundle.spkSig),
  preKeys: bundle.preKeys.map(({ id, key }) => ({ id, key: convert(key) })),
})
const messageBytes = (message, convert, jid) => ({
  ...message,
  keys: message.keys.map((key) => ({ ...key, data: convert(key.data), jid })),
  payload: message.payload == null ? undefined : convert(message.payload),
  iv: message.iv == null ? undefined : convert(message.iv),
})

for await (const line of lines) {
  const command = JSON.parse(line)
  let response
  if (command.action === 'bundle') {
    response = { ...bundleBytes(await account.publishableBundleAsync(protocol), b64encode), deviceId: account.deviceId() }
  } else if (command.action === 'connect') {
    response = await account.processBundle(peerJid, command.bundle.deviceId, bundleBytes(command.bundle, b64decode), options)
  } else if (command.action === 'encrypt') {
    const content = new TextEncoder().encode(command.text)
    const message = await account.encrypt([{ jid: peerJid, deviceIds: [command.deviceId] }], content, options)
    response = messageBytes(message, b64encode, peerJid)
  } else if (command.action === 'decrypt') {
    const message = messageBytes(command.message, b64decode, ownJid)
    try {
      const content = await account.decrypt(peerJid, message.sid, message, { ...options, ownJid })
      response = { text: new TextDecoder('utf-8', { fatal: true }).decode(content) }
    } catch (error) {
      response = { error: error.code ?? error.message }
    }
  } else {
    throw new Error(`Unknown legacy interop action: ${command.action}`)
  }
  console.log(JSON.stringify(response))
}
