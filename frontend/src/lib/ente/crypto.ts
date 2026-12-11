import { base64ToBytes } from "./encoding";
import { loadSodium, sodiumBytes } from "./sodium";

/**
 * Client-side decryption for Ente's end-to-end encrypted payloads.
 *
 * Everything here runs in the browser against libsodium. No key produced or
 * consumed by this module may be sent to a server: the journiv backend stores
 * references only, and that is the whole point of the integration — see
 * docs/ente-integration.md.
 *
 * The two wire shapes, both base64-encoded JSON fields:
 *
 * - `EncryptedBox`  — `crypto_secretbox` (XSalsa20-Poly1305): key wrapping,
 *   collection/file names.
 * - `EncryptedBlob` — `crypto_secretstream_xchacha20poly1305`: metadata JSON,
 *   thumbnails, file content.
 */

/** A `crypto_secretbox` ciphertext plus its nonce. */
export interface EncryptedBox {
  encryptedData: string;
  nonce: string;
}

/** A `crypto_secretstream` ciphertext plus its header. */
export interface EncryptedBlob {
  encryptedData: string;
  decryptionHeader: string;
}

/** Open a `crypto_secretbox` ciphertext. Throws on a wrong key or tampering. */
export async function openSecretBox(
  box: EncryptedBox,
  key: Uint8Array,
): Promise<Uint8Array> {
  const sodium = await loadSodium();
  return sodium.crypto_secretbox_open_easy(
    await sodiumBytes(base64ToBytes(box.encryptedData)),
    await sodiumBytes(base64ToBytes(box.nonce)),
    await sodiumBytes(key),
  );
}

/** Decrypt a secretstream blob whose ciphertext is base64 (metadata). */
export async function openSecretStream(
  blob: EncryptedBlob,
  key: Uint8Array,
): Promise<Uint8Array> {
  return openEncryptedStream(
    base64ToBytes(blob.decryptionHeader),
    base64ToBytes(blob.encryptedData),
    key,
  );
}

/**
 * File content is encrypted in 4 MiB plaintext chunks, so each ciphertext
 * chunk is `4 MiB + ABYTES`. `header` and `ciphertext` are raw bytes here
 * because the download endpoints return the ciphertext directly, not base64.
 */
const PLAINTEXT_CHUNK = 4 * 1024 * 1024;

export async function openEncryptedStream(
  header: Uint8Array,
  ciphertext: Uint8Array,
  key: Uint8Array,
): Promise<Uint8Array> {
  const sodium = await loadSodium();
  const state = sodium.crypto_secretstream_xchacha20poly1305_init_pull(
    await sodiumBytes(header),
    await sodiumBytes(key),
  );
  const abyte = sodium.crypto_secretstream_xchacha20poly1305_ABYTES;
  const final = sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL;
  const chunks: Uint8Array[] = [];
  let read = 0;
  let sawFinal = false;
  while (read < ciphertext.length) {
    const end = Math.min(read + PLAINTEXT_CHUNK + abyte, ciphertext.length);
    const pulled = sodium.crypto_secretstream_xchacha20poly1305_pull(
      state,
      await sodiumBytes(ciphertext.subarray(read, end)),
    );
    chunks.push(pulled.message);
    read = end;
    if (pulled.tag === final) {
      sawFinal = true;
      break;
    }
  }
  // A stream that ends without TAG_FINAL, or with bytes left after it, is
  // truncated or tampered: returning the plaintext prefix would look like
  // success. Require both.
  if (!sawFinal || read !== ciphertext.length) {
    throw new Error("encrypted stream is truncated or has trailing bytes");
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Unwrap a file's key: the diff carries it wrapped with the collection key in
 * a secretbox (`encryptedKey` + `keyDecryptionNonce`).
 */
export async function unwrapFileKey(
  file: { encryptedKey: string; keyDecryptionNonce: string },
  collectionKey: Uint8Array,
): Promise<Uint8Array> {
  return openSecretBox(
    { encryptedData: file.encryptedKey, nonce: file.keyDecryptionNonce },
    collectionKey,
  );
}
