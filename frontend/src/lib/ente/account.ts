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
 * tab. What crosses journiv's proxy is SRP handshake math and ciphertext.
 * The live session — master key included — is sessionStorage only and dies
 * with the tab, same policy as the album key. Phase 2c adds a second,
 * narrower store for "remember this device": the museum token plus the
 * account's keyAttributes, which hold no plaintext key (the master key is
 * sealed under the KEK, the account secret key under the master key) while
 * the salt, nonces, public key and Argon2id limits are not secret at all.
 * The master key is never persisted, so reopening a tab asks
 * for the password once and re-derives the KEK here. See the two stores at
 * the bottom of the login section.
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
  // Capture the token BEFORE anything is cleared. A session whose write was
  // refused lives only in `memoryOnlySession`, so reading it after nulling
  // that field silently left the remembered record in place — the user signed
  // out and their device stayed remembered.
  const sessionToken = memoryOnlySession?.token ?? snapshot?.token ?? null;
  try {
    sessionStorage.removeItem(ACCOUNT_STORE_KEY);
  } catch {
    // Nothing persisted anyway.
  }
  // Drop THIS session's remembered record only. Another token's record
  // belongs to another sign-in (possibly another account in another tab) and
  // is not this tab's to delete — round 6's per-token fix.
  memoryOnlySession = null;
  if (sessionToken) forgetDevice(sessionToken);
  // Sign-out revokes every decrypted byte and blob handle the session held.
  resetDecryptCachesForSessionChange();
  // Parked tokens are NOT cleared here. Sign out revokes this tab's session
  // token and nothing else; a parked token belongs to an earlier session
  // that was never confirmed revoked, and dropping it here would delete the
  // only handle on a session still open at museum. Each leaves the list when
  // its own revocation is confirmed.
  emitAccountChange();
}

// --- The remembered device (phase 2c) --------------------------------------
//
// What persists across tabs and browser restarts: the museum bearer token and
// the account's keyAttributes. No plaintext key is in there — `encryptedKey`
// and `encryptedSecretKey` are the master key sealed under the KEK and the
// account secret key sealed under the master key — while the salt, nonces,
// public key and Argon2id limits are not secret at all (museum answers those
// for any address). What never reaches durable storage: the password, the
// KEK, the login key and the master key. (The live session is sessionStorage,
// as in 2a — tab lifetime, including a browser's own session restore.)
//
// Reopening asks for the password once, re-derives the KEK from the stored
// (server-issued) Argon2id parameters and unwraps the master key into this
// tab only — the same unwrap the login does. No SRP round-trip and no second
// factor are involved: TOTP guards the ISSUANCE of the token, which this
// record already holds.

/** Raised when a password and a remembered record do not agree. */
export class WrongPasswordError extends Error {
  constructor() {
    super(
      "that password does not unlock this device — or the remembered data is damaged. Try again, or forget this device and sign in again.",
    );
    this.name = "WrongPasswordError";
  }
}

/**
 * Tokens whose revocation has not been confirmed, oldest first.
 *
 * A parked token is a credential the browser has no other copy of: "Forget
 * this device" removes the record once the park is written, and a tab
 * killed mid-request would otherwise lose the only handle on a session that
 * is still open at museum. So the token is parked BEFORE the request is made
 * and removed only once museum confirms, which makes a crash, a failed call
 * and a silent overwrite all recoverable. When the park itself cannot be
 * written, the caller keeps the remembered record instead — that record is
 * then the only handle.
 *
 * It is a LIST because two failures must not collapse into one: a second
 * unrevoked token would be lost by a single-value store. Clear is
 * compare-and-remove, so a retry can only retire the token it actually
 * revoked.
 *
 * Tab lifetime (`sessionStorage`): it dies with the tab like the session it
 * belonged to. "Sign out" deliberately does NOT clear it — it revokes only
 * this tab's session token, while a parked token belongs to an earlier
 * session nobody confirmed revoked, so clearing here used to delete the one
 * handle on a session still open at museum.
 */
