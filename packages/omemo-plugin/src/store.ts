import type { PluginStorage } from '@fluux/sdk'
import type { OmemoStore, IdentityRecord, SignedPreKeyRecord, SignedPreKeyRotationState, SignedPreKeyRotationStore, PreKeyRecord, SessionRecord, TrustRecord } from '@fluux/omemo'
import { b64encode, b64decode, SIGNED_PREKEY_PERIOD_MS } from '@fluux/omemo'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** Tag used to mark a base64-encoded Uint8Array field inside the JSON codec. */
interface EncodedBytes {
  __u8: string
}

function isEncodedBytes(v: unknown): v is EncodedBytes {
  return typeof v === 'object' && v !== null && typeof (v as { __u8?: unknown }).__u8 === 'string'
}

const toBytes = (o: unknown): Uint8Array =>
  enc.encode(JSON.stringify(o, (_k, v) => (v instanceof Uint8Array ? { __u8: b64encode(v) } : v)))

const fromBytes = <T>(b: Uint8Array): T =>
  JSON.parse(dec.decode(b), (_k, v) => (isEncodedBytes(v) ? b64decode(v.__u8) : v)) as T

const spkKey = (id: number) => `spk/${id}`
const rotationKey = 'omemo2/signed-prekeys'
const legacyRotationKey = 'legacy/signed-prekeys'
const legacySlot = spkKey(0x1_0000_0000 + 1)
type LegacyRecord = SignedPreKeyRotationState & { version: 1; deviceId: number; identity: string }

function validKey(key: SignedPreKeyRecord): boolean {
  return Number.isInteger(key?.id) && key.id > 0 && key.id <= 0x7fff_ffff &&
    key.priv instanceof Uint8Array && key.priv.length === 32 &&
    key.pub instanceof Uint8Array && key.pub.length === 32 &&
    key.signature instanceof Uint8Array && key.signature.length === 64
}

function validateLegacy(state: SignedPreKeyRotationState): void {
  const { active, pending, previous, confirmedAt, observedAt } = state
  const time = (n: number) => Number.isSafeInteger(n) && n >= 0
  if (!validKey(active) || (confirmedAt !== null && !time(confirmedAt)) ||
      (observedAt !== undefined && (!time(observedAt) || observedAt < (confirmedAt ?? 0))) ||
      (pending !== undefined && (!validKey(pending) || pending.id !== active.id + 1 || confirmedAt === null)) ||
      (previous !== undefined && (pending || !validKey(previous?.key) || previous.key.id !== active.id - 1 ||
        confirmedAt === null || !time(previous.expiresAt) || previous.expiresAt !== confirmedAt + SIGNED_PREKEY_PERIOD_MS))) {
    throw new Error('Invalid legacy signed prekey state')
  }
}

const pkKey = (id: number) => `pk/${id}`
const sessKey = (peer: string, deviceId: number) => `session/${peer}/${deviceId}`
const trustKey = (peer: string, deviceId: number) => `trust/${peer}/${deviceId}`

/**
 * `OmemoStore` implementation backed by a host-provided `PluginStorage`.
 *
 * `SessionRecord` is already an opaque `Uint8Array` (serialized Double-Ratchet
 * state), so it is written verbatim. Every other record holds `Uint8Array`
 * fields nested inside a plain object, so those are serialized with a small
 * JSON codec that base64-encodes `Uint8Array` values.
 */
export class PluginStorageOmemoStore implements OmemoStore {
  private readonly storage: PluginStorage

  constructor(storage: PluginStorage) { this.storage = storage }

  private async loadRecord<T>(key: string): Promise<T | null> {
    const bytes = await this.storage.get(key)
    return bytes ? fromBytes<T>(bytes) : null
  }

  private async saveRecord(key: string, record: unknown): Promise<void> {
    await this.storage.put(key, toBytes(record))
  }

  loadIdentity(): Promise<IdentityRecord | null> {
    return this.loadRecord<IdentityRecord>('identity')
  }

  saveIdentity(r: IdentityRecord): Promise<void> {
    return this.saveRecord('identity', r)
  }

