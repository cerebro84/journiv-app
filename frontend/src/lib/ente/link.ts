import { base58ToBytes, hexToBytes } from "./encoding";
import { defineSecret } from "./secrets";

/**
 * Parsing an Ente public-album share link.
 *
 * A share link is `https://<albums-app>/?t=<accessToken>#<base58 collection
 * key>`. Two things matter beyond the token:
 *
 * - The link's origin is the *public-albums web app*, not the museum API
 *   (museum serves `/public-collection/*` on a different host in the default
 *   deployment), so the origin of the pasted link must never be used as the
 *   API base URL. The museum URL is instance config (`ENTE_BASE_URL`), set
 *   once by the instance admin.
 * - The fragment is appended client-side and never reaches a server. It is
 *   stored here as a non-enumerable property, so `JSON.stringify` of the
 *   parsed link cannot leak it.
 */

export interface ParsedAlbumLink {
  /** The pasted link with the fragment stripped — safe to show, log or store. */
  shareLink: string;
  /** Public-album access token (`?t=`). A bearer token for ciphertext only. */
  accessToken: string;
  /** Collection key decoded from the fragment. Non-enumerable: never serialized. */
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
  url.hash = "";
  const shareLink = url.toString();
  return defineSecret(
    { shareLink, accessToken },
    "collectionKey",
    collectionKey,
  );
}

/**
 * The only form of the link that may leave the browser: the original URL with
 * the fragment stripped, preserving its path and query.
 */
export function toServerSideLink(link: ParsedAlbumLink): string {
  return link.shareLink;
}
