import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'
import * as ECCrypt from '#/amule-ec-node/ECCrypt.mjs'

function makeServerSideSession(
  cipher: number,
  shared: Buffer,
  clientNonce: Buffer,
  serverNonce: Buffer,
  transcript: Buffer,
) {
  const spec =
    cipher === ECCrypt.CIPHER.AES128_GCM
      ? { name: 'aes-128-gcm' as const, keyLen: 16 }
      : { name: 'chacha20-poly1305' as const, keyLen: 32 }
  const salt = Buffer.concat([serverNonce, clientNonce])
  const info = Buffer.concat([
    Buffer.from('aMule EC AEAD v1', 'ascii'),
    Buffer.from([cipher]),
    transcript,
  ])
  const okm = ECCrypt.hkdf(shared, salt, info, spec.keyLen * 2 + 8)
  const k = spec.keyLen
  const rxKey = okm.subarray(0, k)
  const txKey = okm.subarray(k, k * 2)
  const rxPrefix = okm.subarray(k * 2, k * 2 + 4)
  const txPrefix = okm.subarray(k * 2 + 4, k * 2 + 8)
  let txCounter = 0n
  let rxCounter = 0n

  const nonce = (prefix: Buffer, counter: bigint) => {
    const out = Buffer.alloc(12)
    prefix.copy(out, 0)
    out.writeBigUInt64BE(counter, 4)
    return out
  }

  return {
    seal(plaintext: Buffer) {
      const c = crypto.createCipheriv(
        spec.name as crypto.CipherGCMTypes,
        txKey,
        nonce(txPrefix, txCounter),
        { authTagLength: ECCrypt.AEAD_TAG_LEN },
      )
      const out = Buffer.concat([
        c.update(plaintext),
        c.final(),
        c.getAuthTag(),
      ])
      txCounter++
      return out
    },
    open(sealed: Buffer) {
      const body = sealed.subarray(0, sealed.length - ECCrypt.AEAD_TAG_LEN)
      const d = crypto.createDecipheriv(
        spec.name as crypto.CipherGCMTypes,
        rxKey,
        nonce(rxPrefix, rxCounter),
        { authTagLength: ECCrypt.AEAD_TAG_LEN },
      )
      d.setAuthTag(sealed.subarray(sealed.length - ECCrypt.AEAD_TAG_LEN))
      const out = Buffer.concat([d.update(body), d.final()])
      rxCounter++
      return out
    },
  }
}

describe('ECCrypt', () => {
  it('computes symmetric X25519 shared secrets and deterministic transcripts', () => {
    const a = ECCrypt.generateKeyPair()
    const b = ECCrypt.generateKeyPair()
    expect(a.publicKey).toHaveLength(ECCrypt.X25519_KEY_LEN)
    expect(b.publicKey).toHaveLength(ECCrypt.X25519_KEY_LEN)

    const sharedA = ECCrypt.agree(a.privateKey, b.publicKey)
    const sharedB = ECCrypt.agree(b.privateKey, a.publicKey)
    expect(sharedA.equals(sharedB)).toBe(true)

    const cn = crypto.randomBytes(ECCrypt.NONCE_TAG_LEN)
    const sn = crypto.randomBytes(ECCrypt.NONCE_TAG_LEN)
    const t1 = ECCrypt.buildTranscript(
      ECCrypt.OFFERED_CIPHERS,
      ECCrypt.CIPHER.AES128_GCM,
      cn,
      sn,
      a.publicKey,
      b.publicKey,
    )
    const t2 = ECCrypt.buildTranscript(
      ECCrypt.OFFERED_CIPHERS,
      ECCrypt.CIPHER.AES128_GCM,
      cn,
      sn,
      a.publicKey,
      b.publicKey,
    )
    expect(t1.equals(t2)).toBe(true)
    expect(t1).toHaveLength(1 + ECCrypt.OFFERED_CIPHERS.length + 1 + 32 * 4)

    const cred = Buffer.from(
      crypto.createHash('md5').update('secret').digest('hex'),
      'ascii',
    )
    const c1 = ECCrypt.confirmTag(cred, t1, 'ec-confirm-client')
    const c2 = ECCrypt.confirmTag(cred, t1, 'ec-confirm-server')
    expect(c1).toHaveLength(ECCrypt.CONFIRM_TAG_LEN)
    expect(ECCrypt.constantTimeEquals(c1, c1)).toBe(true)
    expect(ECCrypt.constantTimeEquals(c1, c2)).toBe(false)
  })

  it.each([ECCrypt.CIPHER.AES128_GCM, ECCrypt.CIPHER.CHACHA20_POLY1305])(
    'seals and opens packets bidirectionally for cipher %s and rejects tampering',
    (cipher) => {
      const clientKp = ECCrypt.generateKeyPair()
      const serverKp = ECCrypt.generateKeyPair()
      const clientNonce = crypto.randomBytes(ECCrypt.NONCE_TAG_LEN)
      const serverNonce = crypto.randomBytes(ECCrypt.NONCE_TAG_LEN)
      const transcript = ECCrypt.buildTranscript(
        ECCrypt.OFFERED_CIPHERS,
        cipher,
        clientNonce,
        serverNonce,
        clientKp.publicKey,
        serverKp.publicKey,
      )
      const sharedClient = ECCrypt.agree(
        clientKp.privateKey,
        serverKp.publicKey,
      )
      const sharedServer = ECCrypt.agree(
        serverKp.privateKey,
        clientKp.publicKey,
      )

      const clientSession = new ECCrypt.Session()
      clientSession.install({
        shared: sharedClient,
        cipher,
        clientNonce,
        serverNonce,
        transcript,
      })
      const serverSession = makeServerSideSession(
        cipher,
        sharedServer,
        clientNonce,
        serverNonce,
        transcript,
      )

      const msg1 = Buffer.from('hello server')
      const sealed1 = clientSession.seal(msg1)
      expect(serverSession.open(sealed1).equals(msg1)).toBe(true)

      const msg2 = Buffer.from('hello client')
      const sealed2 = serverSession.seal(msg2)
      expect(clientSession.open(sealed2).equals(msg2)).toBe(true)

      const tampered = Buffer.from(serverSession.seal(msg2))
      tampered[tampered.length - 1] ^= 0xff
      expect(() => clientSession.open(tampered)).toThrow()

      clientSession.reset()
      expect(clientSession.ready).toBe(false)
      expect(clientSession.txEnabled).toBe(false)
      expect(clientSession.rxStrict).toBe(false)
    },
  )
})