// --- Per-token keys (phase 2c, review round 6) ------------------------------
//
// Every piece of persisted custody state is keyed by the TOKEN it belongs to,
// never held in a shared list or cell:
//
//   ente:device:<tokenId>     localStorage    the remembered record
//   ente:pending:<tokenId>    sessionStorage  parked for retry in this tab
//
// Why: Web Storage has no compare-and-set. With one `ente:device` value, two
// tabs could each read "absent", each write, and each read back their own
// value — a record vanished with nothing able to notice. With one key per
// token there is nothing to overwrite: a write for token A cannot touch
// token B's key, so the whole lost-update family is gone by construction
// rather than detected afterwards.

/** A token is safe in a storage key: base64url, no separators. */
function tokenId(token: string): string {
  // Tokens are base64 and therefore carry `=` padding, which must survive.
  // Anything else could contain a separator, unicode, or characters that
  // collide with the literal form: hex("abc") is "616263", which is itself a
  // valid literal token, so an unprefixed encoding can equal another token's
  // verbatim form. The encoded form is prefixed,
  // which makes it disjoint from every safe token rather than merely unlikely
  // to collide, and empty is refused rather than becoming a shared key.
  // Empty has no safe key: hex("") is "", so it would land on the single key
  // "ente:device:h:" and be read back as a record for every empty token.
  // No museum token is empty; refusing it keeps the mapping injective.
  if (token.length === 0) throw new RangeError("empty token has no key");
  if (/^[A-Za-z0-9_+/-]+=*$/.test(token)) return token;
  const hex = Array.from(new TextEncoder().encode(token))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `h:${hex}`;
}

const PENDING_PREFIX = "ente:pending:";

function pendingKey(token: string): string {
  return `${PENDING_PREFIX}${tokenId(token)}`;
}

