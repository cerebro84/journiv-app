import { describe, expect, it } from "vitest";
import { createSrpSession } from "./srp";

/**
 * The digest formulas are re-derived HERE from the spec (museum's go-srp is
 * the reference), independently of the module's helpers — so the assertions
 * below pin the module's output against the wire format, not against itself.
 */
const N_BYTES = 512;
const G = 5n;
// RFC 3526 §5 / RFC 5054 4096-bit group modulus.
const N = BigInt(
  "0xFFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E08" +
    "8A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B" +
    "302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9" +
    "A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE6" +
    "49286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8" +
    "FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D" +
    "670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C" +
    "180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718" +
    "3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D" +
    "04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7D" +
    "B3970F85A6E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D226" +
    "1AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
    "BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFC" +
    "E0FD108E4B82D120A92108011A723C12A787E6D788719A10BDBA5B26" +
    "99C327186AF4E23C1A946834B6150BDA2583E9CA2AD44CE8DBBBC2DB" +
    "04DE8EF92E8EFC141FBECAA6287C59474E6BC05D99B2964FA090C3A2" +
    "233BA186515BE7ED1F612970CEE2D7AFB81BDD762170481CD0069127" +
    "D5B05AA993B4EA988D8FDDC186FFB7DC90A6C08F4DF435C934063199" +
    "FFFFFFFFFFFFFFFF",
);

function toBig(bytes: Uint8Array): bigint {
  let out = 0n;
  for (const b of bytes) out = (out << 8n) | BigInt(b);
  return out;
}
function toBytes(v: bigint, width = N_BYTES): Uint8Array {
  const out = new Uint8Array(width);
  let x = v;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}
function pad(bytes: Uint8Array): Uint8Array {
  if (bytes.length >= N_BYTES) return bytes;
  const out = new Uint8Array(N_BYTES);
  out.set(bytes, N_BYTES - bytes.length);
  return out;
}
async function sha(...parts: Uint8Array[]): Promise<Uint8Array> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    joined.set(p, off);
    off += p.length;
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", joined));
}
function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  let base = b % m;
  let exp = e;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % m;
    base = (base * base) % m;
    exp >>= 1n;
  }
  return r;
}

/** The x derivation, written here straight from RFC 5054 / go-srp's getx. */
async function serverX(
  salt: Uint8Array,
  identity: string,
  loginKey: Uint8Array,
): Promise<bigint> {
  const ip = new TextEncoder().encode(`${identity}:`);
  const inner = await sha(ip, loginKey);
  return toBig(await sha(salt, inner));
}

/** The server role, mirroring go-srp's server + Ente's M1/M2/K overlay. */
async function fakeMuseum(
  salt: Uint8Array,
  identity: string,
  loginKey: Uint8Array,
  clientAPadded: Uint8Array,
  bPrivate: Uint8Array,
): Promise<{ srpB: Uint8Array; expectedM1: Uint8Array; srpM2: Uint8Array }> {
  const x = await serverX(salt, identity, loginKey);
  const v = modPow(G, x, N);
  const k = toBig(await sha(pad(toBytes(N)), pad(toBytes(G))));
  const b = toBig(bPrivate);
  // B = (k·v + g^b) mod N, padded to the group size.
  const bPadded = pad(toBytes((k * v + modPow(G, b, N)) % N));
  const A = toBig(clientAPadded);
  const u = toBig(await sha(clientAPadded, bPadded));
  // Server-side S = (A · v^u)^b mod N — a DIFFERENT expression than the
  // client's (B − k·g^x)^(a+u·x); agreement is the real interop invariant.
  const s = pad(toBytes(modPow(A * modPow(v, u, N), b, N)));
  const expectedM1 = await sha(clientAPadded, bPadded, s); // M1 = H(A | B | S)
  const sessionK = await sha(s); // K = H(S), not raw S
  const srpM2 = await sha(clientAPadded, expectedM1, sessionK); // M2 = H(A | M1 | K)
  return { srpB: bPadded, expectedM1, srpM2 };
}

const SALT = new Uint8Array(16).fill(0x22);
const IDENTITY = "test-user-id";
const LOGIN_KEY = new Uint8Array(16).fill(0x11);
const B_PRIVATE = new Uint8Array(64).fill(0x33);

