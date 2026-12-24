// App Attest — per-request ASSERTION verification + shared primitives.
//
// This is the hot path: it runs on EVERY /ocr/scan and uses WebCrypto only (no
// X.509 dependency), so it stays cheap and inside the Workers CPU budget. The
// heavy once-per-device ATTESTATION (cert chain to Apple's root) lives in
// ./attestation.mjs and reuses the helpers exported here.
//
// Device records live in KV (`ATTEST_KV`). New records start with the legacy
// { publicKeyB64(SPKI), signCount, createdAt } shape; first atomic use adds
// { atomicReplayEnabled, legacySignCountFloor } and fences legacy signCount.

const SIG_DIAGNOSTIC_REASONS = new Set(['der_sequence', 'der_integer', 'verify_false'])
const MAX_APP_ATTEST_SIGN_COUNT = 0xffffffff

export class AttestError extends Error {
  constructor(code, message, reason) {
    super(message)
    this.code = code
    this.name = 'AttestError'
    // This is an internal, allowlisted log discriminator only. Keep the public
    // error code stable and never carry key, assertion, or body-derived data.
    if (code === 'SIG' && SIG_DIAGNOSTIC_REASONS.has(reason)) this.reason = reason
  }
}

export class AttestReplayStoreError extends Error {
  constructor(reason) {
    super(reason)
    this.name = 'AttestReplayStoreError'
    this.reason = reason
  }
}

// ---- small encoders (shared with attestation.mjs) ---------------------------

export const b64ToBytes = (s) => {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(norm)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
export const bytesToB64 = (bytes) => {
  let bin = ''
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i])
  return btoa(bin)
}
export const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
export const concat = (...arrs) => {
  const total = arrs.reduce((n, a) => n + a.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const a of arrs) { out.set(a, off); off += a.length }
  return out
}
export const eq = (a, b) => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

// ---- minimal CBOR decoder (App Attest subset) -------------------------------

const MAX_CBOR_DEPTH = 32
const FORBIDDEN_CBOR_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function decodeCbor(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new AttestError('CBOR_BAD', 'empty or non-byte cbor input')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 0
  const requireBytes = (count) => {
    if (!Number.isSafeInteger(count) || count < 0 || pos + count > bytes.byteLength) {
      throw new AttestError('CBOR_BAD', 'truncated cbor input')
    }
  }
  const readArg = (info) => {
    if (info < 24) return info
    if (info === 24) { requireBytes(1); return view.getUint8(pos++) }
    if (info === 25) { requireBytes(2); const v = view.getUint16(pos); pos += 2; return v }
    if (info === 26) { requireBytes(4); const v = view.getUint32(pos); pos += 4; return v }
    if (info === 27) {
      requireBytes(8)
      const hi = view.getUint32(pos)
      const lo = view.getUint32(pos + 4)
      pos += 8
      const value = hi * 2 ** 32 + lo
      if (!Number.isSafeInteger(value)) {
        throw new AttestError('CBOR_BAD', 'cbor integer exceeds safe range')
      }
      return value
    }
    throw new AttestError('CBOR_BAD', `unsupported cbor arg ${info}`)
  }
  const read = (depth) => {
    if (depth > MAX_CBOR_DEPTH) {
      throw new AttestError('CBOR_BAD', 'cbor nesting exceeds depth limit')
    }
    requireBytes(1)
    const b = view.getUint8(pos++)
    const major = b >> 5
    const info = b & 0x1f
    switch (major) {
    case 0: return readArg(info)
    case 1: return -1 - readArg(info)
    case 2: {
      const len = readArg(info)
      requireBytes(len)
      const out = bytes.subarray(pos, pos + len)
      pos += len
      return out
    }
    case 3: {
      const len = readArg(info)
      requireBytes(len)
      const out = new TextDecoder().decode(bytes.subarray(pos, pos + len))
      pos += len
      return out
    }
    case 4: {
      const len = readArg(info)
      if (len > bytes.byteLength - pos) {
        throw new AttestError('CBOR_BAD', 'cbor array length exceeds remaining input')
      }
      const arr = []
      for (let i = 0; i < len; i++) arr.push(read(depth + 1))
      return arr
    }
    case 5: {
      const len = readArg(info)
      if (len * 2 > bytes.byteLength - pos) {
        throw new AttestError('CBOR_BAD', 'cbor map length exceeds remaining input')
      }
      const map = Object.create(null)
      for (let i = 0; i < len; i++) {
        const k = read(depth + 1)
        const v = read(depth + 1)
        const keyStr = String(k)
        if (FORBIDDEN_CBOR_MAP_KEYS.has(keyStr)) {
          throw new AttestError('CBOR_BAD', 'forbidden cbor map key')
        }
        map[k] = v
      }
      return map
    }
    case 7: return readArg(info)
    default: throw new AttestError('CBOR_BAD', `unsupported cbor major ${major}`)
    }
  }
  return read(0)
}

