import bs58 from "bs58";

/**
 * Encoding helpers for Ente's wire format.
 *
 * Two alphabets appear in an album share link: the fragment carries the
 * collection key base58-encoded (legacy links used hex), while every field in
 * the API responses is standard base64. Both are decoded here so callers never
 * handle alphabets themselves.
 */

/** Decode a base58 (Bitcoin alphabet) string, as used in share-link fragments. */
export function base58ToBytes(value: string): Uint8Array {
  return bs58.decode(value);
}

export function bytesToBase58(bytes: Uint8Array): string {
  return bs58.encode(bytes);
}

export function hexToBytes(value: string): Uint8Array {
  // parseInt("0z", 16) silently yields 0, so validate the whole string first;
  // the error must not echo the input, which may be key material.
  if (
    value.length === 0 ||
    value.length % 2 !== 0 ||
    !/^[0-9a-fA-F]+$/.test(value)
  ) {
    throw new Error("not a hex string");
  }
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * URL-safe base64, KEEPING the `=` padding — exactly Ente's own
 * `toB64URLSafe` (ente-src web/packages/accounts/services/crypto/index.ts),
 * which museum's sealed-token path expects.
 */
export function bytesToBase64UrlSafe(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_");
}

export function bytesToBase64(bytes: Uint8Array): string {
  // String.fromCharCode(...bytes) overflows the argument limit on large
  // arrays, and thumbnails routinely exceed it.
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
