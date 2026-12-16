import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSessionForTests, sessionStore } from "../../api/auth/session";
import {
  accountSnapshot,
  clearAccountSession,
  completeTwoFactor,
  forgetDevice,
  loginWithPassword,
  clearPendingRevocation,
  isRevocationDurable,
  loadAccountAlbums,
  otherRememberedDevices,
  markRevocationPending,
  rememberedDeviceFor,
  pendingRevocationsSnapshot,
  rememberDevice,
  rememberedDeviceSnapshot,
  subscribeRememberedDevice,
  resetAccountStoresForTests,
  retryPendingRevocations,
  revokeAccountToken,
  saveAccountSession,
  unlockRememberedDevice,
  WrongPasswordError,
  type AccountSession,
} from "./account";
import { EnteProxyClient } from "./api";
import { base64ToBytes, bytesToBase64, bytesToBase64UrlSafe } from "./encoding";
import { loadSodium, sodiumBytes } from "./sodium";

vi.mock("../../api/client/baseUrl", () => ({
  apiBaseUrl: () => "https://journiv.example",
}));

/**
 * Full-stack account-login test: the real EnteProxyClient against a stubbed
 * fetch, whose fake museum implements the same SRP server role srp.test.ts
 * uses — but derives the login key from the PASSWORD, exactly as museum
 * sees it. The Argon2id runs on the main thread through a FakeWorker, since
 * vitest workers are stubs.
 */

const N_BYTES = 512;
const G = 5n;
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
  const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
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

interface RecordedCall {
  url: string;
  body: string | undefined;
  headers: Record<string, string>;
}
const calls: RecordedCall[] = [];

const EMAIL = "writer@example.com";
const PASSWORD = "correct horse battery staple";
const USER_ID = 4242;
// A real museum token is opaque bytes; its canonical string form is base64url.
const TOKEN_BYTES = new Uint8Array(32).map((_, i) => (i * 13 + 7) % 256);
const TOKEN = bytesToBase64UrlSafe(TOKEN_BYTES);

// Small but valid Argon2id params (museum's real ones are much heavier; the
// fake museum only needs params sodium accepts).
const ATTRS = {
  srpUserID: "1b671a64-40d5-491e-99b0-da01ff1f3341",
  srpSalt: bytesToBase64(new Uint8Array(16).fill(0x22)),
  kekSalt: bytesToBase64(new Uint8Array(16).fill(0x77)),
  opsLimit: 1,
  memLimit: 8192,
};