// ---- authenticatorData parsing (WebAuthn layout) ----------------------------

export function parseAuthData(authData) {
  if (!(authData instanceof Uint8Array) || authData.length < 37) {
    throw new AttestError('AUTHDATA_SHORT', 'authData too short')
  }
  const rpIdHash = authData.subarray(0, 32)
  const flags = authData[32]
  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0)
  let rest = { rpIdHash, flags, signCount }
  if (authData.length > 37) {
    if (authData.length < 55) {
      throw new AttestError('AUTHDATA_SHORT', 'attested credential data header truncated')
    }
    const aaguid = authData.subarray(37, 53)
    const credIdLen = new DataView(authData.buffer, authData.byteOffset + 53, 2).getUint16(0)
    if (55 + credIdLen > authData.length) {
      throw new AttestError('AUTHDATA_SHORT', 'credentialId length exceeds authData')
    }
    const credentialId = authData.subarray(55, 55 + credIdLen)
    const publicKeyCose = authData.subarray(55 + credIdLen)
    rest = { ...rest, aaguid, credentialId, publicKeyCose }
  }
  return rest
}

// COSE_Key (EC2, P-256) -> raw uncompressed point -> CryptoKey
export async function importCoseEcKey(coseBytes) {
  const cose = decodeCbor(coseBytes)
  const x = cose[-2]
  const y = cose[-3]
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
    throw new AttestError('COSE_BAD', 'invalid COSE EC2 public key')
  }
  const raw = concat(new Uint8Array([0x04]), x, y)
  return crypto.subtle.importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'])
}

// DER ECDSA (SEQUENCE { INTEGER r, INTEGER s }) -> raw 64-byte r||s.
// ES256's complete DER signature is always below 128 bytes, so non-short-form
// lengths are invalid here. Every malformed encoding remains the public SIG
// rejection rather than escaping as a generic Worker exception.
function derToRawEcdsa(der) {
  const sequenceError = (message) => new AttestError('SIG', message, 'der_sequence')
  const integerError = (message) => new AttestError('SIG', message, 'der_integer')
  let pos = 0

  if (der.length < 2 || der[pos++] !== 0x30) throw sequenceError('bad DER sequence')
  const sequenceLength = der[pos++]
  if ((sequenceLength & 0x80) !== 0) throw sequenceError('non-short DER sequence length')
  const sequenceEnd = pos + sequenceLength
  if (sequenceEnd !== der.length) throw sequenceError('DER sequence length mismatch')

  const readInt = () => {
    if (pos >= sequenceEnd || der[pos++] !== 0x02) throw integerError('bad DER integer tag')
    if (pos >= sequenceEnd) throw integerError('missing DER integer length')
    const length = der[pos++]
    if ((length & 0x80) !== 0 || length === 0 || pos + length > sequenceEnd) {
      throw integerError('bad DER integer length')
    }
    let value = der.subarray(pos, pos + length)
    pos += length
    if (value[0] & 0x80) throw integerError('negative DER integer')
    if (value.length > 1 && value[0] === 0x00) {
      if ((value[1] & 0x80) === 0) throw integerError('non-minimal DER integer')
      value = value.subarray(1)
    }
    if (value.length > 32) throw integerError('DER integer exceeds P-256 width')
    const out = new Uint8Array(32)
    out.set(value, 32 - value.length)
    return out
  }

  const r = readInt()
  const s = readInt()
  if (pos !== sequenceEnd) throw sequenceError('trailing DER signature data')
  return concat(r, s)
}

