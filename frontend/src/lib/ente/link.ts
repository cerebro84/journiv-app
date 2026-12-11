import { base58ToBytes, hexToBytes } from "./encoding";

/**
 * Parsing an Ente public-album share link.
 *
 * A share link is `https://<museum>/?t=<accessToken>#<base58 collection key>`.
 * The fragment is appended client-side and never reaches the server — that is
 * what keeps key custody in the browser. `toServerSideLink` returns the only
 * form of the link that may be stored by the journiv backend.
 */

export interface ParsedAlbumLink {
  /** Museum origin, e.g. `https://ente.example.com` — the only host we call. */
  baseUrl: string;
  /** Public-album access token (`?t=`). A bearer token for ciphertext only. */
  accessToken: string;
  /** Collection key decoded from the fragment. Browser-only: never send it. */
  collectionKey: Uint8Array;
}

const KEY_BYTES = 32;

export function parseAlbumLink(input: string): ParsedAlbumLink {
  const url = new URL(input.trim());
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`unsupported scheme "${url.protocol}"`);
  }
  // `?t=` is the current form; some links put the token in the path instead.
  const accessToken =
    url.searchParams.get("t") ??
    url.pathname.split("/").find((segment) => segment.length > 0) ??
    "";
  if (!accessToken) {
    throw new Error("the link has no album token (?t=…)");
  }
  const fragment = url.hash.replace(/^#/, "");
  if (!fragment) {
    throw new Error("the link has no key fragment (#…); the key is required");
  }
  // Current links base58-encode the 32-byte key (at most 44 chars); legacy
  // links used hex (64 chars).
  const collectionKey =
    fragment.length < 50 ? base58ToBytes(fragment) : hexToBytes(fragment);
  if (collectionKey.length !== KEY_BYTES) {
    throw new Error(
      `the key fragment decodes to ${collectionKey.length} bytes, expected ${KEY_BYTES}`,
    );
  }
  return { baseUrl: url.origin, accessToken, collectionKey };
}

/**
 * The link with the fragment stripped — the only form that may be persisted
 * server-side or logged. Must never contain the fragment.
 */
export function toServerSideLink(link: ParsedAlbumLink): string {
  return `${link.baseUrl}/?t=${encodeURIComponent(link.accessToken)}`;
}