/** Every parked token this tab holds, oldest first. */
function readPendingRevocations(): string[] {
  const tokens: string[] = [];
  try {
    for (let index = 0; index < sessionStorage.length; index++) {
      const key = sessionStorage.key(index);
      if (!key?.startsWith(PENDING_PREFIX)) continue;
      const raw = sessionStorage.getItem(key);
      if (raw === null) continue;
      try {
        const value: unknown = JSON.parse(raw);
        // Same rule as the record reader: the key must name the token it
        // holds. An entry stored under the WRONG token would otherwise be
        // retried forever — `clearPendingRevocation(value)` removes
        // `ente:pending:<value>`, not the key it was actually found under, so
        // a confirmed revocation would never remove the entry.
        if (
          typeof value === "string" &&
          value.length > 0 &&
          pendingKey(value) === key
        ) {
          tokens.push(value);
        }
      } catch {
        // An unreadable entry is skipped, not fatal: it can only hide a
        // token, never make a revoked one usable.
      }
    }
    // The enumeration completed: whatever a previous call saw, the store is
    // readable now. Resetting this only inside the loop left the flag stuck
    // true forever once it had been set and the next read found nothing.
    pendingRevocationUnreadable = false;
  } catch {
    // A storage read failure hides everything stored, but not what this page
    // already parked in memory — those are below. Record it, so a caller can
    // fail closed instead of reading "visible is empty" as "nothing pending".
    pendingRevocationUnreadable = true;
  }
  // Tokens whose write did not land live only in this page load. Without
  // them a refused write would silently drop the retry the warning promises.
  for (const token of memoryOnlyParked) {
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

let pendingSnapshotCache: string[] | null = null;
const revocationListeners = new Set<Listener>();

function emitRevocationChange(): void {
  pendingSnapshotCache = readPendingRevocations();
  for (const listener of [...revocationListeners]) listener();
}

/** The unrevoked tokens this tab is holding, oldest first. */
export function pendingRevocationsSnapshot(): string[] {
  if (pendingSnapshotCache === null) {
    pendingSnapshotCache = readPendingRevocations();
  }
  return pendingSnapshotCache;
}

export function subscribeRevocationPending(listener: Listener): () => void {
  revocationListeners.add(listener);
  return () => {
    revocationListeners.delete(listener);
  };
}

/**
 * Park a token whose revocation is about to be attempted. Writes its own key,
 * so it cannot disturb any other parked token. Returns whether the write
 * landed — a memory-only park does not survive a reload, and the caller uses
 * that to decide whether the remembered record may be dropped.
 */
export function markRevocationPending(token: string): boolean {
  let durable = true;
  try {
    sessionStorage.setItem(pendingKey(token), JSON.stringify(token));
  } catch {
    durable = false;
  }
  // A failed write still shows in this page load: keep a memory copy so the
  // warning and the retry work until the tab closes. A SUCCESSFUL write must
  // clear the flag, or a re-park after a failed one would stay reported as
  // memory-only and keep a record that no longer needs keeping.
  if (durable) memoryOnlyParked.delete(token);
  else memoryOnlyParked.add(token);
  emitRevocationChange();
  return durable;
}

/** Tokens parked in this page load whose write did not land. */
const memoryOnlyParked = new Set<string>();

/**
 * Whether a parked token would survive a reload.
 *
 * Proof by read-back, not by the outcome of the write: `setItem` can return
 * while a later read of the same store throws, and "the write landed" is not
 * the question the caller is asking. The caller drops the remembered record
 * when this is true, so a false positive deletes the last visible handle to a
 * token that is still live.
 */
export function isRevocationDurable(token: string): boolean {
  if (memoryOnlyParked.has(token)) return false;
  try {
    // The VALUE has to come back too: the retry reads it, validates that the
    // key names it, and skips anything else. A key that exists with a
    // corrupted value is not a handle — the record would be dropped and the
    // retry would silently pass over the token.
    const raw = sessionStorage.getItem(pendingKey(token));
    if (raw === null) return false;
    return JSON.parse(raw) === token;
  } catch {
    return false;
  }
}

/**
 * Remove a token whose revocation museum confirmed. Only its own key is
 * touched, so no other parked token can be affected by the outcome.
 */
export function clearPendingRevocation(token: string): void {
  memoryOnlyParked.delete(token);
  try {
    sessionStorage.removeItem(pendingKey(token));
  } catch {
    // Nothing persisted anyway; the memory copy is gone, which is what the
    // caller asked for.
  }
  emitRevocationChange();
}

/**
 * True once enumerating `sessionStorage` has thrown in this page load. The
 * caller must then fail CLOSED: "no pending tokens visible" is not "nothing
 * is pending" when the read itself failed.
 */
let pendingRevocationUnreadable = false;

export function revocationsUnreadable(): boolean {
  return pendingRevocationUnreadable;
}

/**
 * Retry every parked token. Each is retired only after its own call
 * succeeded; the rest stay parked and are reported back.
 */
export async function retryPendingRevocations(client: {
  accountLogout(museumToken: string): Promise<void>;
}): Promise<string[]> {
  for (const token of readPendingRevocations()) {
    // `revokeAccountToken` clears the park on confirmation.
    if (!(await revokeAccountToken(client, token))) continue;
    // The token is dead at museum. A record naming it can no longer unlock
    // anything — it would sit there offering a password that always fails —
    // so the confirmation is also what finishes a revocation that began with
    // a memory-only park (the record was deliberately kept then).
    forgetDevice(token);
  }
  // Re-read: a park that landed mid-flight belongs in the answer too.
  return readPendingRevocations();
}

// One record per TOKEN, never one shared cell: a write for token A cannot
// touch token B's record, so two tabs signing in as different accounts can
// both be remembered without either losing the other (review round 6).
const REMEMBERED_KEY_STEM = "ente:device";
const REMEMBERED_PREFIX = `${REMEMBERED_KEY_STEM}:`;

function rememberedKey(token: string): string {
  return `${REMEMBERED_PREFIX}${tokenId(token)}`;
}

export interface RememberedDevice {
  email: string;
  userId: number;
  /** Museum bearer token — the only live credential this record holds. */
  token: string;
  /** No plaintext key: the master key sealed under the password's KEK. */
  keyAttributes: EnteKeyAttributes;
  /** ms since epoch, so the UI can say how old the record is. */
  rememberedAt: number;
}

const rememberedListeners = new Set<Listener>();
// Read once at module load, like the account snapshot, so
// useSyncExternalStore's getSnapshot stays referentially stable.
let rememberedSnapshot: RememberedDevice | null = storedRememberedDevice();

function isKeyAttributes(value: unknown): value is EnteKeyAttributes {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.kekSalt === "string" &&
    typeof v.encryptedKey === "string" &&
    typeof v.keyDecryptionNonce === "string" &&
    typeof v.publicKey === "string" &&
    typeof v.encryptedSecretKey === "string" &&
    typeof v.secretKeyDecryptionNonce === "string" &&
    typeof v.memLimit === "number" &&
    typeof v.opsLimit === "number"
  );
}

/**
 * Allowlist, not a spread: `keyAttributes` arrives from museum's JSON (typed
 * by a cast in api.ts, so extra response fields survive) and is re-read from
 * localStorage. Copying the object whole would let any field — including one
 * a future museum version adds — reach durable storage. Only the eight fields
 * the login chain consumes are kept, on the write AND the read path.
 */
function pickKeyAttributes(value: EnteKeyAttributes): EnteKeyAttributes {
  return {
    kekSalt: value.kekSalt,
    encryptedKey: value.encryptedKey,
    keyDecryptionNonce: value.keyDecryptionNonce,
    publicKey: value.publicKey,
    encryptedSecretKey: value.encryptedSecretKey,
    secretKeyDecryptionNonce: value.secretKeyDecryptionNonce,
    memLimit: value.memLimit,
    opsLimit: value.opsLimit,
  };
}

/** Every valid remembered record, newest first. Unreadable entries skipped. */
function storedRememberedDevices(): RememberedDevice[] {
  const records: RememberedDevice[] = [];
  const keys: string[] = [];
  try {
    // `Object.keys(localStorage)` yields the Storage METHODS in jsdom, not
    // the stored keys; `key(i)` is the only reliable enumeration.
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(REMEMBERED_PREFIX)) keys.push(key);
    }
  } catch {
    return records;
  }
  for (const key of keys) {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      continue;
    }
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Partial<RememberedDevice>;
      if (
        typeof parsed.email !== "string" ||
        typeof parsed.token !== "string" ||
        typeof parsed.userId !== "number" ||
        !isKeyAttributes(parsed.keyAttributes) ||
        // The key must name the token it holds: a record stored under
        // another token's key would delete the wrong one when dropped.
        rememberedKey(parsed.token) !== key
      ) {
        continue;
      }
      records.push({
        email: parsed.email,
        userId: parsed.userId,
        token: parsed.token,
        keyAttributes: pickKeyAttributes(parsed.keyAttributes),
        rememberedAt:
          typeof parsed.rememberedAt === "number" ? parsed.rememberedAt : 0,
      });
    } catch {
      // Unreadable entry: skip it. It can only hide a record, never make a
      // revoked token usable.
    }
  }
  return records.sort((a, b) => b.rememberedAt - a.rememberedAt);
}

