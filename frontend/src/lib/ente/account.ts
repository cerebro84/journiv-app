import type { EnteAlbumAsset } from "./album";
import { base64ToBytes, bytesToBase64, bytesToBase64UrlSafe } from "./encoding";
import { resetDecryptCachesForSessionChange } from "./decryptService";
import { defineSecret } from "./secrets";
import { loadSodium } from "./sodium";
import { createSrpSession } from "./srp";
import type { EnteProxyClient } from "./api";
import { loadAlbumAssets } from "./album";

/**
 * Ente account login (phase 2a) — the chain from docs/ente-integration.md:
 *
 *   password → KEK (Argon2id, server params, in a worker) → login key
 *   → SRP-6a handshake (srp.ts) → museum token + keyAttributes
 *   → master key (secretbox under the KEK)
 *   → [2FA: TOTP code → sealed token, opened with the account keypair]
 *
 * Custody: the password, KEK, login key and master key exist only in this
 * tab. What crosses journiv's proxy is SRP handshake math and ciphertext;
 * what we persist is sessionStorage only (dies with the tab), same policy
 * as the album key. See sessionAccount below for the store.
 */

/** Tolerant view of museum's keyAttributes (all fields we consume). */
export interface EnteKeyAttributes {
  kekSalt: string;
  encryptedKey: string;
  keyDecryptionNonce: string;
  publicKey: string;
  encryptedSecretKey: string;
  secretKeyDecryptionNonce: string;
  memLimit: number;
  opsLimit: number;
}

export interface SrpAttributes {
  srpUserID: string;
  srpSalt: string;
  kekSalt: string;
  opsLimit: number;
  memLimit: number;
}

export interface AccountSession {
  email: string;
  userId: number;
  /** Museum auth token (X-Auth-Token). Held in this tab only. */
  token: string;
  /** The account master key, base64. Held in this tab only. */
  masterKeyB64: string;
  keyAttributes: EnteKeyAttributes;
}

/**
 * Raised when museum answers the SRP login with a second-factor challenge.
 * Carries the KEK (this tab's memory only — the UI holds it in a ref until
 * the TOTP step swaps it for the sealed token) and the pending session id.
 */
export class TwoFactorRequiredError extends Error {
  constructor(
    readonly twoFactorSessionId: string,
    readonly kek: Uint8Array,
  ) {
    super("two-factor required");
    this.name = "TwoFactorRequiredError";
  }
}

// --- The login-flow KEK derivation, off the main thread -------------------

let kdfWorker: Worker | null = null;
let kdfRpcId = 0;

function getKdfWorker(): Worker {
  if (!kdfWorker) {
    kdfWorker = new Worker(new URL("./enteWorker.ts", import.meta.url), {
      type: "module",
    });
  }
  return kdfWorker;
}

/**
 * Derive the KEK on a worker: museum accepts up to 1 GiB Argon2id params,
 * which would stall the main thread for seconds. One lazy worker per tab
 * for the whole account-login surface (login is a once-per-tab event, not
 * a per-tile one, so the decryptService queue's concerns do not apply).
 */
