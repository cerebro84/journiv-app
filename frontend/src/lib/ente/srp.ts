/**
 * SRP-6a client for Ente account login — 4096-bit group (RFC 5054),
 * SHA-256, over BigInt. A spec implementation: no Ente code is copied
 * (ente's is AGPL and wasm); the formulas were cross-verified against the
 * two implementations this must interoperate with — museum's Go server
 * (ente/go-srp, itself a port of node-srp) and Ente's Rust client
 * (ente-prelogin-wasm, the RustCrypto `srp` crate) — and are pinned by
 * srp.test.ts's independent re-derivation of every digest.
 *
 * Deviations from the vanilla `srp` crate, which are the reason a spec
 * implementation is not drop-in:
 * - the wire pads A, B and S to the 512-byte group size;
 * - M1 = H(A | B | S) is computed by hand (the crate's own M1 differs);
 * - the session key is K = H(S), not raw S;
 * - M2 = H(A | M1 | K) must be verified, or the server is not proven.
 *
 * The identity is the account's `srpUserID` (a UUID string, used as bytes);
 * the "password" input is the 16-byte login key derived from the KEK (see
 * account.ts) — the real password never reaches this module.
 *
 * JS cannot reliably zeroize BigInts; we zero every Uint8Array we own once
 * consumed and say plainly that the BigInt intermediates cannot be scrubbed.
 */

const N_BYTES = 512; // the 4096-bit group size, in bytes

/**
 * RFC 3526 §5 (the 4096-bit MODP group), which is also RFC 5054's SRP-4096
 * group. Museum's go-srp pins the same constant with g = 5 and SHA-256.
 */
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
// RFC 5054 §A: the 4096-bit group's generator is 5.
const G = 5n;

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n;
  for (const b of bytes) out = (out << 8n) | BigInt(b);
  return out;
}

function bigIntToBytes(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let v = value;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) throw new Error("integer does not fit the group size");
  return out;
}

/** Left-pad to the group size, exactly like go-srp's padToN. */
function padToN(bytes: Uint8Array): Uint8Array {
  if (bytes.length >= N_BYTES) return bytes;
  const out = new Uint8Array(N_BYTES);
  out.set(bytes, N_BYTES - bytes.length);
  return out;
}

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    joined.set(p, offset);
    offset += p.length;
  }
  const digest = await crypto.subtle.digest("SHA-256", joined);
  return new Uint8Array(digest);
}

/** Hash bytes to an integer (a SHA-256 digest is always < N here). */
function hashToInt(hash: Uint8Array): bigint {
  return bytesToBigInt(hash);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

/**
 * x = H(salt | H(identity | ":" | password)) — the RFC 5054 derivation,
 * with the login key taking the password's place. Not exported: the
 * verifier is a server-side quantity; a login client only needs x for S.
 */
async function computeX(
  salt: Uint8Array,
  identity: Uint8Array,
  password: Uint8Array,
): Promise<bigint> {
  const colon = new Uint8Array([0x3a]); // ":"
  const inner = await sha256(identity, colon, password);
  return hashToInt(await sha256(salt, inner));
}

export interface SrpSession {
  /** The padded public ephemeral A (512 bytes), as museum expects it. */
  publicA: () => Uint8Array;
  /**
   * Feed the server's B, get this client's proof. Returns `{ m1, k }` —
   * the proof to send, and the session key (K = H(S)), which this client
   * itself only needs for M2 verification. Rejects when B is out of range
   * or the premaster collapses to zero.
   */
  computeM1: (
    serverB: Uint8Array,
  ) => Promise<{ m1: Uint8Array; k: Uint8Array }>;
  /** Verify the server's proof. Throws when it does not match. */
  verifyM2: (serverM2: Uint8Array) => void;
}

export function createSrpSession(
  srpSalt: Uint8Array,
  srpUserID: string,
  loginKey: Uint8Array,
): SrpSession {
  if (loginKey.length !== 16) {
    throw new Error(`login key must be 16 bytes, got ${loginKey.length}`);
  }

  const identity = new TextEncoder().encode(srpUserID);
  const salt = srpSalt.slice();
  const loginKeyOwned = loginKey.slice(); // we zero OUR copy; the caller owns theirs

  // 64 private bytes, like Ente's Rust client (go-srp's GenKey uses 32; the
  // private exponent's size does not affect interop).
  const aPrivate = crypto.getRandomValues(new Uint8Array(64));
  const a = bytesToBigInt(aPrivate);
  const aPublic = padToN(bigIntToBytes(modPow(G, a, N), N_BYTES));

  let m1: Uint8Array | null = null;
  let k: Uint8Array | null = null;
  let expectedM2: Uint8Array | null = null;
  let computed = false;

  return {
    publicA: () => aPublic.slice(),

    async computeM1(serverB: Uint8Array) {
      if (computed) {
        // A second run would use the zeroized salt/login key below and
        // silently produce a wrong proof — fail loudly instead.
        throw new Error("SRP session already used");
      }
      const b = bytesToBigInt(serverB);
      if (b <= 0n || b >= N) {
        // Rejected before any secret was touched: the session stays usable.
        throw new Error("server B is out of range");
      }
      computed = true;
      const bPadded = padToN(serverB);

      const x = await computeX(salt, identity, loginKeyOwned);
      const u = hashToInt(await sha256(aPublic, bPadded));
      if (u === 0n) throw new Error("SRP u collided with zero; aborting");

      // The SRP-6a multiplier: k = H(pad(N) | pad(g)).
      const kMulti = hashToInt(
        await sha256(
          padToN(bigIntToBytes(N, N_BYTES)),
          padToN(bigIntToBytes(G, N_BYTES)),
        ),
      );

      // S = (B - k·(g^x mod N))^(a + u·x) mod N  (go-srp clientGetS). The
      // exponent stays unreduced, like every reference implementation —
      // reducing it is wrong when the base shares a factor with N.
      const gx = modPow(G, x, N);
      const base = (b - ((kMulti * gx) % N) + N) % N;
      const s = padToN(bigIntToBytes(modPow(base, a + u * x, N), N_BYTES));
      if (bytesToBigInt(s) === 0n) {
        throw new Error("SRP premaster secret is zero; aborting");
      }

      // M1 = H(A | B | S), K = H(S) — Ente's deviations from the crate.
      m1 = await sha256(aPublic, bPadded, s);
      k = await sha256(s);
      expectedM2 = await sha256(aPublic, m1, k); // M2 = H(A | M1 | K)

      // Best-effort scrub of the byte arrays we own — including S, the
      // most sensitive array here. The BigInt intermediates cannot be
      // reliably zeroized in JS: a documented limitation, not a claim.
      aPrivate.fill(0);
      salt.fill(0);
      loginKeyOwned.fill(0);
      s.fill(0);

      return { m1: m1.slice(), k: k.slice() };
    },

    verifyM2(serverM2: Uint8Array) {
      if (!expectedM2) {
        throw new Error("verifyM2 called before computeM1");
      }
      if (!constantTimeEqual(expectedM2, serverM2)) {
        throw new Error("server proof verification failed");
      }
      // The proof material has served its purpose; scrub what we hold.
      m1?.fill(0);
      k?.fill(0);
      expectedM2.fill(0);
    },
  };
}