function storedRememberedDevice(): RememberedDevice | null {
  return storedRememberedDevices()[0] ?? null;
}

/** The pre-per-token single record's key. Read once, then migrated. */
const LEGACY_REMEMBERED_KEY = "ente:device";

/**
 * One-shot upgrade from the single-record layout: a device remembered by an
 * earlier build must not silently appear signed out after the upgrade. The
 * legacy record is validated exactly like a per-token one, re-keyed under its
 * own token, and the old key is removed. Best effort: if storage refuses, the
 * user simply signs in again.
 */
function migrateLegacyRememberedDevice(): void {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(LEGACY_REMEMBERED_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Partial<RememberedDevice>;
    if (
      typeof parsed.email === "string" &&
      typeof parsed.token === "string" &&
      typeof parsed.userId === "number" &&
      isKeyAttributes(parsed.keyAttributes)
    ) {
      const record: RememberedDevice = {
        email: parsed.email,
        userId: parsed.userId,
        token: parsed.token,
        keyAttributes: pickKeyAttributes(parsed.keyAttributes),
        rememberedAt:
          typeof parsed.rememberedAt === "number" ? parsed.rememberedAt : 0,
      };
      // Never overwrite a per-token record that already exists: another tab
      // may have migrated first, or the user may have deliberately dropped
      // this token and a later tab must not resurrect it from the stale
      // legacy key.
      if (localStorage.getItem(rememberedKey(record.token)) === null) {
        localStorage.setItem(
          rememberedKey(record.token),
          JSON.stringify(record),
        );
      }
      localStorage.removeItem(LEGACY_REMEMBERED_KEY);
    }
  } catch {
    // Malformed or storage refused: leave it; a later sign-in re-creates the
    // record properly.
  }
}