export function deriveKekInWorker(
  password: string,
  saltB64: string,
  opsLimit: number,
  memLimit: number,
): Promise<Uint8Array> {
  const worker = getKdfWorker();
  const id = ++kdfRpcId;
  return new Promise<Uint8Array>((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.id !== id) return;
      cleanup();
      if (event.data.ok) resolve(event.data.bytes as Uint8Array);
      else reject(new Error(event.data.message));
    };
    // A worker runtime error (load failure, crash) must reject the caller —
    // a never-settling promise here would leave the login spinner spinning
    // forever.
    const onError = (event: ErrorEvent) => {
      cleanup();
      event.preventDefault();
      reject(new Error("account key derivation worker failed"));
    };
    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    try {
      worker.postMessage({
        id,
        kind: "pwhash",
        password,
        saltB64,
        opsLimit,
        memLimit,
      });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

/** login key = first 16 bytes of crypto_kdf_derive_from_key(32, 1, "loginctx", KEK). */
export async function deriveLoginKey(kek: Uint8Array): Promise<Uint8Array> {
  const sodium = await loadSodium();
  const subkey = sodium.crypto_kdf_derive_from_key(32, 1, "loginctx", kek);
  return subkey.slice(0, 16);
}

// --- The login chain ------------------------------------------------------

/**
 * The subset of the proxy client the chain needs — `EnteProxyClient`
 * implements these in account mode (api.ts). An interface so the chain is
 * testable against a fake museum.
 */
export interface AccountProxy {
  srpAttributes(email: string): Promise<SrpAttributes>;
  createSrpSession(body: {
    srpUserID: string;
    srpA: string;
  }): Promise<{ sessionID: string; srpB: string }>;
  verifySrpSession(body: {
    sessionID: string;
    srpUserID: string;
    srpM1: string;
  }): Promise<{
    id: number;
    token?: string;
    encryptedToken?: string;
    twoFactorSessionID?: string;
    keyAttributes?: EnteKeyAttributes;
    srpM2?: string;
  }>;
  verifyTwoFactor(body: { code: string; sessionID: string }): Promise<{
    id: number;
    keyAttributes: EnteKeyAttributes;
    encryptedToken: string;
  }>;
}

async function unwrapMasterKey(
  keyAttributes: EnteKeyAttributes,
  kek: Uint8Array,
): Promise<Uint8Array> {
  const sodium = await loadSodium();
  return sodium.crypto_secretbox_open_easy(
    base64ToBytes(keyAttributes.encryptedKey),
    base64ToBytes(keyAttributes.keyDecryptionNonce),
    kek,
  );
}

/**
 * The sealed-token path: the token is crypto_box_seal'd to the account's
 * keypair (secret key = secretbox under the master key). Returned as the
 * base64url string museum expects as X-Auth-Token.
 */
async function openSealedToken(
  encryptedToken: string,
  keyAttributes: EnteKeyAttributes,
  masterKey: Uint8Array,
): Promise<string> {
  const sodium = await loadSodium();
  const secretKey = sodium.crypto_secretbox_open_easy(
    base64ToBytes(keyAttributes.encryptedSecretKey),
    base64ToBytes(keyAttributes.secretKeyDecryptionNonce),
    masterKey,
  );
  const tokenBytes = sodium.crypto_box_seal_open(
    base64ToBytes(encryptedToken),
    base64ToBytes(keyAttributes.publicKey),
    secretKey,
  );
  return bytesToBase64UrlSafe(tokenBytes);
}

/**
 * Sign in with email + password. Resolves with the account session, or
 * rejects with `TwoFactorRequiredError` (carry on with `completeTwoFactor`).
 * The password never leaves this function's scope.
 */
export async function loginWithPassword(
  proxy: AccountProxy,
  email: string,
  password: string,
): Promise<AccountSession> {
  const attributes = await proxy.srpAttributes(email);

  // KEK on the worker (up to 1 GiB Argon2id); login key from it.
  const kek = await deriveKekInWorker(
    password,
    attributes.kekSalt,
    attributes.opsLimit,
    attributes.memLimit,
  );
  const loginKey = await deriveLoginKey(kek);

  const session = createSrpSession(
    base64ToBytes(attributes.srpSalt),
    attributes.srpUserID,
    loginKey,
  );
  const remote = await proxy.createSrpSession({
    srpUserID: attributes.srpUserID,
    srpA: bytesToBase64(session.publicA()),
  });
  const { m1 } = await session.computeM1(base64ToBytes(remote.srpB));
  const verified = await proxy.verifySrpSession({
    sessionID: remote.sessionID,
    srpUserID: attributes.srpUserID,
    srpM1: bytesToBase64(m1),
  });

  // Mutual authentication: museum must prove it derived the same session
  // key (M2 = H(A | M1 | K)). Skipping this would trust a response an
  // active attacker could have forged.
  if (typeof verified.srpM2 !== "string") {
    throw new Error("ente login response carried no server proof (srpM2)");
  }
  session.verifyM2(base64ToBytes(verified.srpM2));

  if (verified.twoFactorSessionID) {
    // The KEK is still needed to open the sealed token after the second
    // factor; it travels only on this error, into the caller's memory —
    // never into storage.
    throw new TwoFactorRequiredError(verified.twoFactorSessionID, kek);
  }

  const keyAttributes = verified.keyAttributes;
  if (!keyAttributes) {
    throw new Error("login response carried no keyAttributes");
  }
  const masterKey = await unwrapMasterKey(keyAttributes, kek);
  const token = verified.token
    ? verified.token
    : verified.encryptedToken
      ? await openSealedToken(verified.encryptedToken, keyAttributes, masterKey)
      : undefined;
  if (!token) {
    throw new Error("login response carried neither token nor encryptedToken");
  }
  // Best-effort scrub: the KEK and master key live on as base64 in the
  // returned session (sessionStorage policy), but the raw KEK byte array is
  // no longer needed on the no-2FA path.
  kek.fill(0);
  return {
    email,
    userId: verified.id,
    token,
    masterKeyB64: bytesToBase64(masterKey),
    keyAttributes,
  };
}

/**
 * Second factor: exchange a TOTP code for the sealed token. `kek` is the
 * one `loginWithPassword` derived (kept in the UI component's memory until
 * this call); the token comes back crypto_box_seal'd to the account keypair,
 * whose secret key is a secretbox under the master key.
 */
export async function completeTwoFactor(
  proxy: AccountProxy,
  input: {
    code: string;
    twoFactorSessionId: string;
    kek: Uint8Array;
  },
): Promise<AccountSession> {
  const verified = await proxy.verifyTwoFactor({
    code: input.code,
    sessionID: input.twoFactorSessionId,
  });
  const masterKey = await unwrapMasterKey(verified.keyAttributes, input.kek);
  const token = await openSealedToken(
    verified.encryptedToken,
    verified.keyAttributes,
    masterKey,
  );
  return {
    email: "", // filled by the caller from the login attempt
    userId: verified.id,
    token,
    masterKeyB64: bytesToBase64(masterKey),
    keyAttributes: verified.keyAttributes,
  };
}

// --- The account store (sessionStorage, reactive) -------------------------

const ACCOUNT_STORE_KEY = "ente:account";

type Listener = () => void;
const listeners = new Set<Listener>();
// Initialized once at module load; replaced only on emit, so
// useSyncExternalStore's getSnapshot stays referentially stable.
let snapshot: AccountSession | null = storedAccount();
// When sessionStorage rejects a write (private mode, quota), the session
// still WORKS for this page load: the in-memory snapshot is the source of
// truth and storage is best-effort persistence. Without this, a blocked
// store would silently sign the user out one tick after signing in.
let memoryOnlySession: AccountSession | null = null;

function storedAccount(): AccountSession | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(ACCOUNT_STORE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AccountSession>;
    if (
      typeof parsed.email !== "string" ||
      typeof parsed.token !== "string" ||
      typeof parsed.masterKeyB64 !== "string" ||
      typeof parsed.userId !== "number" ||
      !parsed.keyAttributes
    ) {
      return null;
    }
    return parsed as AccountSession;
  } catch {
    return null;
  }
}

function emitAccountChange(): void {
  snapshot = storedAccount() ?? memoryOnlySession;
  for (const listener of [...listeners]) listener();
}

export function subscribeAccount(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function accountSnapshot(): AccountSession | null {
  return snapshot;
}

/** Persist the signed-in account for this tab (sessionStorage only). */
export function saveAccountSession(session: AccountSession): void {
  try {
    sessionStorage.setItem(ACCOUNT_STORE_KEY, JSON.stringify(session));
    memoryOnlySession = null;
  } catch {
    // Storage unavailable: hold the session in memory so the sign-in still
    // works for this page load — it just does not survive a reload.
    memoryOnlySession = session;
  }
  // A new account must not inherit the previous session's decrypted bytes
  // or blob handles (museum file ids are not scoped to an account).
  resetDecryptCachesForSessionChange();
  emitAccountChange();
}

/** Sign out of Ente in this tab. */
export function clearAccountSession(): void {
  try {
    sessionStorage.removeItem(ACCOUNT_STORE_KEY);
  } catch {
    // Nothing persisted anyway.
  }
  memoryOnlySession = null;
  // Sign-out revokes every decrypted byte and blob handle the session held.
  resetDecryptCachesForSessionChange();
  emitAccountChange();
}

// --- Owned collections (the picker's album list) ---------------------------

/** One owned album, decrypted in this tab. `key` never leaves the tab. */
export interface AccountAlbum {
  id: string;
  name: string;
  /** Non-enumerable secret (defineSecret) — like the picker's asset keys. */
  key: Uint8Array;
}

export interface AccountCollectionsClient {
  accountCollections(
    museumToken: string,
    sinceTime?: number,
  ): Promise<Array<Record<string, unknown>>>;
  accountCollectionDiff(
    museumToken: string,
    collectionId: string,
    sinceTime?: number,
  ): Promise<{ files: Array<Record<string, unknown>>; hasMore: boolean }>;
}

/**
 * Every asset of every owned album, indexed by museum file id.
 *
 * The gallery's media rows carry only `origin.external_id` (the file id) —
 * no collection id — so account-mode tiles resolve their asset (and its
 * per-file key) through this index. Keys stay non-enumerable; the index is
 * built fresh per query and never persisted.
 */
export async function loadAccountAssetIndex(
  client: EnteProxyClient,
  session: AccountSession,
): Promise<Map<number, EnteAlbumAsset>> {
  const albums = await loadAccountAlbums(client, session);
  const index = new Map<number, EnteAlbumAsset>();
  for (const album of albums) {
    // One broken album must not blank the gallery: a diff that throws (proxy
    // hiccup, one unreadable collection) costs only its own photos.
    try {
      const { assets } = await loadAlbumAssets(client, album.key, (sinceTime) =>
        client.accountCollectionDiff(session.token, album.id, sinceTime),
      );
      for (const asset of assets) {
        index.set(asset.id, asset);
      }
    } catch {
      // Album skipped; the rest of the index stays usable.
    }
  }
  return index;
}

/**
 * List the account's OWNED albums: unwrap each collection key with the
 * master key (secretbox), decrypt names where they are encrypted, and skip
 * anything that fails or is not owned (shared-in collections use crypto_box
 * sealed keys — out of scope, phase 2a attaches to the user's own albums).
 */
export async function loadAccountAlbums(
  client: {
    accountCollections(
      museumToken: string,
      sinceTime?: number,
    ): Promise<Array<Record<string, unknown>>>;
  },
  session: AccountSession,
): Promise<AccountAlbum[]> {
  const sodium = await loadSodium();
  const masterKey = base64ToBytes(session.masterKeyB64);
  const rows = await client.accountCollections(session.token, 0);
  const albums: AccountAlbum[] = [];
  for (const raw of rows) {
    try {
      if (raw.isDeleted === true) continue;
      const id = String(raw.id ?? "");
      if (!id) continue;
      if (
        typeof raw.encryptedKey !== "string" ||
        typeof raw.keyDecryptionNonce !== "string"
      ) {
        continue; // not ours (sealed to another user's key) or malformed
      }
      const key = sodium.crypto_secretbox_open_easy(
        base64ToBytes(raw.encryptedKey),
        base64ToBytes(raw.keyDecryptionNonce),
        masterKey,
      );
      // Name: plaintext on newer accounts, secretbox under the collection
      // key on older ones; museum sets `name` to "" to mean "encrypted".
      let name = typeof raw.name === "string" ? raw.name : "";
      if (
        !name &&
        typeof raw.encryptedName === "string" &&
        typeof raw.nameDecryptionNonce === "string"
      ) {
        name = new TextDecoder().decode(
          sodium.crypto_secretbox_open_easy(
            base64ToBytes(raw.encryptedName),
            base64ToBytes(raw.nameDecryptionNonce),
            key,
          ),
        );
      }
      albums.push(
        // Non-enumerable key: never serialized, never logged, never sent.
        defineSecret({ id, name: name || `Album ${id}` }, "key", key),
      );
    } catch {
      // One unreadable collection must not hide the others.
    }
  }
  return albums;
}
