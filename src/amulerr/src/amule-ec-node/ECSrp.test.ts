import { describe, expect, it } from 'vitest'
import * as ECSrp from '#/amule-ec-node/ECSrp.mjs'

// Official reference vectors from amule-org/amule unittests/tests/ECSRPVector.h
const V1 = {
  seedHex: '0123456789abcdef0123456789abcdef',
  x: 'edb279e7728b94d836804399739054ac4cdd450bf37d531f7e73634755ce0f90',
  v:
    '4acf9c3ef792b769469daa0ebf73302eaa6144b6b05fa5e5530f633a12e5cce42fb07cc565194c3c781f564cd18a28f6' +
    '41b551845f9a7d77a3d13257a86b3381f45340fe36b21812f600979e301e158e47059f163f78dbea30286fd0aa34b89e' +
    'c4e01ce7339467d0196d19d31aaffd43d6ffb66ddf3ee14d9ec98a13a0b5c799ffac7fa7b1d70245843a0293fc2b00b1' +
    '58ed69e7403ed3ef7168131bd52373cd2d9d9be0fb6e34c3dcdc922cae1efd526feaa9e06900edbb1e3438f33f06ccae' +
    '40866efbae3a1a3826565751b361f49ba65b8e26ab18a916b832af1b21c1e35a906c9e1f5e0824a31a0fd93e185869e9' +
    '45209bdff5fe43edb569273065b1866bf24a56275076789ac4a4989b5ef3120c4306fc6d791bfc0afe323e9fef099b39' +
    'df8027c4c491ddeed4c83bb2619cbd146a3cb98023f3fe6c0ab0a411fefe1b43e34739bd9e3d07a08e6226618d677974' +
    '895f2a2c60e42fee0ee80a0afef3e876cdb6bdc1395174cfd2926aa48b894446095346f383c46c346daf847e3cd76dcd',
  A:
    '203e5bc55133e8d2917aac4b7d78b82c725d9085efc46dd33c449ebfb09816bee2ae6e218c9873a99a1e01bd0e7ca47e' +
    'dca05889319bfebb30bdea7701cba20c6419a59b7c6ee0f80c59fcb9ec9e43da57885775e6d343288c7bdca766361e51' +
    '1c8d7f1ac4c521c2fbdd22e145fb83fcf0722949ab5520de4963661c5d27658a010cb50514a6d8ff10a8448117545c4a' +
    '9cd12002b1bf0f81775f0426ad609d2eaaee21736fc6d766a9e8977a4b467c1a67a4de79e6c185b555028633cd028b39' +
    '17fc6f0d8e07871b2d531ea6e4f9f5bbed5cf6aaee6f1f429126c6bac9644df264bf61fcf5a8c5a42c99d42f1bf87c89' +
    '488649991be2bcdce6c1d87a6a463a7998150a20b33e7fbbcaa366e8a77c5529421dadf8132ef97e09d30eadae3149b8' +
    'f15025354b7c6148fbd754c9ca6caead032f4e322fc93049805f5ea415bf535deab62f603340cc2d9bd99874c9bdf2c6' +
    'a07d1963bfb79ee527fc252db63696b00ec434bdc69e9158ba02ac9dbe0ff85e5263c57f178dd4d529eaa23940ed2e47',
  B:
    'bbfa1584ae7c7bf1a399f85121a4633cf3a146c8dec7792c14264d9f456144182d0598c6ac60d9b788108cd463745150' +
    '54818fc87f521355c36742657ef2106a604876b3ced4e96d54430a3fb83fca405434f2a2d6d3264b8c51e48dd23c22a8' +
    'bf0c7776c86e66faf0e656a5bb3c6ada4ac943a9e97199e4423a9b35a3a1669555c5c6465e494b76825d60346064f66e' +
    '40b5bd5dedb9068b3862aa6fed77e3baa69c5e4f967ffb41406f93dc8924544747b7c1f69513acdcd0c9a06c67bb9c2a' +
    '40993044e1ee30b99676a598de066e25b669b3e193a86b6762089b5a6fa7c131ffcda3b69f740b6a356c3f1fd1d5f975' +
    '888f5fdae4a1c0d073bfcde0813344f776ada5c581b64f90fc8f8e4b1a80957dd29463c66d5b442094faaede0cc5ba31' +
    '7109a75bfd919850ffaf47950b86094cf24c945b099954a8b46b6be8daddbbe4595f27bd38dc76ddf55fb1a61fe7b70f' +
    'a21c05010776e16764226667986656aeba82d6f7fb19018e8aa8dc1d51300866a05d32d71e08d2b762a07712a144412b',
  S:
    '29ec3b3a88816b0f00c0390ffaff25258d89d679e38ec2060f7e3f0dff8000954e3e066e1e8614c6e0522baf220c72bb' +
    'e69bea44b05a3312d4877acb984decec94cf9a923d19c400a5acce50e8e4d17ecdc9cbdf91681cea2402cf767c5bd74e' +
    'e601c38fab62693d2560776d1d19a30386fbdd74b94cd29368d4cd36f592d0386cf1369bcd38ba3fea5e3351086b87d0' +
    '99a23426b70dcd39f72d94d3b6a92fdd6cfd716536f6ba0e27003bbf76818dba68cb15bce0d1bac1839e5bcbeeb9af36' +
    '82346d0d34890f9ebdb07445b7491f89a594a4db0757c859dd210aea18a115eb0354c21ea5c0c46eb17ad24bf055fec6' +
    '7412e63645826b8a77012067eed1e157b07716950a3319a164aff2e86895897ecfe294718237a722ff8ba23665d30ed3' +
    'd29209e79408d0ca2ab1e085ea2b5aa74227f9624888c649da1e175cf2e071f257813e762de20c958c9140b486baa728' +
    'e7c065b6fc0ffc16cf282d73f7978971d0e0438af0996c376e058d064e53c330e5cac94feca090866727d4a1787458ae',
  m1: '73a65de8539d3ea7d876a3f29af15f7ed1a6cdb5835feae5cc5a5718d3cecaa2',
  m2: 'a99b41113fad5967aacd4c0e8f816965468c948bdd13c9eb33e8cda6781c831e',
}