migrateLegacyRememberedDevice();
// The snapshot above was read BEFORE the migration, when a legacy record was
// invisible (it lives under "ente:device", not "ente:device:<token>"). Without
// this re-read the first load after an upgrade re-keys storage and still shows
// the sign-in form — the one load the migration exists for.
rememberedSnapshot = storedRememberedDevice();

/** The record for exactly this token, if any (per-token lookups). */
export function rememberedDeviceFor(token: string): RememberedDevice | null {
  return (
    storedRememberedDevices().find((record) => record.token === token) ?? null
  );
}

/** True when a record exists for a token other than the one given. */
/**
 * Remembered records for tokens other than `token`, newest first.
 *
 * These accumulate without any failure: signing in with Remember, closing the
 * tab without signing out, and signing in with Remember again leaves the older
 * record on disk holding a live museum token that no screen showed. The
 * settings section surfaces them so they can be forgotten.
 */
export function otherRememberedDevices(token: string): RememberedDevice[] {
  return storedRememberedDevices().filter((record) => record.token !== token);
}

function emitRememberedChange(): void {
  rememberedSnapshot = storedRememberedDevice();
  for (const listener of [...rememberedListeners]) listener();
}

// Another tab forgetting the device must not leave this one offering an
// unlock for a record that no longer exists. Only the remembered record is
// shared; a live session is per-tab and is deliberately untouched.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    // Match the prefix WITHOUT its trailing colon: the legacy key
    // "ente:device" does not start with "ente:device:", so a migrating tab's
    // removal of it would otherwise leave other tabs showing a record that no
    // longer exists. The listener re-reads everything, so a wider match only
    // costs one redundant read.
    if (event.key?.startsWith(REMEMBERED_KEY_STEM) || event.key === null) {
      emitRememberedChange();
    }
  });
}

export function subscribeRememberedDevice(listener: Listener): () => void {
  rememberedListeners.add(listener);
  return () => {
    rememberedListeners.delete(listener);
  };
}

export function rememberedDeviceSnapshot(): RememberedDevice | null {
  return rememberedSnapshot;
}

/**
 * The record as it is on disk right now, not the cached snapshot. A commit
 * that has been awaiting Argon2id must not trust the cache: another tab's
 * Forget reaches it only when the `storage` event is delivered, which can be
 * after the KDF finishes. Reading storage is synchronous and cheap here.
 */
export function readRememberedDeviceFromStorage(): RememberedDevice | null {
  return storedRememberedDevice();
}

