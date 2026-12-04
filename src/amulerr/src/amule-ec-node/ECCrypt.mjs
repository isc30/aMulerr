'use strict'

/**
 * EC transport encryption: X25519 key agreement, HKDF-SHA256 key derivation and
 * per-packet AEAD sealing.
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
 * Mirrors src/libs/ec/cpp/ECCrypt.cpp. The wire format is specified in
 * docs/EC_Protocol.md section 1.3. Node covers all of it natively, so this file
 * adds no dependency.
 */

import crypto from 'node:crypto'

const CIPHER = Object.freeze({
  NONE: 0,
  AES128_GCM: 1,
  CHACHA20_POLY1305: 2,
})

/** Both are in Node. AES-128-GCM first: it is the mandatory one. */
const OFFERED_CIPHERS = Object.freeze([
  CIPHER.AES128_GCM,
  CIPHER.CHACHA20_POLY1305,
])

const SPEC = {
  [CIPHER.AES128_GCM]: { name: 'aes-128-gcm', keyLen: 16 },
  [CIPHER.CHACHA20_POLY1305]: { name: 'chacha20-poly1305', keyLen: 32 },
}

const NONCE_TAG_LEN = 32 // EC_TAG_AEAD_{CLIENT,SERVER}_NONCE
const AEAD_TAG_LEN = 16
const X25519_KEY_LEN = 32
const CONFIRM_TAG_LEN = 32
const KDF_LABEL = 'aMule EC AEAD v1'

// SPKI wrapper for a raw X25519 public key, so 32 bytes off the wire can become
// a KeyObject. OID 1.3.101.110.
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  const raw = publicKey
    .export({ type: 'spki', format: 'der' })
    .slice(-X25519_KEY_LEN)
  return { privateKey, publicKey: raw }
}

function agree(privateKey, peerPublicKey) {
  if (
    !Buffer.isBuffer(peerPublicKey) ||
    peerPublicKey.length !== X25519_KEY_LEN
  ) {
    throw new Error(
      `Bad X25519 public key: ${peerPublicKey && peerPublicKey.length} bytes`,
    )
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, peerPublicKey]),
    format: 'der',
    type: 'spki',
  })
  return crypto.diffieHellman({ privateKey, publicKey })
}

function hkdf(ikm, salt, info, length) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length))
}

/**
 * Binds the handshake: an edited cipher list, nonce or key derives a different
 * key, so the first sealed packet fails instead of the channel quietly weakening.
 */
function buildTranscript(
  offered,
  chosenCipher,
  clientNonce,
  serverNonce,
  clientPub,
  serverPub,
) {
  const count = Math.min(offered.length, 255)
  return Buffer.concat([
    Buffer.from([count]),
    Buffer.from(offered.slice(0, count)),
    Buffer.from([chosenCipher]),
    clientNonce,
    serverNonce,
    clientPub,
    serverPub,
  ])
}

/**
 * Keyed from the credential, over the transcript. Proves the peer that knows the
 * password is the one that ran the key exchange, which the password check alone
 * cannot show: a relay forwards a challenge response untouched but must run its
 * own exchange on each leg, so its two transcripts differ.
 *
 * @param {Buffer} credential - ASCII of the lowercase MD5 hex digest of the password
 */
function confirmTag(credential, transcript, label) {
  return hkdf(
    credential,
    transcript,
    Buffer.from(label, 'ascii'),
    CONFIRM_TAG_LEN,
  )
}

function constantTimeEquals(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length)
    return false
  return crypto.timingSafeEqual(a, b)
}

/**
 * The negotiated channel: per-direction keys and an untransmitted packet counter.
 *
 * Deriving the keys does not start sealing. The two ends switch over one packet
 * apart: the client's EC_OP_AUTH_PASSWD is the last thing it sends in clear, and
 * the core seals its EC_OP_AUTH_OK, which is how it shows it holds the password.
 * So incoming packets can be opened as soon as the keys exist, while outgoing
 * ones wait for `armAfterWrite` to come due.
 */
class Session {
  constructor() {
    this.ready = false // keys derived; inbound sealed packets can be opened
    this.txEnabled = false // seal what we send
    this.armAfterWrite = false
    this.rxStrict = false // reject inbound plaintext (only once logged in)
    this.cipher = CIPHER.NONE
  }