describe('ECSrp v1 reference vectors', () => {
  it('matches official aMule V1Vector for x, v, A, B, K, M1, and M2', () => {
    const salt = Buffer.from(Array.from({ length: 16 }, (_, i) => i))
    const aBytes = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
    const bBytes = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 32))
    const transcript = Buffer.from(Array.from({ length: 163 }, (_, i) => i))

    // In ECSRPTest.cpp PasswordInput takes the 32-char hex digest as ASCII
    // when hashing password vs raw 16 bytes for tokenSeed; here V1Vector uses
    // PasswordInput("0123456789abcdef0123456789abcdef", salt) which unhexes to 16 raw bytes.
    const seed = ECSrp.tokenSeed(V1.seedHex)
    const x = ECSrp.deriveX(seed, salt)
    expect(x.toString(16).padStart(64, '0')).toBe(V1.x)

    const v = ECSrp.verifier(seed, salt)
    expect(ECSrp.pad(v).toString('hex')).toBe(V1.v)

    const a = ECSrp.toBigInt(aBytes)
    const b = ECSrp.toBigInt(bBytes)
    const A = ECSrp.modPow(ECSrp.g, a, ECSrp.N)
    expect(ECSrp.pad(A).toString('hex')).toBe(V1.A)

    const B = (ECSrp.k * v + ECSrp.modPow(ECSrp.g, b, ECSrp.N)) % ECSrp.N
    const Bbuf = ECSrp.pad(B)
    expect(Bbuf.toString('hex')).toBe(V1.B)

    const { K, M1, M2 } = ECSrp.clientProof({
      a,
      A,
      B: Bbuf,
      seed,
      salt,
      credential: ECSrp.CREDENTIAL.PASSWORD,
      transcript,
    })

    const expectedK = ECSrp.sha256(Buffer.from(V1.S, 'hex'))
    expect(K.toString('hex')).toBe(expectedK.toString('hex'))
    expect(M1.toString('hex')).toBe(V1.m1)
    expect(M2.toString('hex')).toBe(V1.m2)
  })

  it('rejects out-of-range or malformed B and salt inputs', () => {
    const salt = Buffer.alloc(16, 1)
    const transcript = Buffer.alloc(163, 2)
    const session = ECSrp.createClientSession()
    const seed = ECSrp.passwordSeed('testpass123')

    expect(() =>
      ECSrp.clientProof({
        a: session.a,
        A: session.A,
        B: Buffer.alloc(384, 0),
        seed,
        salt,
        credential: ECSrp.CREDENTIAL.PASSWORD,
        transcript,
      }),
    ).toThrow(/out of range/i)

    expect(() =>
      ECSrp.clientProof({
        a: session.a,
        A: session.A,
        B: ECSrp.pad(ECSrp.N),
        seed,
        salt,
        credential: ECSrp.CREDENTIAL.PASSWORD,
        transcript,
      }),
    ).toThrow(/out of range/i)

    expect(() =>
      ECSrp.clientProof({
        a: session.a,
        A: session.A,
        B: Buffer.alloc(383, 1),
        seed,
        salt,
        credential: ECSrp.CREDENTIAL.PASSWORD,
        transcript,
      }),
    ).toThrow(/384 bytes/)

    expect(() =>
      ECSrp.clientProof({
        a: session.a,
        A: session.A,
        B: ECSrp.pad(5n),
        seed,
        salt: Buffer.alloc(15, 1),
        credential: ECSrp.CREDENTIAL.PASSWORD,
        transcript,
      }),
    ).toThrow(/16 bytes/)
  })
})