/**
 * Remember this device: persist the token and keyAttributes so a later tab
 * needs only the password. The record is built field by field — `masterKeyB64`
 * is deliberately not part of `RememberedDevice`, so it cannot be swept into
 * storage by a future field added to `AccountSession`.
 */
export function rememberDevice(session: AccountSession): void {
  const record: RememberedDevice = {
    email: session.email,
    userId: session.userId,
    token: session.token,
    keyAttributes: pickKeyAttributes(session.keyAttributes),
    rememberedAt: Date.now(),
  };
  try {
    localStorage.setItem(rememberedKey(session.token), JSON.stringify(record));
  } catch {
    // No durable store (private mode, quota): the sign-in still works in
    // this tab; it just will not survive closing it.
  }
  emitRememberedChange();
}

/**
 * Drop ONE token's remembered record. Other tokens' records are untouched —
 * a tab forgetting its own sign-in must never delete another tab's.
 */
export function forgetDevice(token: string): void {
  try {
    localStorage.removeItem(rememberedKey(token));
  } catch {
    // Nothing persisted anyway.
  }
  emitRememberedChange();
}

// --- Pending revocation (phase 2c review round 2) --------------------------
//
// "Forget this device" on a locked device deletes the record, so the token is
// about to exist only in the museum session it opened. If the revocation call
// then fails (offline, museum down, tab closed mid-flight), the token stays
// valid and the browser no longer holds it to retry — the UI must say so
// rather than claim the token is gone. Parked in sessionStorage: it is a
// credential, it dies with the tab like the session it belonged to, and the
// clearable remembered record is already gone by the time it is written.

/**
 * Best-effort server-side revocation for Sign out: museum's `/users/logout`
 * terminates exactly the session whose token is presented (ente-src
 * `UserController.Logout` → `TerminateSession(userID, token)`). Never throws:
 * a local sign-out has to complete offline, and a token museum already
 * rejects is already revoked. Returns whether the server confirmed.
 */
