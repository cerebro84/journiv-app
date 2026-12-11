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

// --- Change notification -------------------------------------------------
// Hooks that show Ente content (picker, gallery) subscribe so a re-link done
// in the Settings modal is observed without a remount/reload.
type Listener = () => void;
const listeners = new Set<Listener>();
// Initialized once at module load; replaced (new array identity) only on
// emitChange, so useSyncExternalStore's getSnapshot stays referentially
// stable between changes.
let snapshot: Array<{ token: string; key: Uint8Array }> = storedAlbumKeys();
// Non-secret revision counter, bumped on every change. Query keys include it
// so a re-link that keeps the same access token but stores a corrected key
// still produces a fresh query (and refetch) — without ever putting key
// bytes into a query key.
let revision = 0;

function emitChange(): void {
  snapshot = storedAlbumKeys();
  revision++;
  for (const listener of [...listeners]) {
    listener();
  }
}

/**
 * Monotonic count of key-store changes since module load. Contains no key
 * material; pair it with albumKeysSnapshot when building query keys.
 */
export function albumKeysRevision(): number {
  return revision;
}

/** Subscribe to album-key changes in this tab. Returns the unsubscribe fn. */
export function subscribeAlbumKeys(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Stable snapshot for useSyncExternalStore: replaced only on change. */
export function albumKeysSnapshot(): Array<{ token: string; key: Uint8Array }> {
  return snapshot;
}

export function saveAlbumKey(accessToken: string, key: Uint8Array): void {
  // In a storage-restricted browser (private mode quota, disabled storage)
  // setItem can throw. The key is then simply not persisted: the connect
  // already succeeded server-side, and the picker will ask for a re-link —
  // that is the safe degradation, never a crash.
  try {
    storage()?.setItem(PREFIX + accessToken, bytesToBase64(key));
  } catch {
    // Key not persisted for this tab; the album can be re-linked.
  }
  emitChange();
}

export function loadAlbumKey(accessToken: string): Uint8Array | null {
  let raw: string | null = null;
  try {
    raw = storage()?.getItem(PREFIX + accessToken) ?? null;
  } catch {
    return null;
  }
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
  try {
    storage()?.removeItem(PREFIX + accessToken);
  } catch {
    // Storage unavailable; nothing was persisted anyway.
  }
  emitChange();
}

/** Every stored album key, oldest first. Empty when no album is linked this tab. */
export function storedAlbumKeys(): Array<{ token: string; key: Uint8Array }> {
  const store = (() => {
    try {
      return storage();
    } catch {
      return null;
    }
  })();
  if (!store) {
    return [];
  }
  const out: Array<{ token: string; key: Uint8Array }> = [];
  try {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key?.startsWith(PREFIX)) {
        continue;
      }
      const raw = store.getItem(key);
      if (!raw) {
        continue;
      }
      try {
        out.push({ token: key.slice(PREFIX.length), key: base64ToBytes(raw) });
      } catch {
        // Undecodable entry: ignore it.
      }
    }
  } catch {
    return out;
  }
  return out;
}

/** Drop every stored album key (used on disconnect). */
export function clearAllAlbumKeys(): void {
  const store = storage();
  if (!store) {
    return;
  }
  // Collect first: removing while iterating store.length/key(i) skips entries.
  const doomed: string[] = [];
  try {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith(PREFIX)) {
        doomed.push(key);
      }
    }
  } catch {
    return;
  }
  for (const key of doomed) {
    try {
      store.removeItem(key);
    } catch {
      // One stubborn entry must not block clearing the rest.
    }
  }
  emitChange();
}