export const recordKey = (keyId) => `attest:${keyId}`

/**
 * Verify a per-request assertion against a registered key. Cheap (one ECDSA verify).
 *
 * @param {{ keyId: string, assertionB64: string, clientData: Uint8Array, appId: string, kv: KVNamespace, advanceSignCount: Function }} args
 * @returns {Promise<{ ok: true, deviceId: string }>}
 */
export async function verifyAssertion({
  keyId,
  assertionB64,
  clientData,
  appId,
  kv,
  advanceSignCount,
}) {
  const raw = await kv.get(recordKey(keyId))
  if (!raw) throw new AttestError('UNKNOWN_KEY', 'key not registered (attest first)')
  let record = JSON.parse(raw)
  const legacySignCountFloor = record.atomicReplayEnabled === true
    ? record.legacySignCountFloor
    : record.signCount
  if (
    !Number.isSafeInteger(legacySignCountFloor) ||
    legacySignCountFloor < 0 ||
    legacySignCountFloor > MAX_APP_ATTEST_SIGN_COUNT
  ) {
    throw new AttestReplayStoreError('invalid_counter_record')
  }

  const assertion = decodeCbor(b64ToBytes(assertionB64))
  const signature = assertion.signature
  const authData = assertion.authenticatorData
  if (!(signature instanceof Uint8Array) || !(authData instanceof Uint8Array)) {
    throw new AttestError('ASSERT_SHAPE', 'assertion missing signature/authenticatorData')
  }

  // The Secure Enclave signs nonce = SHA256(authenticatorData || clientDataHash)
  // as an ES256 *message*, so the ECDSA digest is SHA256(nonce). Hand WebCrypto
  // the nonce and let it apply that second hash. Passing authenticatorData ||
  // clientDataHash directly (digest = nonce, one hash short) rejects every
  // genuine Apple assertion — confirmed against node-app-attest and
  // devicecheck-appattest, and by production verify_false telemetry.
  const clientDataHash = await sha256(clientData)
  const nonce = await sha256(concat(authData, clientDataHash))

  const pubKey = await crypto.subtle.importKey(
    'spki', b64ToBytes(record.publicKeyB64),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
  )
  const rawSig = derToRawEcdsa(signature)
  const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, rawSig, nonce)
  if (!valid) throw new AttestError('SIG', 'assertion signature invalid', 'verify_false')

  const ad = parseAuthData(authData)
  const expectedRpId = await sha256(new TextEncoder().encode(appId))
  if (!eq(ad.rpIdHash, expectedRpId)) throw new AttestError('RPID', 'assertion rpIdHash mismatch')
  if (typeof advanceSignCount !== 'function') {
    throw new AttestReplayStoreError('counter_authority_unavailable')
  }
  if (ad.signCount <= legacySignCountFloor) {
    throw new AttestError('REPLAY', 'signCount not monotonic')
  }

  // Fence the legacy verifier before the first atomic advance. A previous
  // source version compares assertions directly with record.signCount; the
  // uint32 maximum makes that rollback fail closed instead of reopening an
  // assertion already consumed by the Durable Object. The original KV floor
  // remains explicit for one-way migration into the atomic authority.
  if (record.atomicReplayEnabled !== true) {
    record = {
      ...record,
      signCount: MAX_APP_ATTEST_SIGN_COUNT,
      atomicReplayEnabled: true,
      legacySignCountFloor,
    }
    try {
      await kv.put(recordKey(keyId), JSON.stringify(record))
    } catch {
      throw new AttestReplayStoreError('rollback_fence_write_failed')
    }
  }

  const advanced = await advanceSignCount({
    keyId,
    previousSignCount: legacySignCountFloor,
    signCount: ad.signCount,
  })
  if (advanced === false) throw new AttestError('REPLAY', 'signCount not monotonic')
  if (advanced !== true) throw new AttestReplayStoreError('invalid_counter_decision')

  return { ok: true, deviceId: keyId }
}