export async function revokeAccountToken(
  client: { accountLogout(museumToken: string): Promise<void> },
  token: string,
): Promise<boolean> {
  try {
    await client.accountLogout(token);
    // A confirmation ends this token's pending state wherever the park came
    // from: two actions can park the same token (a double-clicked Sign out, a
    // Forget racing a Sign out), and the one that succeeds must clear what the
    // other wrote, or the warning row offers a retry for a token that is
    // already dead. Central here so every success path shares the rule.
    clearPendingRevocation(token);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unlock a remembered device with the account password. Local only: derives
 * the KEK on the worker with the stored Argon2id parameters, unwraps the
 * master key, and returns the session for `saveAccountSession`.
 */
export async function unlockRememberedDevice(
  device: RememberedDevice,
  password: string,
): Promise<AccountSession> {
  const kek = await deriveKekInWorker(
    password,
    device.keyAttributes.kekSalt,
    device.keyAttributes.opsLimit,
    device.keyAttributes.memLimit,
  );
  let masterKey: Uint8Array;
  try {
    masterKey = await unwrapMasterKey(device.keyAttributes, kek);
  } catch {
    // A secretbox authentication failure means this password did not
    // reproduce the KEK, or the stored ciphertext is damaged; the two are
    // indistinguishable here, so the message names both. Recovery is a
    // retry or "Forget this device" — this path does not drop the record.
    throw new WrongPasswordError();
  } finally {
    kek.fill(0);
  }
  return {
    email: device.email,
    userId: device.userId,
    token: device.token,
    masterKeyB64: bytesToBase64(masterKey),
    keyAttributes: device.keyAttributes,
  };
}

/** Test-only: re-read both stores, as a fresh page load would. */
export function resetAccountStoresForTests(): void {
  snapshot = storedAccount();
  memoryOnlySession = null;
  rememberedSnapshot = storedRememberedDevice();
  memoryOnlyParked.clear();
  pendingRevocationUnreadable = false;
  pendingSnapshotCache = null;
}

// --- Owned collections (the picker's album list) ---------------------------

/** One owned album, decrypted in this tab. `key` never leaves the tab. */
export interface AccountAlbum {
  id: string;
  name: string;
  /** Museum updation time (epoch µs); newest-first is the display order. */
  updationTime: number;
  /** Non-enumerable secret (defineSecret) — like the picker's asset keys. */
  key: Uint8Array;
}

/** Ente's ItemVisibility.hidden wire value (ente-media/file-metadata). */
const ENTES_VISIBILITY_HIDDEN = 2;
/** CollectionSubType.defaultHidden wire value (ente-media/collection). */
const ENTES_SUBTYPE_DEFAULT_HIDDEN = 1;

type VisibilityState = "hidden" | "visible" | "unknown";

/**
 * Read a collection's visibility from its magic metadata. The wire shape
 * is encrypted ({version, count, data, header} with data/header base64
 * secretbox under the collection key), so this runs after the key unwrap.
 * Owner rows carry visibility in magicMetadata, rows owned by someone else
 * in sharedMagicMetadata — Ente's own isHiddenCollection branch. A
 * plaintext-object data (older fixtures) is read directly. Anything
 * unreadable is "unknown" so the caller can fall back to the legacy name
 * check instead of guessing.
 */
function collectionVisibilityState(
  sodium: Awaited<ReturnType<typeof loadSodium>>,
  raw: Record<string, unknown>,
  collectionKey: Uint8Array,
  userId: number,
): VisibilityState {
  const ownerId = (raw.owner as { id?: unknown } | undefined)?.id;
  const metadata =
    ownerId !== undefined && String(ownerId) !== String(userId)
      ? raw.sharedMagicMetadata
      : raw.magicMetadata;
  if (!metadata || typeof metadata !== "object") return "unknown";
  const record = metadata as { data?: unknown; header?: unknown };
  let data: unknown = record.data;
  if (typeof data === "string") {
    if (typeof record.header !== "string") return "unknown";
    try {
      const plaintext = sodium.crypto_secretbox_open_easy(
        base64ToBytes(data),
        base64ToBytes(record.header),
        collectionKey,
      );
      data = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
    } catch {
      return "unknown";
    }
  }
  if (!data || typeof data !== "object") return "unknown";
  const { visibility, subType } = data as {
    visibility?: unknown;
    subType?: unknown;
  };
  if (
    visibility === ENTES_VISIBILITY_HIDDEN ||
    subType === ENTES_SUBTYPE_DEFAULT_HIDDEN
  ) {
    return "hidden";
  }
  return "visible";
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
      // Hidden collections (visibility 2, incl. the default ".hidden"
      // album) must never surface in journiv — not the picker, not the
      // gallery index. The metadata is opened with the collection key
      // solely to read visibility; a hidden album is then discarded
      // without fetching a single file from it.
      const visibility = collectionVisibilityState(
        sodium,
        raw,
        key,
        session.userId,
      );
      if (visibility === "hidden") continue;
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
      // Belt and braces for legacy rows whose visibility metadata cannot
      // be read: the default hidden album is identified by its well-known
      // name. Only when visibility is unknown — a readable visible
      // metadata wins over the name, so a visible album that happens to
      // be called ".hidden" is not dropped.
      if (visibility === "unknown" && name.toLowerCase() === ".hidden") {
        continue;
      }
      albums.push(
        // Non-enumerable key: never serialized, never logged, never sent.
        defineSecret(
          {
            id,
            name: name || `Album ${id}`,
            updationTime:
              typeof raw.updationTime === "number" ? raw.updationTime : 0,
          },
          "key",
          key,
        ),
      );
    } catch {
      // One unreadable collection must not hide the others.
    }
  }
  // Newest activity first: the picker's default album is albums[0], and
  // museum's listing order is creation order — the camera album, not the
  // oldest collection ever made, is the sane default.
  albums.sort((a, b) => b.updationTime - a.updationTime);
  return albums;
}
