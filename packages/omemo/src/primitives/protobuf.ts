import { concatBytes } from './bytes'

const WIRE_VARINT = 0
const WIRE_LENGTH_DELIMITED = 2

function encodeVarint(n: number): Uint8Array {
  const out: number[] = []
  let v = n >>> 0
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return Uint8Array.from(out)
}

function tag(fieldNo: number, wireType: number): Uint8Array {
  return encodeVarint((fieldNo << 3) | wireType)
}

export function varintField(fieldNo: number, value: number): Uint8Array {
  return concatBytes(tag(fieldNo, WIRE_VARINT), encodeVarint(value))
}

export function bytesField(fieldNo: number, value: Uint8Array): Uint8Array {
  return concatBytes(tag(fieldNo, WIRE_LENGTH_DELIMITED), encodeVarint(value.length), value)
}
