import { concatBytes } from '../primitives/bytes'
import { bytesField, varintField } from '../primitives/protobuf'

const VERSION = 0x33
const MAC_LENGTH = 8
// Optional protobuf metadata appears only on a crossed start. Older v3 peers ignore it,
// while the existing ratchet MAC authenticates the exact bytes for peers that read it.
const CROSSED_ACK = 1048575

export function prefixKey(key: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(0x05), key)
}

export function stripKey(key: Uint8Array): Uint8Array {
  if (key.length !== 33 || key[0] !== 0x05) throw new Error('invalid legacy Curve25519 public key')
  return key.slice(1)
}

function checkVersion(bytes: Uint8Array): void {
  if ((bytes[0] >>> 4) !== 3) throw new Error('unsupported legacy Signal message version')
}

/** Read only uint32 and byte-string fields. The legacy schemas use no other wire types. */
function readFields(bytes: Uint8Array): Map<number, number | Uint8Array> {
  let off = 0
  function uint32(): number {
    let value = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes[off++]
      if (byte === undefined || (shift === 28 && byte > 15)) throw new Error('invalid legacy protobuf varint')
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error('invalid legacy protobuf varint')
  }
  const fields = new Map<number, number | Uint8Array>()
  while (off < bytes.length) {
    const tag = uint32()
    const field = tag >>> 3
    if (!field) throw new Error('invalid legacy protobuf field number')
    const type = tag & 7
    if (type === 0) {
      fields.set(field, uint32())
    } else if (type === 2) {
      const length = uint32()
      if (length > bytes.length - off) throw new Error('truncated legacy protobuf field')
      fields.set(field, bytes.slice(off, off + length))
      off += length
    } else {
      throw new Error('unsupported legacy protobuf field type')
    }
  }
  return fields
}

function uint(fields: Map<number, unknown>, id: number, fallback?: number): number {
  const value = fields.get(id) ?? fallback
  if (typeof value !== 'number') throw new Error(`missing or invalid legacy protobuf uint32 field ${id}`)
  return value
}

function bytes(fields: Map<number, unknown>, id: number): Uint8Array {
  const value = fields.get(id)
  if (!(value instanceof Uint8Array)) throw new Error(`missing or invalid legacy protobuf bytes field ${id}`)
  return value
}

export function encodeLegacyMessage(m: { dhPub: Uint8Array; n: number; pn: number; ciphertext: Uint8Array; crossedAck?: Uint8Array }): Uint8Array {
  const fields = [Uint8Array.of(VERSION), bytesField(1, prefixKey(m.dhPub)), varintField(2, m.n),
    varintField(3, m.pn), bytesField(4, m.ciphertext)]
  if (m.crossedAck) fields.push(bytesField(CROSSED_ACK, m.crossedAck))
  return concatBytes(...fields)
}

export function decodeLegacyMessage(message: Uint8Array) {
  checkVersion(message)
  const f = readFields(message.subarray(1))
  const ack = f.get(CROSSED_ACK)
  const crossedAck = ack instanceof Uint8Array && ack.length === 32 ? ack : undefined
  return { dhPub: stripKey(bytes(f, 1)), n: uint(f, 2), pn: uint(f, 3, 0), ciphertext: bytes(f, 4), crossedAck }
}

export function encodeLegacyAuth({ message, mac }: { message: Uint8Array; mac: Uint8Array }): Uint8Array {
  return concatBytes(message, mac)
}

export function decodeLegacyAuth(data: Uint8Array) {
  if (data.length <= MAC_LENGTH) throw new Error('truncated legacy authenticated message')
  return { message: data.subarray(0, -MAC_LENGTH), mac: data.subarray(-MAC_LENGTH) }
}

// Signal v3 PreKeySignalMessage. OMEMO addresses devices outside this protobuf; registrationId is unused.
export function encodeLegacyKeyExchange(m: { pkId: number; spkId: number; ik: Uint8Array; ek: Uint8Array; message: Uint8Array }): Uint8Array {
  return concatBytes(Uint8Array.of(VERSION), varintField(1, m.pkId), bytesField(2, prefixKey(m.ek)),
    bytesField(3, m.ik), bytesField(4, m.message), varintField(5, 0), varintField(6, m.spkId))
}

export function decodeLegacyKeyExchange(data: Uint8Array) {
  checkVersion(data)
  const f = readFields(data.subarray(1))
  const ik = bytes(f, 3)
  stripKey(ik)
  return { pkId: f.has(1) ? uint(f, 1) : undefined, spkId: uint(f, 6), ik, ek: stripKey(bytes(f, 2)), message: bytes(f, 4) }
}
