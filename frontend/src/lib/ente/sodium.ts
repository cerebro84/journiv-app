import type _sodium from "libsodium-wrappers-sumo";

export type Sodium = typeof _sodium;

let sodiumPromise: Promise<Sodium> | undefined;

/**
 * libsodium is imported lazily: the bundle is several MB (wasm embedded) and
 * must only be fetched by the browser when an Ente album is actually opened.
 */
export function loadSodium(): Promise<Sodium> {
  sodiumPromise ??= import("libsodium-wrappers-sumo").then(async (mod) => {
    await mod.default.ready;
    return mod.default;
  });
  return sodiumPromise;
}

let sodiumArray: (new (length?: number) => Uint8Array) | undefined;

/**
 * libsodium.js validates its inputs with `input instanceof Uint8Array` against
 * the realm it was loaded in. That is the only realm in a browser, but under
 * the jsdom test environment the test realm's Uint8Array is a different
 * constructor and every input would be rejected. Re-creating the array through
 * the constructor libsodium itself produced a value with makes the check pass
 * in both worlds and is a no-op copy in the browser.
 */
export async function sodiumBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const sodium = await loadSodium();
  sodiumArray ??= (sodium.crypto_secretbox_keygen() as Uint8Array)
    .constructor as new (
    length?: number,
  ) => Uint8Array;
  if (bytes.constructor === sodiumArray) {
    return bytes;
  }
  const out = new sodiumArray(bytes.length);
  out.set(bytes);
  return out;
}