describe("srp", () => {
  it("pins the 4096-bit group modulus, not the 3072-bit pi-prime", () => {
    // RFC 3526 §4 (3072-bit) and §5 (4096-bit) share a long hex prefix. A
    // copy of the §4 prime shipped in the module AND mirrored here, so the
    // fake server agreed with the client while every real museum B fell
    // outside (0, N). Length + tail pin this copy independently.
    expect(N.toString(16).length).toBe(1024);
    expect(N.toString(2).length).toBe(4096);
    expect(
      N.toString(16).toUpperCase().endsWith("063199FFFFFFFFFFFFFFFF"),
    ).toBe(true);
  });

  it("agrees with an independently implemented museum server", async () => {
    const client = createSrpSession(SALT, IDENTITY, LOGIN_KEY.slice());
    const server = await fakeMuseum(
      SALT,
      IDENTITY,
      LOGIN_KEY,
      client.publicA(),
      B_PRIVATE,
    );

    const { m1, k } = await client.computeM1(server.srpB);
    expect([...m1]).toEqual([...server.expectedM1]);
    // K = H(S): derivable from the server's S only as its hash.
    expect(k.length).toBe(32);

    // Verify the tampered proof FIRST: a successful verifyM2 scrubs the
    // held proof material.
    const tampered = server.srpM2.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 0x01;
    expect(() => client.verifyM2(tampered)).toThrow(/server proof/);

    client.verifyM2(server.srpM2); // must not throw
  });

  it("a wrong login key produces a different proof (the server would reject)", async () => {
    const client = createSrpSession(SALT, IDENTITY, LOGIN_KEY.slice());
    const server = await fakeMuseum(
      SALT,
      IDENTITY,
      LOGIN_KEY,
      client.publicA(),
      B_PRIVATE,
    );
    const impostor = createSrpSession(
      SALT,
      IDENTITY,
      new Uint8Array(16).fill(0x12),
    );
    const { m1 } = await impostor.computeM1(server.srpB);
    expect([...m1]).not.toEqual([...server.expectedM1]);
  });

  it("pads A to the 512-byte group size, left-aligned", () => {
    const client = createSrpSession(SALT, IDENTITY, LOGIN_KEY.slice());
    const a = client.publicA();
    expect(a.length).toBe(N_BYTES);
    expect(a.some((b) => b !== 0)).toBe(true);
    // Padded, not hashed: re-running the server math must consume it as A.
    expect(toBig(a) < N).toBe(true);
  });

  it("rejects a server B outside (0, N)", async () => {
    const client = createSrpSession(SALT, IDENTITY, LOGIN_KEY.slice());
    await expect(client.computeM1(new Uint8Array(N_BYTES))).rejects.toThrow(
      /out of range/,
    );
    // The B-range rejection consumed nothing: the session stays usable.
    const client2 = createSrpSession(SALT, IDENTITY, LOGIN_KEY.slice());
    await expect(
      client2.computeM1(toBytes(N)), // B = N itself
    ).rejects.toThrow(/out of range/);
    await expect(client2.computeM1(toBytes(N - 1n))).resolves.toBeTruthy();
  });

  it("refuses a second computeM1 on the same session", async () => {
    const client = createSrpSession(SALT, IDENTITY, LOGIN_KEY.slice());
    const server = await fakeMuseum(
      SALT,
      IDENTITY,
      LOGIN_KEY,
      client.publicA(),
      B_PRIVATE,
    );
    await client.computeM1(server.srpB);
    await expect(client.computeM1(server.srpB)).rejects.toThrow(/already used/);
  });

  it("requires a 16-byte login key", () => {
    expect(() => createSrpSession(SALT, IDENTITY, new Uint8Array(15))).toThrow(
      /16 bytes/,
    );
  });

  it("verifyM2 refuses to run before computeM1", () => {
    const client = createSrpSession(SALT, IDENTITY, LOGIN_KEY.slice());
    expect(() => client.verifyM2(new Uint8Array(32))).toThrow(
      /before computeM1/,
    );
  });
});
