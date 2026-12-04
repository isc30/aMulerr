import crypto from 'node:crypto'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import ECProtocol from '#/amule-ec-node/ECProtocol.mjs'
import * as ECCrypt from '#/amule-ec-node/ECCrypt.mjs'
import * as ECSrp from '#/amule-ec-node/ECSrp.mjs'
import {
  EC_FLAGS,
  EC_OPCODES,
  EC_TAGS,
  EC_TAG_TYPES,
} from '#/amule-ec-node/ECDefs.mjs'

function encodeTag(tagId: number, tagType: number, value: Buffer) {
  const header = Buffer.alloc(7)
  header.writeUInt16BE(tagId << 1, 0)
  header.writeUInt8(tagType, 2)
  header.writeUInt32BE(value.length, 3)
  return Buffer.concat([header, value])
}

function encodePacket(
  opcode: number,
  tags: Buffer[],
  flags = EC_FLAGS.EC_FLAG_BASE,
  sealFn?: (b: Buffer) => Buffer,
) {
  const tagCount = Buffer.alloc(2)
  tagCount.writeUInt16BE(tags.length, 0)
  let body: Buffer = Buffer.concat([Buffer.from([opcode]), tagCount, ...tags])
  let finalFlags = flags
  if (sealFn) {
    body = sealFn(body)
    finalFlags |= EC_FLAGS.EC_FLAG_ENCRYPTED
  }
  const header = Buffer.alloc(8)
  header.writeUInt32BE(finalFlags, 0)
  header.writeUInt32BE(body.length, 4)
  return Buffer.concat([header, body])
}

function makeServerAead(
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
        { authTagLength: 16 },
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
      const body = sealed.subarray(0, sealed.length - 16)
      const d = crypto.createDecipheriv(
        spec.name as crypto.CipherGCMTypes,
        rxKey,
        nonce(rxPrefix, rxCounter),
        { authTagLength: 16 },
      )
      d.setAuthTag(sealed.subarray(sealed.length - 16))
      const out = Buffer.concat([d.update(body), d.final()])
      rxCounter++
      return out
    },
  }
}

function parseRawPacket(buf: Buffer, openFn?: (b: Buffer) => Buffer) {
  const flags = buf.readUInt32BE(0)
  const len = buf.readUInt32BE(4)
  let body = buf.subarray(8, 8 + len)
  if ((flags & EC_FLAGS.EC_FLAG_ENCRYPTED) !== 0) {
    if (!openFn) throw new Error('unexpected encrypted packet')
    body = openFn(body)
  }
  const proto = new ECProtocol('127.0.0.1', 0, '')
  const opcode = body.readUInt8(0)
  const count = body.readUInt16BE(1)
  let offset = 3
  const tags = []
  for (let i = 0; i < count; i++) {
    const res = proto.readTag(body, offset, false)
    tags.push(res.tag)
    offset = res.newOffset
  }
  return { flags, opcode, tags, totalLen: 8 + len }
}

const servers: net.Server[] = []

