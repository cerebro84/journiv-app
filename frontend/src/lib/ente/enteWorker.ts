/**
 * Web Worker entry: decrypts Ente thumbnail ciphertext off the main thread.
 *
 * The design (docs/ente-integration.md) requires decryption in a worker, never
 * on the main thread. Inputs and outputs cross the boundary as base64 strings;
 * the plaintext bytes are transferred (not copied).
 */
import { base64ToBytes } from "./encoding";
import { openEncryptedStream } from "./crypto";
import { loadSodium } from "./sodium";

/**
 * One worker, two jobs: thumbnail decryption (the shared queue's op) and the
 * account--login Argon2id (1 GiB memory cannot run on the main thread).
 * The legacy decrypt shape has no `kind` — treated as "decrypt" for
 * compatibility with the existing queue.
 */
export type EnteWorkerRequest =
  | {
      id: number;
      kind?: "decrypt";
      keyB64: string;
      headerB64: string;
      ciphertextB64: string;
    }
  | {
      id: number;
      kind: "pwhash";
      password: string;
      saltB64: string;
      opsLimit: number;
      memLimit: number;
    };

const ctx = self as unknown as Worker;

ctx.onmessage = async (
  event: MessageEvent<EnteWorkerRequest>,
): Promise<void> => {
  const { id } = event.data;
  try {
    if (event.data.kind === "pwhash") {
      const { password, saltB64, opsLimit, memLimit } = event.data;
      const sodium = await loadSodium();
      // ALG_ARGON2ID13, p=1, 32-byte output — byte-identical to museum's
      // Rust key derivation (rust/crates/core/src/crypto/argon.rs).
      const kek = sodium.crypto_pwhash(
        32,
        password,
        base64ToBytes(saltB64),
        opsLimit,
        memLimit,
        sodium.crypto_pwhash_ALG_ARGON2ID13,
      );
      ctx.postMessage({ id, ok: true, bytes: kek }, [kek.buffer]);
      return;
    }
    const { keyB64, headerB64, ciphertextB64 } = event.data;
    const plaintext = await openEncryptedStream(
      base64ToBytes(headerB64),
      base64ToBytes(ciphertextB64),
      base64ToBytes(keyB64),
    );
    ctx.postMessage({ id, ok: true, bytes: plaintext }, [plaintext.buffer]);
  } catch (error) {
    ctx.postMessage({ id, ok: false, message: String(error) });
  }
};
