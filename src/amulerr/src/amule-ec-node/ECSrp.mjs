'use strict'

/**
 * SRP-6a for EC authentication, verifier format v1.
 *
 * Adapted to ESM from got3nks/amule-ec-node v3.0.0
 * (https://github.com/got3nks/amule-ec-node).
 *
 * MIT License
 *
 * Copyright (c) got3nks
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Specified in docs/EC_SRP.md. The daemon keeps a verifier rather than a
 * password-equivalent digest, so the proof reveals nothing an eavesdropper or a
 * fake core can crack offline. Cross-checked against the aMule team's own
 * reference vectors in unittests/tests/ECSRPVector.py.
 */

import crypto from 'node:crypto'

/** RFC 5054 appendix A, 3072-bit group. */
const N = BigInt(
  '0x' +
    ('FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74' +
      '020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437' +
      '4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
      'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05' +
      '98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB' +
      '9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
      'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718' +
      '3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33' +
      'A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
      'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864' +
      'D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2' +
      '08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF'),
)

const g = 5n
const PAD_LEN = 384 // the exact width of N, and of A, B and v on the wire
const SALT_LEN = 16
const PROOF_LEN = 32
const SCRYPT = { N: 32768, r: 8, p: 1, dkLen: 32 }
/** v1 is this profile and no other: 01 0f 08 01. */
const PROFILE = Buffer.from([1, 15, 8, 1])

/** EC_TAG_SRP_CREDENTIAL: which secret the client is proving. */
const CREDENTIAL = Object.freeze({
  PASSWORD: 0,
  API_TOKEN: 1,
  WEB_TOKEN: 2,
})

function sha256(...parts) {
  return crypto.createHash('sha256').update(Buffer.concat(parts)).digest()
}

function hmac(key, ...parts) {
  return crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest()
}

/** Big-endian, exactly PAD_LEN bytes. A short or long encoding is refused on the wire. */
function pad(value) {
  const hex = value.toString(16).padStart(PAD_LEN * 2, '0')
  if (hex.length !== PAD_LEN * 2)
    throw new Error('SRP value does not fit in 384 bytes')
  return Buffer.from(hex, 'hex')
}

function toBigInt(buf) {
  return buf.length === 0 ? 0n : BigInt('0x' + buf.toString('hex'))
}

function modPow(base, exponent, modulus) {
  let result = 1n
  let b = base % modulus
  let e = exponent
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus
    b = (b * b) % modulus
    e >>= 1n
  }
  return result
}

/** k = H(PAD(N) || PAD(g)), fixed for the group. */
const k = toBigInt(sha256(pad(N), pad(g)))

/**
 * The 16 raw bytes that seed the KDF.
 *
 * For a password that is the MD5 digest itself, not its hex text. A spawned
 * helper's token is already 16 raw bytes and is not hashed again.
 */
function passwordSeed(password) {
  return crypto.createHash('md5').update(password).digest()
}

function tokenSeed(tokenHex) {
  const seed = Buffer.from(tokenHex, 'hex')
  if (seed.length !== 16) throw new Error('An EC token must decode to 16 bytes')
  return seed
}

/**
 * x = integer(scrypt(seed, salt)). The 32 MiB ROMix array needs maxmem raised:
 * Node's default is exactly at the limit and throws.
 */
function deriveX(seed, salt) {
  const dk = crypto.scryptSync(seed, salt, SCRYPT.dkLen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  })
  return toBigInt(dk)
}

/**
 * C = 01 || credential || 0f || 08 || 01 || salt || len(T) || T || PAD(A) || PAD(B)
 *
 * T is the only variable-length field, so it carries a four-byte network-order
 * length and nothing needs a terminator.
 */
function proofContext({ credential, salt, transcript, A, B }) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(transcript.length, 0)
  return Buffer.concat([
    Buffer.from([PROFILE[0], credential, PROFILE[1], PROFILE[2], PROFILE[3]]),
    salt,
    length,
    transcript,
    pad(A),
    pad(B),
  ])
}

/** A fresh ephemeral per attempt; `a` is never reused. */
function createClientSession() {
  const a = toBigInt(crypto.randomBytes(32))
  return { a, A: modPow(g, a, N) }
}

/**
 * Finish the exchange: check B, derive the shared key and build both proofs.
 *
 * `x` is wiped by going out of scope here; there is no cache of it, which is why
 * each login pays the KDF again.
 *
 * @returns {{ K: Buffer, M1: Buffer, M2: Buffer }} M2 is what the core must send back.
 */
function clientProof({ a, A, B, seed, salt, credential, transcript }) {
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_LEN) {
    throw new Error(`SRP salt must be ${SALT_LEN} bytes`)
  }
  // Noncanonical encodings are refused rather than normalised.
  if (!Buffer.isBuffer(B) || B.length !== PAD_LEN) {
    throw new Error(`EC_TAG_SRP_B must be ${PAD_LEN} bytes`)
  }
  const Bn = toBigInt(B)
  if (Bn <= 0n || Bn >= N) throw new Error('SRP B is out of range')

  const u = toBigInt(sha256(pad(A), B))
  if (u === 0n) throw new Error('SRP u is zero')

  const x = deriveX(seed, salt)
  // (B - k*g^x) mod N, kept positive: BigInt % can be negative.
  let base = (Bn - ((k * modPow(g, x, N)) % N)) % N
  if (base < 0n) base += N
  const S = modPow(base, a + u * x, N)

  const K = sha256(pad(S))
  const ctx = proofContext({ credential, salt, transcript, A, B: Bn })
  const M1 = hmac(K, Buffer.from('ec-srp-client', 'ascii'), ctx)
  const M2 = hmac(K, Buffer.from('ec-srp-server', 'ascii'), ctx, M1)
  return { K, M1, M2 }
}

/** The verifier the daemon stores. Here only so the vectors can be cross-checked. */
function verifier(seed, salt) {
  return modPow(g, deriveX(seed, salt), N)
}

export {
  N,
  g,
  k,
  PAD_LEN,
  SALT_LEN,
  PROOF_LEN,
  PROFILE,
  SCRYPT,
  CREDENTIAL,
  pad,
  toBigInt,
  modPow,
  sha256,
  hmac,
  passwordSeed,
  tokenSeed,
  deriveX,
  verifier,
  proofContext,
  createClientSession,
  clientProof,
}

export default {
  N,
  g,
  k,
  PAD_LEN,
  SALT_LEN,
  PROOF_LEN,
  PROFILE,
  SCRYPT,
  CREDENTIAL,
  pad,
  toBigInt,
  modPow,
  sha256,
  hmac,
  passwordSeed,
  tokenSeed,
  deriveX,
  verifier,
  proofContext,
  createClientSession,
  clientProof,
}