async function startMockServer(
  handler: (socket: net.Socket) => void,
): Promise<number> {
  const server = net.createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as net.AddressInfo
  return addr.port
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

describe('ECProtocol SRP-6a and legacy fallback', () => {
  it('completes SRP-6a + X25519 AEAD handshake and encrypted commands', async () => {
    const password = 'testpass123'
    const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const v = ECSrp.verifier(ECSrp.passwordSeed(password), salt)
    const serverKp = ECCrypt.generateKeyPair()
    const serverNonce = crypto.randomBytes(32)
    const b = ECSrp.toBigInt(crypto.randomBytes(32))
    const B = (ECSrp.k * v + ECSrp.modPow(ECSrp.g, b, ECSrp.N)) % ECSrp.N

    const port = await startMockServer((socket) => {
      let buf = Buffer.alloc(0)
      let step = 0
      let aead: ReturnType<typeof makeServerAead> | undefined
      let expectedM2: Buffer | undefined

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.length < 8) return
        const need = 8 + buf.readUInt32BE(4)
        if (buf.length < need) return
        const pkt = parseRawPacket(
          buf.subarray(0, need),
          step >= 1 ? (x) => aead!.open(x) : undefined,
        )
        buf = buf.subarray(need)

        if (step === 0) {
          expect(pkt.opcode).toBe(EC_OPCODES.EC_OP_AUTH_REQ)
          const offered = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_CAN_AEAD,
          )!.value
          const clientNonce = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_AEAD_CLIENT_NONCE,
          )!.value
          const clientPub = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_AEAD_CLIENT_PUBKEY,
          )!.value
          const srpA = ECSrp.toBigInt(
            pkt.tags.find((t) => t.tagId === EC_TAGS.EC_TAG_SRP_A)!.value,
          )

          const cipher = ECCrypt.CIPHER.AES128_GCM
          const transcript = ECCrypt.buildTranscript(
            [...offered],
            cipher,
            clientNonce,
            serverNonce,
            clientPub,
            serverKp.publicKey,
          )
          aead = makeServerAead(
            cipher,
            ECCrypt.agree(serverKp.privateKey, clientPub),
            clientNonce,
            serverNonce,
            transcript,
          )

          const u = ECSrp.toBigInt(ECSrp.sha256(ECSrp.pad(srpA), ECSrp.pad(B)))
          const S = ECSrp.modPow(
            (srpA * ECSrp.modPow(v, u, ECSrp.N)) % ECSrp.N,
            b,
            ECSrp.N,
          )
          const K = ECSrp.sha256(ECSrp.pad(S))
          const ctx = ECSrp.proofContext({
            credential: 0,
            salt,
            transcript,
            A: srpA,
            B,
          })
          const expectedM1 = ECSrp.hmac(
            K,
            Buffer.from('ec-srp-client', 'ascii'),
            ctx,
          )
          expectedM2 = ECSrp.hmac(
            K,
            Buffer.from('ec-srp-server', 'ascii'),
            ctx,
            expectedM1,
          )

          step = 1
          socket.write(
            encodePacket(EC_OPCODES.EC_OP_AUTH_SALT, [
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_CIPHER,
                EC_TAG_TYPES.EC_TAGTYPE_UINT8,
                Buffer.from([cipher]),
              ),
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_SERVER_NONCE,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                serverNonce,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_SERVER_PUBKEY,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                serverKp.publicKey,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_SRP_B,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                ECSrp.pad(B),
              ),
              encodeTag(
                EC_TAGS.EC_TAG_SRP_SALT,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                salt,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_SRP_PROFILE,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                ECSrp.PROFILE,
              ),
            ]),
          )
        } else if (step === 1) {
          expect(pkt.opcode).toBe(EC_OPCODES.EC_OP_AUTH_PASSWD)
          expect((pkt.flags & EC_FLAGS.EC_FLAG_ENCRYPTED) !== 0).toBe(true)
          step = 2
          socket.write(
            encodePacket(
              EC_OPCODES.EC_OP_AUTH_OK,
              [
                encodeTag(
                  EC_TAGS.EC_TAG_SRP_M2,
                  EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                  expectedM2!,
                ),
              ],
              EC_FLAGS.EC_FLAG_BASE,
              (x) => aead!.seal(x),
            ),
          )
        } else {
          expect(pkt.opcode).toBe(EC_OPCODES.EC_OP_STAT_REQ)
          socket.write(
            encodePacket(
              EC_OPCODES.EC_OP_STATS,
              [],
              EC_FLAGS.EC_FLAG_BASE,
              (x) => aead!.seal(x),
            ),
          )
        }
      })
    })

    const proto = new ECProtocol('127.0.0.1', port, password, {
      encryption: 'prefer',
      allowLegacyAuth: true,
      autoReconnect: false,
    })
    await proto.connect()
    await proto.authenticate()
    expect(proto.srpAuthenticated).toBe(true)
    expect(proto.encryptionState.encrypted).toBe(true)
    const stats = await proto.sendPacket(EC_OPCODES.EC_OP_STAT_REQ, [])
    expect(stats.opcode).toBe(EC_OPCODES.EC_OP_STATS)
    proto.close()
  })

  it('rejects tampered server M2 proof', async () => {
    const password = 'testpass123'
    const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const v = ECSrp.verifier(ECSrp.passwordSeed(password), salt)
    const serverKp = ECCrypt.generateKeyPair()
    const serverNonce = crypto.randomBytes(32)
    const b = ECSrp.toBigInt(crypto.randomBytes(32))
    const B = (ECSrp.k * v + ECSrp.modPow(ECSrp.g, b, ECSrp.N)) % ECSrp.N

    const port = await startMockServer((socket) => {
      let buf = Buffer.alloc(0)
      let step = 0
      let aead: ReturnType<typeof makeServerAead> | undefined
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.length < 8) return
        const need = 8 + buf.readUInt32BE(4)
        if (buf.length < need) return
        const pkt = parseRawPacket(
          buf.subarray(0, need),
          step >= 1 ? (x) => aead!.open(x) : undefined,
        )
        buf = buf.subarray(need)

        if (step === 0) {
          const offered = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_CAN_AEAD,
          )!.value
          const clientNonce = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_AEAD_CLIENT_NONCE,
          )!.value
          const clientPub = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_AEAD_CLIENT_PUBKEY,
          )!.value
          const cipher = ECCrypt.CIPHER.AES128_GCM
          const transcript = ECCrypt.buildTranscript(
            [...offered],
            cipher,
            clientNonce,
            serverNonce,
            clientPub,
            serverKp.publicKey,
          )
          aead = makeServerAead(
            cipher,
            ECCrypt.agree(serverKp.privateKey, clientPub),
            clientNonce,
            serverNonce,
            transcript,
          )
          step = 1
          socket.write(
            encodePacket(EC_OPCODES.EC_OP_AUTH_SALT, [
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_CIPHER,
                EC_TAG_TYPES.EC_TAGTYPE_UINT8,
                Buffer.from([cipher]),
              ),
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_SERVER_NONCE,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                serverNonce,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_SERVER_PUBKEY,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                serverKp.publicKey,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_SRP_B,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                ECSrp.pad(B),
              ),
              encodeTag(
                EC_TAGS.EC_TAG_SRP_SALT,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                salt,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_SRP_PROFILE,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                ECSrp.PROFILE,
              ),
            ]),
          )
        } else {
          socket.write(
            encodePacket(
              EC_OPCODES.EC_OP_AUTH_OK,
              [
                encodeTag(
                  EC_TAGS.EC_TAG_SRP_M2,
                  EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                  Buffer.alloc(32, 0xaa),
                ),
              ],
              EC_FLAGS.EC_FLAG_BASE,
              (x) => aead!.seal(x),
            ),
          )
        }
      })
    })

    const proto = new ECProtocol('127.0.0.1', port, password, {
      encryption: 'prefer',
      allowLegacyAuth: true,
      autoReconnect: false,
    })
    await proto.connect()
    await expect(proto.authenticate()).rejects.toThrow(/proof did not match/i)
    proto.close()
  })

  it('falls back to MD5 + X25519 AEAD against a 3.2.x daemon and rejects plaintext after login', async () => {
    const password = 'testpass123'
    const passMd5 = crypto.createHash('md5').update(password).digest('hex')
    const serverKp = ECCrypt.generateKeyPair()
    const serverNonce = crypto.randomBytes(32)
    const legacySalt = Buffer.from('00000000deadbeef', 'hex')

    const port = await startMockServer((socket) => {
      let buf = Buffer.alloc(0)
      let step = 0
      let aead: ReturnType<typeof makeServerAead> | undefined
      let transcript: Buffer | undefined
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.length < 8) return
        const need = 8 + buf.readUInt32BE(4)
        if (buf.length < need) return
        const pkt = parseRawPacket(
          buf.subarray(0, need),
          step >= 2 ? (x) => aead!.open(x) : undefined,
        )
        buf = buf.subarray(need)

        if (step === 0) {
          const offered = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_CAN_AEAD,
          )!.value
          const clientNonce = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_AEAD_CLIENT_NONCE,
          )!.value
          const clientPub = pkt.tags.find(
            (t) => t.tagId === EC_TAGS.EC_TAG_AEAD_CLIENT_PUBKEY,
          )!.value
          const cipher = ECCrypt.CIPHER.AES128_GCM
          const builtTranscript = ECCrypt.buildTranscript(
            [...offered],
            cipher,
            clientNonce,
            serverNonce,
            clientPub,
            serverKp.publicKey,
          )
          transcript = builtTranscript
          aead = makeServerAead(
            cipher,
            ECCrypt.agree(serverKp.privateKey, clientPub),
            clientNonce,
            serverNonce,
            builtTranscript,
          )
          step = 1
          socket.write(
            encodePacket(EC_OPCODES.EC_OP_AUTH_SALT, [
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_CIPHER,
                EC_TAG_TYPES.EC_TAGTYPE_UINT8,
                Buffer.from([cipher]),
              ),
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_SERVER_NONCE,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                serverNonce,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_AEAD_SERVER_PUBKEY,
                EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                serverKp.publicKey,
              ),
              encodeTag(
                EC_TAGS.EC_TAG_PASSWD_SALT,
                EC_TAG_TYPES.EC_TAGTYPE_UINT64,
                legacySalt,
              ),
            ]),
          )
        } else if (step === 1) {
          // Legacy AUTH_PASSWD is sent in clear before switching txEnabled
          expect((pkt.flags & EC_FLAGS.EC_FLAG_ENCRYPTED) === 0).toBe(true)
          const serverConfirm = ECCrypt.confirmTag(
            Buffer.from(passMd5.toLowerCase(), 'ascii'),
            transcript!,
            'ec-confirm-server',
          )
          step = 2
          socket.write(
            encodePacket(
              EC_OPCODES.EC_OP_AUTH_OK,
              [
                encodeTag(
                  EC_TAGS.EC_TAG_AEAD_SERVER_CONFIRM,
                  EC_TAG_TYPES.EC_TAGTYPE_CUSTOM,
                  serverConfirm,
                ),
              ],
              EC_FLAGS.EC_FLAG_BASE,
              (x) => aead!.seal(x),
            ),
          )
        } else {
          // Deliberately reply in plaintext to verify rxStrict rejects it
          socket.write(encodePacket(EC_OPCODES.EC_OP_STATS, []))
        }
      })
    })

    const proto = new ECProtocol('127.0.0.1', port, password, {
      encryption: 'prefer',
      allowLegacyAuth: true,
      autoReconnect: false,
    })
    await proto.connect()
    await proto.authenticate()
    expect(proto.srpAuthenticated).toBe(false)
    expect(proto.encryptionState.encrypted).toBe(true)
    await expect(
      proto.sendPacket(EC_OPCODES.EC_OP_STAT_REQ, []),
    ).rejects.toThrow(/plaintext packet/i)
    proto.close()
  })

  it('falls back to MD5 plain against a 2.3.3 daemon and surfaces EC_OP_AUTH_FAIL cleanly', async () => {
    const legacySalt = Buffer.from('00000000000000ff', 'hex')
    const port = await startMockServer((socket) => {
      let buf = Buffer.alloc(0)
      let step = 0
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.length < 8) return
        const need = 8 + buf.readUInt32BE(4)
        if (buf.length < need) return
        const pkt = parseRawPacket(buf.subarray(0, need))
        buf = buf.subarray(need)

        if (step === 0) {
          step = 1
          socket.write(
            encodePacket(EC_OPCODES.EC_OP_AUTH_SALT, [
              encodeTag(
                EC_TAGS.EC_TAG_PASSWD_SALT,
                EC_TAG_TYPES.EC_TAGTYPE_UINT64,
                legacySalt,
              ),
            ]),
          )
        } else if (step === 1) {
          expect(pkt.opcode).toBe(EC_OPCODES.EC_OP_AUTH_PASSWD)
          step = 2
          socket.write(encodePacket(EC_OPCODES.EC_OP_AUTH_OK, []))
        } else {
          socket.write(
            encodePacket(EC_OPCODES.EC_OP_AUTH_FAIL, [
              encodeTag(
                EC_TAGS.EC_TAG_STRING,
                EC_TAG_TYPES.EC_TAGTYPE_STRING,
                Buffer.from('bad pass\0'),
              ),
            ]),
          )
        }
      })
    })

    const proto = new ECProtocol('127.0.0.1', port, 'secret', {
      encryption: 'prefer',
      allowLegacyAuth: true,
      autoReconnect: false,
    })
    await proto.connect()
    await proto.authenticate()
    expect(proto.srpAuthenticated).toBe(false)
    expect(proto.encryptionState.encrypted).toBe(false)
    proto.close()
  })

  it('throws clear error on EC_OP_AUTH_FAIL during salt exchange without reconnecting', async () => {
    const port = await startMockServer((socket) => {
      socket.on('data', () => {
        socket.write(
          encodePacket(EC_OPCODES.EC_OP_AUTH_FAIL, [
            encodeTag(
              EC_TAGS.EC_TAG_STRING,
              EC_TAG_TYPES.EC_TAGTYPE_STRING,
              Buffer.from('Authentication failed: wrong password.\0'),
            ),
          ]),
        )
      })
    })

    const proto = new ECProtocol('127.0.0.1', port, 'wrong', {
      encryption: 'prefer',
      allowLegacyAuth: true,
      autoReconnect: false,
    })
    await proto.connect()
    await expect(proto.authenticate()).rejects.toThrow(
      /Authentication failed at salt exchange/,
    )
    proto.close()
  })
})