  loadSignedPreKey(id: number): Promise<SignedPreKeyRecord | null> {
    return this.loadRecord<SignedPreKeyRecord>(spkKey(id))
  }

  saveSignedPreKey(id: number, r: SignedPreKeyRecord): Promise<void> {
    return this.saveRecord(spkKey(id), r)
  }

  readonly signedPreKeyRotation: SignedPreKeyRotationStore = {
    load: () => this.loadRecord<SignedPreKeyRotationState>(rotationKey),
    save: (state) => this.saveRecord(rotationKey, state),
    removeOriginal: async (check) => {
      if (!(await this.storage.get(spkKey(1)))) return
      check()
      await this.storage.delete(spkKey(1))
    },
  }

  readonly legacySignedPreKeyRotation: SignedPreKeyRotationStore = {
    load: async () => {
      const bytes = await this.storage.get(legacyRotationKey)
      const identity = await this.loadIdentity()
      if (!bytes && !identity?.legacyRotationMigrated) return null
      if (!bytes || !identity) throw new Error('Missing legacy signed prekey state')
      const record = fromBytes<LegacyRecord>(bytes)
      if (record.version !== 1 || record.deviceId !== identity.deviceId || record.identity !== b64encode(identity.edPub)) {
        throw new Error('Legacy signed prekey identity mismatch')
      }
      validateLegacy(record)
      return record
    },
    save: async state => {
      validateLegacy(state)
      const identity = await this.loadIdentity()
      if (!identity) throw new Error('Missing legacy identity')
      await this.saveRecord(legacyRotationKey, { ...state, version: 1, deviceId: identity.deviceId, identity: b64encode(identity.edPub) })
    },
    removeOriginal: async check => {
      // A crash between these writes must leave at least one readable copy.
      const identity = await this.loadIdentity()
      if (!identity || !await this.legacySignedPreKeyRotation.load()) throw new Error('Incomplete legacy migration')
      if (!identity.legacyRotationMigrated) {
        check()
        await this.saveIdentity({ ...identity, legacyRotationMigrated: true })
      }
      if (await this.storage.get(legacySlot)) {
        check()
        await this.storage.delete(legacySlot)
      }
    },
  }

  loadPreKey(id: number): Promise<PreKeyRecord | null> {
    return this.loadRecord<PreKeyRecord>(pkKey(id))
  }

  savePreKey(id: number, r: PreKeyRecord): Promise<void> {
    return this.saveRecord(pkKey(id), r)
  }

  async removePreKey(id: number): Promise<void> {
    await this.storage.delete(pkKey(id))
  }

  async listPreKeyIds(): Promise<number[]> {
    return (await this.storage.list('pk/'))
      .map((k) => Number(k.slice('pk/'.length)))
      .filter((n) => Number.isInteger(n))
  }

  async loadSession(peer: string, deviceId: number): Promise<SessionRecord | null> {
    return this.storage.get(sessKey(peer, deviceId))
  }

  async saveSession(peer: string, deviceId: number, s: SessionRecord, identityKey?: Uint8Array): Promise<void> {
    const base = sessKey(peer, deviceId)
    const identity = identityKey && Array.from(identityKey, (byte) => byte.toString(16).padStart(2, '0')).join('')
    await this.storage.put(identity ? `${base}/${identity}` : base, s)
  }

  async listSessions(peer: string, deviceId: number): Promise<SessionRecord[]> {
    const base = sessKey(peer, deviceId)
    const indexed = await this.storage.list(`${base}/`)
    const records = await Promise.all([...indexed, base].map((key) => this.storage.get(key)))
    return records.filter((record): record is SessionRecord => record !== null)
  }

  loadTrust(peer: string, deviceId: number): Promise<TrustRecord | null> {
    return this.loadRecord<TrustRecord>(trustKey(peer, deviceId))
  }

  saveTrust(peer: string, deviceId: number, t: TrustRecord): Promise<void> {
    return this.saveRecord(trustKey(peer, deviceId), t)
  }
}