  /**
   * okm splits into a client-to-server key, a server-to-client key, then a
   * 4-byte nonce prefix for each direction. Keys are per direction so the two
   * counters cannot produce a colliding nonce.
   */
  install({ shared, cipher, clientNonce, serverNonce, transcript }) {
    const spec = SPEC[cipher]
    if (!spec) throw new Error(`Unsupported AEAD cipher id ${cipher}`)
    if (
      clientNonce.length !== NONCE_TAG_LEN ||
      serverNonce.length !== NONCE_TAG_LEN
    ) {
      throw new Error('AEAD nonce has the wrong size')
    }

    const salt = Buffer.concat([serverNonce, clientNonce])
    const info = Buffer.concat([
      Buffer.from(KDF_LABEL, 'ascii'),
      Buffer.from([cipher]),
      transcript,
    ])
    const okm = hkdf(shared, salt, info, spec.keyLen * 2 + 8)

    const k = spec.keyLen
    // This end is the client, so transmit with the client-to-server half.
    this.txKey = okm.slice(0, k)
    this.rxKey = okm.slice(k, k * 2)
    this.txPrefix = okm.slice(k * 2, k * 2 + 4)
    this.rxPrefix = okm.slice(k * 2 + 4, k * 2 + 8)

    this.cipher = cipher
    this.name = spec.name
    this.txCounter = 0n
    this.rxCounter = 0n
    this.ready = true
  }

  /** Seal everything after the packet about to be sent, not that packet itself. */
  armAfterNextWrite() {
    this.armAfterWrite = this.ready
  }

  /** Called by the codec once a cleartext packet has been built. */
  writeDone() {
    if (this.armAfterWrite) {
      this.armAfterWrite = false
      this.txEnabled = true
    }
  }

  reset() {
    this.ready = false
    this.txEnabled = false
    this.armAfterWrite = false
    this.rxStrict = false
    this.cipher = CIPHER.NONE
    for (const k of ['txKey', 'rxKey', 'txPrefix', 'rxPrefix']) {
      if (Buffer.isBuffer(this[k])) this[k].fill(0)
      this[k] = undefined
    }
    this.txCounter = 0n
    this.rxCounter = 0n
  }

  nonce(prefix, counter) {
    const out = Buffer.alloc(12)
    prefix.copy(out, 0)
    out.writeBigUInt64BE(counter, 4)
    return out
  }

  seal(plaintext) {
    const c = crypto.createCipheriv(
      this.name,
      this.txKey,
      this.nonce(this.txPrefix, this.txCounter),
      { authTagLength: AEAD_TAG_LEN },
    )
    const out = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()])
    this.txCounter++
    return out
  }

  open(sealed) {
    if (sealed.length < AEAD_TAG_LEN)
      throw new Error('Sealed packet is too short')
    const body = sealed.slice(0, sealed.length - AEAD_TAG_LEN)
    const d = crypto.createDecipheriv(
      this.name,
      this.rxKey,
      this.nonce(this.rxPrefix, this.rxCounter),
      { authTagLength: AEAD_TAG_LEN },
    )
    d.setAuthTag(sealed.slice(sealed.length - AEAD_TAG_LEN))
    // A failed tag is not recoverable; the caller drops the connection.
    const out = Buffer.concat([d.update(body), d.final()])
    this.rxCounter++
    return out
  }
}

export {
  CIPHER,
  OFFERED_CIPHERS,
  NONCE_TAG_LEN,
  AEAD_TAG_LEN,
  X25519_KEY_LEN,
  CONFIRM_TAG_LEN,
  Session,
  generateKeyPair,
  agree,
  hkdf,
  buildTranscript,
  confirmTag,
  constantTimeEquals,
}

export default {
  CIPHER,
  OFFERED_CIPHERS,
  NONCE_TAG_LEN,
  AEAD_TAG_LEN,
  X25519_KEY_LEN,
  CONFIRM_TAG_LEN,
  Session,
  generateKeyPair,
  agree,
  hkdf,
  buildTranscript,
  confirmTag,
  constantTimeEquals,
}
