import { bytesToBase64, base64ToBytes } from "./encoding";

/**
 * Where the album's collection key lives between page loads.
 *
 * Policy (docs/ente-integration.md): the key is browser-only, and any
 * persistence is opt-in and browser-side. Phase 1 stores it in
 * `sessionStorage` — it survives a reload of the same tab (the picker keeps
 * working) and dies with the tab. It is never written to localStorage,
 * IndexedDB, a cookie, or sent to any server.
 */

const PREFIX = "ente:albumKey:";

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function saveAlbumKey(accessToken: string, key: Uint8Array): void {
  storage()?.setItem(PREFIX + accessToken, bytesToBase64(key));
}

export function loadAlbumKey(accessToken: string): Uint8Array | null {
  const raw = storage()?.getItem(PREFIX + accessToken);
  if (!raw) {
    return null;
  }
  try {
    return base64ToBytes(raw);
  } catch {
    return null;
  }
}

export function clearAlbumKey(accessToken: string): void {
  storage()?.removeItem(PREFIX + accessToken);
}

/** Drop every stored album key (used on disconnect). */
export function clearAllAlbumKeys(): void {
  const store = storage();
  if (!store) {
    return;
  }
  const doomed: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(PREFIX)) {
      doomed.push(key);
    }
  }
  for (const key of doomed) {
    store.removeItem(key);
  }
}
