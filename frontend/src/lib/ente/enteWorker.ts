/**
 * Web Worker entry: decrypts Ente thumbnail ciphertext off the main thread.
 *
 * The design (docs/ente-integration.md) requires decryption in a worker, never
 * on the main thread. Inputs and outputs cross the boundary as base64 strings;
 * the plaintext bytes are transferred (not copied).
 */
import { base64ToBytes } from "./encoding";
import { openEncryptedStream } from "./crypto";

export type EnteWorkerRequest = {
  id: number;
  keyB64: string;
  headerB64: string;
  ciphertextB64: string;
};

const ctx = self as unknown as Worker;

ctx.onmessage = async (event: MessageEvent<EnteWorkerRequest>) => {
  const { id, keyB64, headerB64, ciphertextB64 } = event.data;
  try {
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