/** The fake museum's view: KEK/login key derived from the password. */
async function museumKeys() {
  const sodium = await loadSodium();
  const kek = sodium.crypto_pwhash(
    32,
    PASSWORD,
    base64ToBytes(ATTRS.kekSalt),
    ATTRS.opsLimit,
    ATTRS.memLimit,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
  const loginKey = sodium
    .crypto_kdf_derive_from_key(32, 1, "loginctx", kek)
    .slice(0, 16);
  return { sodium, kek, loginKey };
}

async function fakeMuseum(body: unknown): Promise<Response> {
  const { sodium, kek, loginKey } = await museumKeys();
  const x = toBig(
    await sha(
      base64ToBytes(ATTRS.srpSalt),
      await sha(new TextEncoder().encode(`${ATTRS.srpUserID}:`), loginKey),
    ),
  );
  const v = modPow(G, x, N);
  const k = toBig(await sha(pad(toBytes(N)), pad(toBytes(G))));
  const bPrivate = new Uint8Array(32).fill(0x33);
  const b = toBig(bPrivate);
  const B = pad(toBytes((k * v + modPow(G, b, N)) % N));

  const masterKey = new Uint8Array(32).map((_, i) => (i * 11 + 3) % 256);
  const keypair = sodium.crypto_box_keypair();
  const nonce24 = new Uint8Array(24).fill(9);
  const keyAttributes = {
    kekSalt: ATTRS.kekSalt,
    encryptedKey: bytesToBase64(
      sodium.crypto_secretbox_easy(masterKey, nonce24, kek),
    ),
    keyDecryptionNonce: bytesToBase64(nonce24),
    publicKey: bytesToBase64(keypair.publicKey),
    encryptedSecretKey: bytesToBase64(
      sodium.crypto_secretbox_easy(
        keypair.privateKey,
        new Uint8Array(24).fill(5),
        masterKey,
      ),
    ),
    secretKeyDecryptionNonce: bytesToBase64(new Uint8Array(24).fill(5)),
    memLimit: ATTRS.memLimit,
    opsLimit: ATTRS.opsLimit,
  };

  const record = (body ?? {}) as Record<string, unknown>;

  if (record.srpM1 !== undefined) {
    // verify-session: museum remembers A from create-session (stored on the
    // session row); the fake keeps the last one.
    if (!lastClientA) {
      return new Response("no session", { status: 400 });
    }
    const aPadded = pad(lastClientA);
    const A = toBig(aPadded);
    const u = toBig(await sha(aPadded, B));
    const s = pad(toBytes(modPow(A * modPow(v, u, N), b, N)));
    const expectedM1 = await sha(aPadded, B, s);
    const srpM2 = await sha(aPadded, expectedM1, await sha(s)); // H(A|M1|K)
    if (record.srpM1 !== bytesToBase64(expectedM1)) {
      return new Response("unauthorized", { status: 401 });
    }
    if (TWO_FACTOR) {
      return new Response(
        JSON.stringify({
          id: USER_ID,
          twoFactorSessionID: "tf-1",
          srpM2: bytesToBase64(srpM2),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        id: USER_ID,
        token: TOKEN,
        keyAttributes,
        srpM2: bytesToBase64(srpM2),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  // create-session: remember A (museum stores it on the session row) and
  // reply with the server ephemeral.
  lastClientA = base64ToBytes(String(record.srpA ?? ""));
  return new Response(
    JSON.stringify({ sessionID: "sess-1", srpB: bytesToBase64(B) }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

/** The client A of the most recent create-session, as museum's row holds it. */
let lastClientA: Uint8Array | null = null;

let TWO_FACTOR = false;

function stubFetch() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, "https://journiv.example");
    const body =
      init?.body?.toString() ??
      (input instanceof Request ? await input.clone().text() : undefined);
    calls.push({
      url: url.href,
      body,
      headers: Object.fromEntries(
        new Headers(
          input instanceof Request ? input.headers : init?.headers,
        ).entries(),
      ),
    });
    if (url.pathname === "/api/v1/integrations/ente/account/srp-attributes") {
      return new Response(JSON.stringify({ attributes: ATTRS }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (
      url.pathname === "/api/v1/integrations/ente/account/create-session" ||
      url.pathname === "/api/v1/integrations/ente/account/verify-session"
    ) {
      return fakeMuseum(JSON.parse(body ?? "{}"));
    }
    if (
      url.pathname === "/api/v1/integrations/ente/account/two-factor-verify"
    ) {
      const { sodium, kek } = await museumKeys();
      const masterKey = new Uint8Array(32).map((_, i) => (i * 11 + 3) % 256);
      const keypair = sodium.crypto_box_keypair();
      const nonce24 = new Uint8Array(24).fill(9);
      const keyAttributes = {
        kekSalt: ATTRS.kekSalt,
        encryptedKey: bytesToBase64(
          sodium.crypto_secretbox_easy(masterKey, nonce24, kek),
        ),
        keyDecryptionNonce: bytesToBase64(nonce24),
        publicKey: bytesToBase64(keypair.publicKey),
        encryptedSecretKey: bytesToBase64(
          sodium.crypto_secretbox_easy(
            keypair.privateKey,
            new Uint8Array(24).fill(5),
            masterKey,
          ),
        ),
        secretKeyDecryptionNonce: bytesToBase64(new Uint8Array(24).fill(5)),
        memLimit: ATTRS.memLimit,
        opsLimit: ATTRS.opsLimit,
      };
      return new Response(
        JSON.stringify({
          id: USER_ID,
          keyAttributes,
          encryptedToken: bytesToBase64(
            sodium.crypto_box_seal(
              await sodiumBytes(TOKEN_BYTES),
              keypair.publicKey,
            ),
          ),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  });
}

/** pwhash runs through a Worker; the stub computes it on the main thread. */
class FakeWorker {
  private listeners = new Map<string, Set<(e: unknown) => void>>();
  addEventListener(type: string, fn: (e: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  async postMessage(data: Record<string, unknown>) {
    // Mirrors the real worker: an op that throws must still reply, or the
    // caller's promise never settles.
    try {
      if (data.kind === "pwhash") {
        const sodium = await loadSodium();
        const kek = sodium.crypto_pwhash(
          32,
          String(data.password),
          base64ToBytes(String(data.saltB64)),
          Number(data.opsLimit),
          Number(data.memLimit),
          sodium.crypto_pwhash_ALG_ARGON2ID13,
        );
        for (const l of this.listeners.get("message") ?? []) {
          l({ data: { id: data.id, ok: true, bytes: kek } });
        }
        return;
      }
      for (const l of this.listeners.get("message") ?? []) {
        l({ data: { id: data.id, ok: false, message: "no such op" } });
      }
    } catch (error) {
      for (const l of this.listeners.get("message") ?? []) {
        l({ data: { id: data.id, ok: false, message: String(error) } });
      }
    }
  }
  terminate() {}
}

beforeEach(() => {
  lastClientA = null;
  calls.length = 0;
  TWO_FACTOR = false;
  sessionStorage.clear();
  localStorage.clear();
  resetAccountStoresForTests();
  resetSessionForTests();
  sessionStore.adopt({ accessToken: "journiv-jwt-1", userId: "user-1" });
  vi.stubGlobal("fetch", stubFetch());
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetSessionForTests();
});

describe("account login chain", () => {
  it("pins the 4096-bit group modulus, not the 3072-bit pi-prime", () => {
    // Same pin as srp.test.ts, for this file's copy: the 3072-bit RFC 3526
    // prime shipped in all three copies once, and the fake museum below
    // agreed with the module while every real museum B was rejected.
    expect(N.toString(16).length).toBe(1024);
    expect(N.toString(2).length).toBe(4096);
    expect(
      N.toString(16).toUpperCase().endsWith("063199FFFFFFFFFFFFFFFF"),
    ).toBe(true);
  });

  it("logs in end to end: password → KEK → SRP → token + master key", async () => {
    const session = await loginWithPassword(
      new EnteProxyClient(),
      EMAIL,
      PASSWORD,
    );
    expect(session.token).toBe(TOKEN);
    expect(session.userId).toBe(USER_ID);

    // The master key must be the one the fixture wrapped under the KEK.
    const { sodium, kek } = await museumKeys();
    const masterKey = sodium.crypto_secretbox_open_easy(
      base64ToBytes(session.keyAttributes.encryptedKey),
      base64ToBytes(session.keyAttributes.keyDecryptionNonce),
      kek,
    );
    expect(session.masterKeyB64).toBe(bytesToBase64(masterKey));
  });

  it("never sends the password, KEK or master key over the wire", async () => {
    const { kek } = await museumKeys();
    await loginWithPassword(new EnteProxyClient(), EMAIL, PASSWORD);
    const masterKey = new Uint8Array(32).map((_, i) => (i * 11 + 3) % 256);
    const forbidden = [PASSWORD, bytesToBase64(kek), bytesToBase64(masterKey)];
    for (const call of calls) {
      for (const secret of forbidden) {
        expect(`${call.url} ${call.body ?? ""}`).not.toContain(secret);
      }
    }
  });

  it("completes a two-factor login: sealed token opened with the account keypair", async () => {
    TWO_FACTOR = true;
    const proxy = new EnteProxyClient();
    const { kek } = await museumKeys();
    await expect(loginWithPassword(proxy, EMAIL, PASSWORD)).rejects.toThrow(
      /two-factor/,
    );
    const session = await completeTwoFactor(proxy, {
      code: "123456",
      twoFactorSessionId: "tf-1",
      kek,
    });
    expect(session.token).toBe(TOKEN);
    const masterKey = new Uint8Array(32).map((_, i) => (i * 11 + 3) % 256);
    expect(session.masterKeyB64).toBe(bytesToBase64(masterKey));
  });

  it("rejects the login when the server proof (srpM2) is tampered", async () => {
    const original = stubFetch();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await original(input, init);
        const isVerify =
          new URL(
            input instanceof Request ? input.url : String(input),
            "https://journiv.example",
          ).pathname === "/api/v1/integrations/ente/account/verify-session";
        if (isVerify && response.ok) {
          const body = (await response.json()) as Record<string, unknown>;
          // Same-length forgery: decode, flip ONE bit, re-encode — exactly
          // the case the constant-time compare exists for (not a truncation,
          // which the length guard would reject anyway).
          const bytes = base64ToBytes(String(body.srpM2 ?? ""));
          bytes[0] = (bytes[0] ?? 0) ^ 0x01;
          return new Response(
            JSON.stringify({ ...body, srpM2: bytesToBase64(bytes) }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return response;
      }),
    );
    await expect(
      loginWithPassword(new EnteProxyClient(), EMAIL, PASSWORD),
    ).rejects.toThrow(/server proof/);
  });

  it("keeps the session in memory when sessionStorage rejects writes", () => {
    const session: AccountSession = {
      email: EMAIL,
      userId: USER_ID,
      token: TOKEN,
      masterKeyB64: "aaaa",
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    };
    const throwing = vi.fn(() => {
      throw new Error("quota");
    });
    const originalSetItem = sessionStorage.setItem.bind(sessionStorage);
    sessionStorage.setItem = throwing as never;
    try {
      saveAccountSession(session);
      // The sign-in must still be visible for this page load.
      expect(accountSnapshot()?.token).toBe(TOKEN);
    } finally {
      sessionStorage.setItem = originalSetItem;
    }
    clearAccountSession();
    expect(accountSnapshot()).toBeNull();
  });

  it("account data requests hit the exact /account subpaths (no doubling)", async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = input instanceof Request ? input.url : String(input);
        const path = new URL(raw, "https://journiv.example").pathname;
        seen.push(path);
        if (path.endsWith("/collections")) {
          return new Response(JSON.stringify({ collections: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }),
    );
    const client = new EnteProxyClient();
    await client.accountCollections("museum-token");
    // Exact pathname: a doubled /account/account/… would fail here.
    expect(seen).toEqual(["/api/v1/integrations/ente/account/collections"]);
  });

  it("the account store round-trips in sessionStorage only", () => {
    const session: AccountSession = {
      email: EMAIL,
      userId: USER_ID,
      token: TOKEN,
      masterKeyB64: "aaaa",
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    };
    expect(accountSnapshot()).toBeNull();
    saveAccountSession(session);
    expect(accountSnapshot()?.token).toBe(TOKEN);
    clearAccountSession();
    expect(accountSnapshot()).toBeNull();
  });
});

describe("loadAccountAlbums", () => {
  const masterKey = new Uint8Array(32).map((_, i) => (i * 7 + 5) % 256);
  const dummyKeyAttributes = {
    encryptedKey: "e",
    keyDecryptionNonce: "e",
    publicKey: "e",
    encryptedSecretKey: "e",
    secretKeyDecryptionNonce: "e",
    kekSalt: "e",
    opsLimit: 2,
    memLimit: 67108864,
  };

  async function albumRow(opts: {
    id: number;
    name: string;
    updationTime?: number;
    ownerId?: number;
    /** Owner magicMetadata visibility, encrypted in the real wire shape. */
    encryptedVisibility?: number;
    /** Shared magicMetadata visibility (rows owned by someone else). */
    encryptedSharedVisibility?: number;
  }) {
    const sodium = await loadSodium();
    const collKey = new Uint8Array(32).map((_, i) => (i * 3 + opts.id) % 256);
    const nonce = new Uint8Array(24).fill(7);
    // The REAL remote shape: {version, count, data: <b64 secretbox JSON>,
    // header: <b64 nonce>} under the collection key — not plaintext.
    const remoteMeta = async (data: Record<string, number>) => {
      const mmNonce = new Uint8Array(24).fill(11);
      return {
        version: 1,
        count: Object.keys(data).length,
        data: bytesToBase64(
          sodium.crypto_secretbox_easy(
            await sodiumBytes(new TextEncoder().encode(JSON.stringify(data))),
            mmNonce,
            collKey,
          ),
        ),
        header: bytesToBase64(mmNonce),
      };
    };
    return {
      id: opts.id,
      ...(opts.ownerId !== undefined ? { owner: { id: opts.ownerId } } : {}),
      name: opts.name,
      encryptedKey: bytesToBase64(
        sodium.crypto_secretbox_easy(collKey, nonce, masterKey),
      ),
      keyDecryptionNonce: bytesToBase64(nonce),
      updationTime: opts.updationTime ?? 0,
      ...(opts.encryptedVisibility !== undefined
        ? {
            magicMetadata: await remoteMeta({
              visibility: opts.encryptedVisibility,
            }),
          }
        : {}),
      ...(opts.encryptedSharedVisibility !== undefined
        ? {
            sharedMagicMetadata: await remoteMeta({
              visibility: opts.encryptedSharedVisibility,
            }),
          }
        : {}),
    };
  }

  const session = {
    email: "user@example.com",
    userId: 7,
    token: "museum-token",
    masterKeyB64: bytesToBase64(masterKey),
    keyAttributes: dummyKeyAttributes,
  };
  const clientWith = (rows: Awaited<ReturnType<typeof albumRow>>[]) => ({
    accountCollections: async () => rows,
  });

  it("excludes hidden-visibility collections (owner and shared metadata)", async () => {
    const rows = [
      await albumRow({ id: 1, name: ".hidden", encryptedVisibility: 2 }),
      await albumRow({
        id: 2,
        name: "Shared secret",
        ownerId: 99,
        encryptedSharedVisibility: 2,
      }),
      await albumRow({ id: 3, name: "Camera", encryptedVisibility: 0 }),
      await albumRow({ id: 4, name: "Archive-ish", encryptedVisibility: 1 }),
      // Readable VISIBLE metadata wins over the legacy name fallback: a
      // visible album that happens to be called ".hidden" is kept.
      await albumRow({ id: 5, name: ".hidden", encryptedVisibility: 0 }),
      await albumRow({ id: 6, name: "Plain", ownerId: 7 }),
    ];
    const albums = await loadAccountAlbums(clientWith(rows), session);
    expect(albums.map((a) => a.id)).toEqual(
      expect.arrayContaining(["3", "4", "5", "6"]),
    );
    expect(albums.map((a) => a.id)).not.toContain("1");
    expect(albums.map((a) => a.id)).not.toContain("2");
  });

  it("excludes the legacy default hidden album by name when metadata is absent", async () => {
    const rows = [
      await albumRow({ id: 1, name: ".hidden" }),
      await albumRow({ id: 2, name: ".Hidden" }),
      await albumRow({ id: 3, name: "Camera" }),
    ];
    const albums = await loadAccountAlbums(clientWith(rows), session);
    expect(albums.map((a) => a.id)).toEqual(["3"]);
  });

  it("orders newest updationTime first so the default album is the active one", async () => {
    const rows = [
      await albumRow({ id: 1, name: ".hidden", updationTime: 999 }),
      await albumRow({ id: 2, name: "Telegram Images", updationTime: 100 }),
      await albumRow({ id: 3, name: "Camera", updationTime: 300 }),
      await albumRow({ id: 4, name: "Screenshots", updationTime: 200 }),
    ];
    const albums = await loadAccountAlbums(clientWith(rows), session);
    expect(albums.map((a) => a.id)).toEqual(["3", "4", "2"]);
    expect(albums[0].updationTime).toBe(300);
  });
});

describe("remembered device (phase 2c)", () => {
  async function signInAndRemember(): Promise<AccountSession> {
    const session = await loginWithPassword(
      new EnteProxyClient(),
      EMAIL,
      PASSWORD,
    );
    // The real flow: the tab session is saved, then the device remembered.
    saveAccountSession(session);
    rememberDevice(session);
    return session;
  }

  /** A new tab: the live session is gone, the durable record is not. */
  function reopenTab() {
    sessionStorage.removeItem("ente:account");
    resetAccountStoresForTests();
  }

  /** Every remembered record's storage key, for layout assertions. */
  function storedRememberedKeys(): string[] {
    const keys: string[] = [];
    // `Object.keys(localStorage)` yields Storage's methods in jsdom.
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith("ente:device:")) keys.push(key);
    }
    return keys;
  }

  /** The per-token pending key for a token (layout under test). */
  function pendingRaw(token: string): string | null {
    return sessionStorage.getItem(`ente:pending:${token}`);
  }

  function rememberedOrFail() {
    const device = rememberedDeviceSnapshot();
    if (!device) throw new Error("test setup: no remembered device");
    return device;
  }

  it("persists the token and ciphertext keyAttributes — never the master key", async () => {
    const session = await signInAndRemember();
    const raw = localStorage.getItem(`ente:device:${session.token}`);
    expect(raw).not.toBeNull();
    const record = JSON.parse(String(raw)) as Record<string, unknown>;
    // Field-by-field on purpose: masterKeyB64 is not part of the record, so
    // a future AccountSession field cannot be swept into storage by accident.
    expect(Object.keys(record).sort()).toEqual([
      "email",
      "keyAttributes",
      "rememberedAt",
      "token",
      "userId",
    ]);
    expect(String(raw)).not.toContain(session.masterKeyB64);
    expect(JSON.stringify(record.keyAttributes)).not.toContain(
      session.masterKeyB64,
    );
    expect(rememberedDeviceSnapshot()?.email).toBe(EMAIL);
    expect(rememberedDeviceSnapshot()?.token).toBe(TOKEN);
  });

  const KEY_ATTRIBUTE_FIELDS = [
    "encryptedKey",
    "encryptedSecretKey",
    "kekSalt",
    "keyDecryptionNonce",
    "memLimit",
    "opsLimit",
    "publicKey",
    "secretKeyDecryptionNonce",
  ];

  it("allowlists keyAttributes on write — a nested extra field never lands in storage", () => {
    const session = {
      email: EMAIL,
      userId: USER_ID,
      token: TOKEN,
      masterKeyB64: "bWFzdGVyLWtleQ==",
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
        // A cast models the real boundary: api.ts types museum's response by
        // a cast, so an extra field survives into AccountSession at runtime.
        masterKeyB64: "leaked-nested-master-key",
      },
    } as unknown as AccountSession;
    rememberDevice(session);
    const raw = String(localStorage.getItem(`ente:device:${TOKEN}`));
    expect(raw).not.toContain("leaked-nested-master-key");
    const record = JSON.parse(raw) as {
      keyAttributes: Record<string, unknown>;
    };
    expect(Object.keys(record.keyAttributes).sort()).toEqual(
      KEY_ATTRIBUTE_FIELDS,
    );
  });

  it("allowlists keyAttributes on read — a tampered nested field is discarded", () => {
    localStorage.setItem(
      `ente:device:${TOKEN}`,
      JSON.stringify({
        email: EMAIL,
        userId: USER_ID,
        token: TOKEN,
        rememberedAt: 1,
        keyAttributes: {
          kekSalt: "s",
          encryptedKey: "e",
          keyDecryptionNonce: "n",
          publicKey: "p",
          encryptedSecretKey: "esk",
          secretKeyDecryptionNonce: "skn",
          memLimit: 8192,
          opsLimit: 1,
          masterKeyB64: "leaked-nested-master-key",
        },
      }),
    );
    resetAccountStoresForTests();
    const device = rememberedOrFail();
    expect(Object.keys(device.keyAttributes).sort()).toEqual(
      KEY_ATTRIBUTE_FIELDS,
    );
    expect(JSON.stringify(device)).not.toContain("leaked-nested-master-key");
  });

  it("revokeAccountToken reports whether the server confirmed", async () => {
    const online = { accountLogout: vi.fn(async () => {}) };
    await expect(revokeAccountToken(online, "t")).resolves.toBe(true);
    expect(online.accountLogout).toHaveBeenCalledWith("t");
    const offline = {
      accountLogout: vi.fn(async () => {
        throw new Error("offline");
      }),
    };
    await expect(revokeAccountToken(offline, "t")).resolves.toBe(false);
  });

  it("parks every unrevoked token, and retires only the ones a retry confirms", async () => {
    markRevocationPending(TOKEN);
    expect(pendingRevocationsSnapshot()).toStrictEqual([TOKEN]);
    // One key per token, holding the token itself.
    expect(pendingRaw(TOKEN)).toBe(JSON.stringify(TOKEN));

    const offline = {
      accountLogout: vi.fn(async () => {
        throw new Error("offline");
      }),
    };
    await expect(retryPendingRevocations(offline)).resolves.toStrictEqual([
      TOKEN,
    ]);
    expect(pendingRevocationsSnapshot()).toStrictEqual([TOKEN]);

    const online = {
      accountLogout: vi.fn(async () => {}),
    };
    await expect(retryPendingRevocations(online)).resolves.toStrictEqual([]);
    expect(online.accountLogout).toHaveBeenCalledWith(TOKEN);
    expect(pendingRevocationsSnapshot()).toStrictEqual([]);
    expect(pendingRaw(TOKEN)).toBeNull();
  });

  it("a park that cannot be read back is not durable", () => {
    // The caller drops the remembered record when this is true, so a false
    // positive deletes the last handle to a token that is still live. The
    // write landing is not the question: can the handle still be read?
    const token = "readback-token";
    markRevocationPending(token);
    expect(isRevocationDurable(token)).toBe(true);

    const original = Storage.prototype.getItem;
    const spy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, key: string) {
        if (key.startsWith("ente:pending:")) throw new Error("unreadable");
        return original.call(this, key);
      });
    try {
      expect(isRevocationDurable(token)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("a park whose value is corrupted is not durable either", () => {
    // The retry validates that a pending key names the token it holds and
    // skips anything else, so a garbled value is not a handle: the record must
    // stay, or the token would be left with nothing that can retry it.
    const token = "corrupted-value-token";
    markRevocationPending(token);
    sessionStorage.setItem(`ente:pending:${token}`, JSON.stringify("other"));
    expect(isRevocationDurable(token)).toBe(false);
    sessionStorage.setItem(`ente:pending:${token}`, "not json");
    expect(isRevocationDurable(token)).toBe(false);
  });

  it("a confirmed retry forgets the record it revokes", async () => {
    const session = await signInAndRemember();
    // Memory-only park: the record is deliberately kept, because it is the
    // only handle left. When the retry later confirms, that record must go —
    // it names a token museum has just deleted, so unlocking can only fail.
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    markRevocationPending(session.token);
    setItem.mockRestore();
    expect(isRevocationDurable(session.token)).toBe(false);
    expect(rememberedDeviceFor(session.token)).not.toBeNull();

    const online = { accountLogout: vi.fn(async () => {}) };
    await expect(retryPendingRevocations(online)).resolves.toStrictEqual([]);
    expect(rememberedDeviceFor(session.token)).toBeNull();
  });

  it("keeps a second unrevoked token — one failure never overwrites another", async () => {
    markRevocationPending("token-a");
    markRevocationPending("token-b");
    expect(pendingRevocationsSnapshot()).toStrictEqual(["token-a", "token-b"]);

    // A retry that confirms only B must leave A parked.
    const onlyB = {
      accountLogout: vi.fn(async (token: string) => {
        if (token !== "token-b") throw new Error("offline");
      }),
    };
    await expect(retryPendingRevocations(onlyB)).resolves.toStrictEqual([
      "token-a",
    ]);
    expect(pendingRevocationsSnapshot()).toStrictEqual(["token-a"]);
  });

  it("compares-and-clears one token without touching the others", () => {
    markRevocationPending("token-a");
    markRevocationPending("token-b");
    clearPendingRevocation("token-a");
    expect(pendingRevocationsSnapshot()).toStrictEqual(["token-b"]);
    expect(pendingRaw("token-b")).toBe(JSON.stringify("token-b"));
  });

  it("keeps the pending token and the warning when storage refuses to write", () => {
    // try/finally: a throwing setItem left in place silently turns every
    // later `rememberDevice` into a no-op and makes unrelated tests pass or
    // fail for the wrong reason.
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    try {
      markRevocationPending(TOKEN);
      expect(pendingRaw(TOKEN)).toBeNull();
      // In memory, so the warning row and the retry still have something.
      expect(pendingRevocationsSnapshot()).toStrictEqual([TOKEN]);
    } finally {
      setItem.mockRestore();
    }
  });

  it("the pending-revocation store survives a Forget, unlike the record", () => {
    rememberDevice({
      email: EMAIL,
      userId: USER_ID,
      token: TOKEN,
      masterKeyB64: "",
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    });
    forgetDevice(TOKEN);
    markRevocationPending(TOKEN);
    expect(rememberedDeviceSnapshot()).toBeNull();
    expect(pendingRevocationsSnapshot()).toStrictEqual([TOKEN]);
  });

  it("Sign out keeps a parked token it did not revoke", () => {
    // Sign out revokes this tab's session token and nothing else: a parked
    // token belongs to an earlier session nobody has confirmed revoked, and
    // dropping the list here would lose the only handle on it.
    markRevocationPending("earlier-session-token");
    clearAccountSession();
    expect(pendingRevocationsSnapshot()).toStrictEqual([
      "earlier-session-token",
    ]);
    expect(pendingRaw("earlier-session-token")).toBe(
      JSON.stringify("earlier-session-token"),
    );
  });

  it("a failed retry with storage refusing writes still keeps the token", async () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    try {
      markRevocationPending(TOKEN);
      const offline = {
        accountLogout: vi.fn(async () => {
          throw new Error("offline");
        }),
      };
      await expect(retryPendingRevocations(offline)).resolves.toStrictEqual([
        TOKEN,
      ]);
      // The retry used to end with a storage re-read and lose the token.
      expect(pendingRevocationsSnapshot()).toStrictEqual([TOKEN]);
    } finally {
      setItem.mockRestore();
    }
  });

  it("a successful re-park clears the memory-only flag", () => {
    // A refusal followed by a success must report the token as durable: the
    // caller keeps the remembered record only while it is not.
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw new Error("quota");
      });
    try {
      expect(markRevocationPending(TOKEN)).toBe(false);
      expect(isRevocationDurable(TOKEN)).toBe(false);
      expect(markRevocationPending(TOKEN)).toBe(true);
      expect(isRevocationDurable(TOKEN)).toBe(true);
      expect(pendingRevocationsSnapshot()).toStrictEqual([TOKEN]);
    } finally {
      setItem.mockRestore();
    }
  });

  it("a second memory-only park does not overwrite the first", () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    try {
      markRevocationPending("token-a");
      markRevocationPending("token-b");
      expect(pendingRevocationsSnapshot()).toStrictEqual([
        "token-a",
        "token-b",
      ]);
    } finally {
      setItem.mockRestore();
    }
  });

  it("reports a memory-only park as not durable, and a written one as durable", () => {
    // A previous test in this file leaves setItem throwing; this one needs a
    // working store for its first half.
    vi.restoreAllMocks();
    sessionStorage.clear();
    resetAccountStoresForTests();
    markRevocationPending(TOKEN);
    expect(isRevocationDurable(TOKEN)).toBe(true);

    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    markRevocationPending("memory-only");
    // This is what decides whether the remembered record may be dropped: a
    // memory-only token would not survive a reload.
    expect(isRevocationDurable("memory-only")).toBe(false);
    vi.restoreAllMocks();
    sessionStorage.clear();
    resetAccountStoresForTests();
  });

  it("a confirmed clear that cannot be written does not resurrect the token", async () => {
    markRevocationPending("token-a");
    markRevocationPending("token-b");
    // Storage now refuses writes, leaving the stored list as [a, b].
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    try {
      clearPendingRevocation("token-a");
      // Without a tombstone, storage ∪ memory would report "a" as pending
      // again and offer to revoke a token museum already retired.
      expect(pendingRevocationsSnapshot()).toStrictEqual(["token-b"]);
    } finally {
      setItem.mockRestore();
    }
  });

  it("Sign out drops the record of a session that only ever lived in memory", () => {
    // When storage refuses the session write the session exists only in
    // `memoryOnlySession`. Sign out must still find its token and drop that
    // token's record, or the user signs out and stays remembered.
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw new Error("quota");
      });
    try {
      saveAccountSession({
        email: EMAIL,
        userId: USER_ID,
        token: TOKEN,
        masterKeyB64: "x",
        keyAttributes: {
          kekSalt: "s",
          encryptedKey: "e",
          keyDecryptionNonce: "n",
          publicKey: "p",
          encryptedSecretKey: "esk",
          secretKeyDecryptionNonce: "skn",
          memLimit: 8192,
          opsLimit: 1,
        },
      });
      rememberDevice({
        email: EMAIL,
        userId: USER_ID,
        token: TOKEN,
        masterKeyB64: "",
        keyAttributes: {
          kekSalt: "s",
          encryptedKey: "e",
          keyDecryptionNonce: "n",
          publicKey: "p",
          encryptedSecretKey: "esk",
          secretKeyDecryptionNonce: "skn",
          memLimit: 8192,
          opsLimit: 1,
        },
      });
      expect(rememberedDeviceFor(TOKEN)).not.toBeNull();
      clearAccountSession();
      expect(rememberedDeviceFor(TOKEN)).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it("Sign out drops only its own token's record, never another sign-in's", async () => {
    // Two signs-in remembered side by side (per-token keys). Signing out of
    // one must leave the other's record — and its parked token — alone.
    const mine = await signInAndRemember();
    const other = { ...mine, token: "another-sign-in" };
    rememberDevice(other);
    markRevocationPending("earlier-session-token");

    clearAccountSession();

    expect(rememberedDeviceFor(mine.token)).toBeNull();
    expect(rememberedDeviceFor(other.token)?.token).toBe("another-sign-in");
    expect(pendingRevocationsSnapshot()).toStrictEqual([
      "earlier-session-token",
    ]);
  });

  it("a retry that parks a token mid-flight reports it, not a stale list", async () => {
    markRevocationPending("token-a");
    const client = {
      accountLogout: vi.fn(async (token: string) => {
        if (token === "token-a") markRevocationPending("token-b");
        throw new Error("offline");
      }),
    };
    await expect(retryPendingRevocations(client)).resolves.toStrictEqual([
      "token-a",
      "token-b",
    ]);
  });

  it("unlocks a remembered device with the password — no network, same key", async () => {
    const session = await signInAndRemember();
    reopenTab();
    expect(accountSnapshot()).toBeNull();
    expect(rememberedDeviceSnapshot()).not.toBeNull();

    const callsBefore = calls.length;
    const unlocked = await unlockRememberedDevice(rememberedOrFail(), PASSWORD);
    expect(calls.length).toBe(callsBefore);
    expect(unlocked.masterKeyB64).toBe(session.masterKeyB64);
    expect(unlocked.token).toBe(TOKEN);
    expect(unlocked.userId).toBe(USER_ID);

    saveAccountSession(unlocked);
    expect(accountSnapshot()?.masterKeyB64).toBe(session.masterKeyB64);
    // Unlocking must not widen what is persisted.
    expect(String(localStorage.getItem(`ente:device:${TOKEN}`))).not.toContain(
      session.masterKeyB64,
    );
  });

  it("rejects a wrong password and stores nothing", async () => {
    const session = await signInAndRemember();
    reopenTab();
    await expect(
      unlockRememberedDevice(rememberedOrFail(), "not-the-password"),
    ).rejects.toBeInstanceOf(WrongPasswordError);
    expect(sessionStorage.getItem("ente:account")).toBeNull();
    expect(accountSnapshot()).toBeNull();
    expect(String(localStorage.getItem(`ente:device:${TOKEN}`))).not.toContain(
      session.masterKeyB64,
    );
  });

  it("distinct tokens never share a storage key", () => {
    // "ü" is one code point; "Ã¼" is what its UTF-8 bytes look like if read
    // as Latin-1. Hex-encoding the bytes made them the same key, and a token
    // that merely looks like hex collided with the hex of another. The
    // encoded form is now prefixed, so it cannot meet a literal token.
    const remember = (token: string) =>
      rememberDevice({
        email: EMAIL,
        userId: USER_ID,
        token,
        masterKeyB64: "",
        keyAttributes: {
          kekSalt: "s",
          encryptedKey: "e",
          keyDecryptionNonce: "n",
          publicKey: "p",
          encryptedSecretKey: "esk",
          secretKeyDecryptionNonce: "skn",
          memLimit: 8192,
          opsLimit: 1,
        },
      });
    remember("ü");
    const afterFirst = storedRememberedKeys().length;
    remember("\u00c3\u00bc");
    expect(storedRememberedKeys().length).toBe(afterFirst + 1);
    // A token that looks like hex must not collide with the hex form of it.
    remember("616263");
    expect(storedRememberedKeys().length).toBe(afterFirst + 2);
    remember("abc");
    expect(storedRememberedKeys().length).toBe(afterFirst + 3);
    expect(rememberedDeviceFor("ü")?.token).toBe("ü");
    expect(rememberedDeviceFor("abc")?.token).toBe("abc");
  });

  it("two tokens are remembered side by side — one key per token", async () => {
    // The reason for the layout: with one shared `ente:device` value, the
    // second sign-in silently deleted the first token's record, and a
    // revocation of the first could then leave nothing to retry.
    const first = await signInAndRemember();
    const second = { ...first, token: "another-tab-token" };
    rememberDevice(second);

    expect(storedRememberedKeys().sort()).toStrictEqual(
      [`ente:device:${first.token}`, `ente:device:${second.token}`].sort(),
    );
    // Per-token lookup answers for each, independently.
    expect(rememberedDeviceFor(first.token)?.token).toBe(first.token);
    expect(rememberedDeviceFor(second.token)?.token).toBe(second.token);
    expect(
      otherRememberedDevices(first.token).map((r) => r.token),
    ).toStrictEqual([second.token]);

    // Forgetting one leaves the other exactly as it was.
    forgetDevice(first.token);
    expect(rememberedDeviceFor(first.token)).toBeNull();
    expect(rememberedDeviceFor(second.token)?.token).toBe(second.token);
  });

  it("another tab's change to a record notifies this tab — legacy key included", () => {
    // The listener re-reads on a `storage` event. Its filter must catch the
    // legacy key too: "ente:device" does not start with "ente:device:", so a
    // migrating tab's removal of it would otherwise go unnoticed here.
    rememberDevice({
      email: EMAIL,
      userId: USER_ID,
      token: TOKEN,
      masterKeyB64: "",
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    });
    expect(rememberedDeviceSnapshot()).not.toBeNull();
    let notified = 0;
    const unsubscribe = subscribeRememberedDevice(() => {
      notified++;
    });
    try {
      // Simulate the other tab: the key is gone, the event fires.
      localStorage.removeItem(`ente:device:${TOKEN}`);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: `ente:device:${TOKEN}`,
          newValue: null,
        }),
      );
      expect(notified).toBeGreaterThan(0);
      expect(rememberedDeviceSnapshot()).toBeNull();

      const before = notified;
      window.dispatchEvent(
        new StorageEvent("storage", { key: "ente:device", newValue: null }),
      );
      expect(notified).toBeGreaterThan(before);
    } finally {
      unsubscribe();
    }
  });

  it("migrates a record written by the single-key layout", async () => {
    // Upgrading from the pre-per-token build must not look like a sign-out.
    // Asserted on STORAGE, not on a re-imported module's snapshot: the
    // migration is a module-load side effect, and a snapshot read across
    // `vi.resetModules()` depends on import ordering inside the suite.
    const legacy = {
      email: EMAIL,
      userId: USER_ID,
      token: TOKEN,
      rememberedAt: 12345,
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    };
    localStorage.setItem("ente:device", JSON.stringify(legacy));
    vi.resetModules();
    await import("./account");
    // The old key is gone and the record now lives under its own token.
    expect(localStorage.getItem("ente:device")).toBeNull();
    const migrated = JSON.parse(
      String(localStorage.getItem(`ente:device:${TOKEN}`)),
    ) as { email: string; token: string; rememberedAt: number };
    expect(migrated.token).toBe(TOKEN);
    expect(migrated.email).toBe(EMAIL);
    expect(migrated.rememberedAt).toBe(12345);
    vi.resetModules();
    await import("./account");
  });

  it("a legacy-only load presents the remembered device, not the sign-in form", async () => {
    // The migration's whole purpose: a browser holding a record under the old
    // key must come up LOCKED. The snapshot is read before the migration runs,
    // so unless the migration re-reads it, storage is re-keyed and the form
    // still shows "sign in" — the one load this code exists for.
    localStorage.setItem(
      "ente:device",
      JSON.stringify({
        email: EMAIL,
        userId: USER_ID,
        token: TOKEN,
        rememberedAt: 999,
        keyAttributes: {
          kekSalt: "s",
          encryptedKey: "e",
          keyDecryptionNonce: "n",
          publicKey: "p",
          encryptedSecretKey: "esk",
          secretKeyDecryptionNonce: "skn",
          memLimit: 8192,
          opsLimit: 1,
        },
      }),
    );
    vi.resetModules();
    const reloaded = await import("./account");
    expect(reloaded.rememberedDeviceSnapshot()?.token).toBe(TOKEN);
    vi.resetModules();
    await import("./account");
  });

  it("migration never overwrites an existing per-token record", async () => {
    // Two tabs, or a tab that loads after the user forgot the token: the
    // legacy key must not resurrect or replace what the per-token layout
    // already holds.
    const record = (email: string) => ({
      email,
      userId: USER_ID,
      token: TOKEN,
      rememberedAt: 1,
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    });
    localStorage.setItem(`ente:device:${TOKEN}`, JSON.stringify(record("new")));
    localStorage.setItem("ente:device", JSON.stringify(record("legacy")));
    vi.resetModules();
    await import("./account");
    const kept = JSON.parse(
      String(localStorage.getItem(`ente:device:${TOKEN}`)),
    ) as { email: string };
    expect(kept.email).toBe("new");
    expect(localStorage.getItem("ente:device")).toBeNull();
    vi.resetModules();
    await import("./account");
  });

  it("lists other tokens' records and forgets exactly those", async () => {
    // Reachable without any failure: remember A, close the tab without
    // signing out, remember B. A's record stays on disk holding a live token
    // that no screen shows — this is the API the settings row uses.
    const first = await signInAndRemember();
    const second = { ...first, token: "later-sign-in" };
    rememberDevice(second);

    expect(
      otherRememberedDevices(second.token).map((r) => r.token),
    ).toStrictEqual([first.token]);
    forgetDevice(first.token);
    expect(rememberedDeviceFor(first.token)).toBeNull();
    // The caller's own record survives.
    expect(rememberedDeviceFor(second.token)?.token).toBe("later-sign-in");
    expect(otherRememberedDevices(second.token)).toStrictEqual([]);
  });

  it("a record stored under another token's key is ignored, not trusted", () => {
    // A malformed or hand-edited key must not be able to delete a different
    // token's record when it is dropped.
    localStorage.setItem(
      "ente:device:someone-elses-token",
      JSON.stringify({
        email: EMAIL,
        userId: USER_ID,
        token: TOKEN,
        rememberedAt: 1,
        keyAttributes: {
          kekSalt: "s",
          encryptedKey: "e",
          keyDecryptionNonce: "n",
          publicKey: "p",
          encryptedSecretKey: "esk",
          secretKeyDecryptionNonce: "skn",
          memLimit: 8192,
          opsLimit: 1,
        },
      }),
    );
    resetAccountStoresForTests();
    expect(rememberedDeviceSnapshot()).toBeNull();
  });

  it("parking two tokens keeps both — one key per token", () => {
    markRevocationPending("token-a");
    markRevocationPending("token-b");
    expect(pendingRevocationsSnapshot().sort()).toStrictEqual([
      "token-a",
      "token-b",
    ]);
    clearPendingRevocation("token-a");
    expect(pendingRevocationsSnapshot()).toStrictEqual(["token-b"]);
  });

  it("sign-out forgets the device as well as the tab session", async () => {
    await signInAndRemember();
    clearAccountSession();
    expect(accountSnapshot()).toBeNull();
    expect(sessionStorage.getItem("ente:account")).toBeNull();
    expect(storedRememberedKeys()).toStrictEqual([]);
    expect(rememberedDeviceSnapshot()).toBeNull();
  });

  it("forgetting the device leaves no token behind", async () => {
    const session = await signInAndRemember();
    forgetDevice(session.token);
    expect(localStorage.getItem(`ente:device:${session.token}`)).toBeNull();
    expect(rememberedDeviceSnapshot()).toBeNull();
    // The live tab session is untouched by the narrower action.
    expect(accountSnapshot()?.token).toBe(TOKEN);
  });
});
