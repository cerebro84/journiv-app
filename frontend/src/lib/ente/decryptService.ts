import type { EnteProxyClient } from "./api";
import type { EnteAlbumAsset } from "./album";
import { bytesToBase64 } from "./encoding";

/**
 * One shared decryption worker for the whole tab.
 *
 * Every Ente tile/picker thumbnail used to spawn its own Worker (each pulling
 * in the libsodium module); a moment with dozens of photos started dozens of
 * workers. Here a single Worker serves a bounded FIFO queue, and results are
 * cached per file id so a tile re-rendering (or the same asset in the picker
 * and the gallery) decrypts once.
 *
 * Plaintext bytes are held only in memory and only for the cache's lifetime;
 * the worker transfers (not copies) them out. Callers turn them into blob
 * URLs and revoke those themselves.
 */

const MAX_CONCURRENT = 4;

type QueueEntry = {
  run: () => Promise<void>;
  /** Rejects the caller's outer promise; used when a reset drops the entry. */
  reject: (error: unknown) => void;
};

let worker: Worker | null = null;
// Bumped by resetDecryptServiceForTests, so a stale task (its body or its
// finalizer) can never mutate the fresh service's state.
let epoch = 0;
const queue: QueueEntry[] = [];
let active = 0;
const resultCache = new Map<number, Promise<Uint8Array>>();
// Full-file results, keyed separately so a thumbnail and its original can
// coexist (the original arrives only when the user asks for it, and the
// bytes stay resident until the tab closes — same policy as thumbnails).
const fileResultCache = new Map<number, Promise<Uint8Array>>();
// One blob URL per decrypted original, for the tab's lifetime. The
// plaintext bytes sit in fileResultCache; the blob URL is the browser-side
// handle the <img> needs. Revoking on overlay close would force a
// re-decrypt of multi-megabyte files on every open.
const fullBlobUrls = new Map<number, string>();
// Unique ids for worker messages: a thumbnail and a full file for the same
// asset can be in flight at once.
let requestCounter = 0;
// Bumped by resetDecryptCachesForSessionChange: an in-flight file decrypt
// that started under the previous session must not publish its blob URL
// into the fresh session's cache.
let sessionGeneration = 0;
// In-flight worker requests, so a fatal worker error can reject them all.
const pending = new Map<
  number,
  {
    worker: Worker;
    listener: (event: MessageEvent) => void;
    reject: (error: unknown) => void;
  }
>();

/**
 * A worker that failed to load, crashed, or went silent must not wedge the
 * queue: reject every in-flight request (their catch deletes the cache entry
 * and their finally releases the slot), drop the dead worker so the next
 * getWorker() builds a replacement, and let the normal finally path pump the
 * queued work onto it.
 */
function fatalWorkerError(error: unknown): void {
  const w = worker;
  worker = null;
  if (w) w.terminate();
  const entries = [...pending.entries()];
  pending.clear();
  for (const [, p] of entries) {
    p.worker.removeEventListener("message", p.listener);
    p.reject(error);
  }
}

function getWorker(): Worker {
  if (!worker) {
    const w = new Worker(new URL("./enteWorker.ts", import.meta.url), {
      type: "module",
    });
    w.addEventListener("error", (event) => {
      // A late event from an already-replaced worker must not kill the
      // healthy replacement.
      if (worker !== w) return;
      event.preventDefault();
      fatalWorkerError(new Error("Ente decrypt worker crashed"));
    });
    w.addEventListener("messageerror", (event) => {
      if (worker !== w) return;
      event.preventDefault();
      fatalWorkerError(
        new Error("Ente decrypt worker sent an unreadable reply"),
      );
    });
    worker = w;
  }
  return worker;
}

function pump(): void {
  while (active < MAX_CONCURRENT && queue.length > 0) {
    const entry = queue.shift();
    if (!entry) return;
    active++;
    const taskEpoch = epoch;
    void entry.run().finally(() => {
      if (taskEpoch !== epoch) return; // a reset happened; fresh state owns the counters
      active--;
      pump();
    });
  }
}

function enqueue(entry: QueueEntry): void {
  queue.push(entry);
  pump();
}

export interface DecryptMode {
  /**
   * Account mode: the browser's museum token routes the byte fetches through
   * the account proxy (`/account/preview|download/{id}`) instead of the
   * share-link endpoints (which need the stored album token).
   */
  accountToken?: string;
}

/**
 * The blob URL for a decrypted original, if it has been decrypted this tab.
 */
export function getFullBlobUrl(assetId: number): string | null {
  return fullBlobUrls.get(assetId) ?? null;
}

/**
 * Clear every cache that holds decrypted material or its blob handles.
 * Called when the account session changes (sign-out): a new account (or a
 * signed-out tab) must not be served plaintext fetched under the previous
 * session's keys. Asset ids are museum-assigned and can be reused across
 * museum contexts, so the numeric key alone is not a scope.
 */
export function resetDecryptCachesForSessionChange(): void {
  sessionGeneration++;
  resultCache.clear();
  fileResultCache.clear();
  for (const url of fullBlobUrls.values()) URL.revokeObjectURL(url);
  fullBlobUrls.clear();
}

/**
 * Fetch and decrypt one asset's thumbnail through the shared worker.
 * Concurrent calls for the same asset id share one result.
 */
export function decryptThumbnailShared(
  client: EnteProxyClient,
  asset: EnteAlbumAsset,
  mode?: DecryptMode,
): Promise<Uint8Array> {
  return decryptShared(client, asset, "thumbnail", mode);
}

/**
 * Fetch and decrypt one asset's FULL FILE (the original) through the shared
 * worker — phase 2b's viewer input. Same per-file key, but the secretstream
 * header comes from `asset.contentHeader` and the ciphertext from
 * `download/{id}`; results are cached in their own map.
 */
export function decryptFileShared(
  client: EnteProxyClient,
  asset: EnteAlbumAsset,
  mode?: DecryptMode,
): Promise<Uint8Array> {
  return decryptShared(client, asset, "file", mode);
}

function decryptShared(
  client: EnteProxyClient,
  asset: EnteAlbumAsset,
  kind: "thumbnail" | "file",
  mode?: DecryptMode,
): Promise<Uint8Array> {
  const cache = kind === "file" ? fileResultCache : resultCache;
  const cached = cache.get(asset.id);
  if (cached) return cached;
  const promise = new Promise<Uint8Array>((resolve, reject) => {
    const taskEpoch = epoch;
    enqueue({
      reject,
      run: async () => {
        // Worker messages are matched by REQUEST id, not asset id: a
        // thumbnail and a full file for the same asset can be in flight at
        // once and must not collide.
        const requestId = ++requestCounter;
        const taskSessionGen = sessionGeneration;
        try {
          const token = mode?.accountToken;
          const ciphertext =
            kind === "file"
              ? token
                ? await client.accountDownloadBytes(token, asset.id)
                : await client.downloadBytes(asset.id)
              : token
                ? await client.accountPreviewBytes(token, asset.id)
                : await client.previewBytes(asset.id);
          // A reset while we were fetching must not resurrect a dead worker
          // or post stale work onto the fresh service.
          if (taskEpoch !== epoch) throw new Error("decrypt service reset");
          const w = getWorker();
          const plaintext = await new Promise<Uint8Array>((res, rej) => {
            const onMessage = (event: MessageEvent) => {
              if (event.data?.id !== requestId) return;
              pending.delete(requestId);
              w.removeEventListener("message", onMessage);
              if (event.data.ok) res(event.data.bytes as Uint8Array);
              else rej(new Error(event.data.message));
            };
            pending.set(requestId, {
              worker: w,
              listener: onMessage,
              reject: rej,
            });
            w.addEventListener("message", onMessage);
            w.postMessage({
              id: requestId,
              // Per-FILE key — never the collection key.
              keyB64: bytesToBase64(asset.key),
              headerB64: bytesToBase64(
                kind === "file" ? asset.contentHeader : asset.thumbnailHeader,
              ),
              ciphertextB64: bytesToBase64(ciphertext),
            });
          });
          resolve(plaintext);
          if (kind === "file") {
            // The overlay's <img> needs a browser-side handle; the bytes
            // stay in fileResultCache for the tab's lifetime, so the blob
            // URL does too (revoked on session change, not on close). An
            // in-flight decrypt that started under the PREVIOUS session
            // must not publish into the fresh session's cache.
            if (taskSessionGen === sessionGeneration) {
              const existing = fullBlobUrls.get(asset.id);
              if (!existing) {
                fullBlobUrls.set(
                  asset.id,
                  URL.createObjectURL(
                    new Blob([plaintext.buffer as ArrayBuffer]),
                  ),
                );
              }
            }
          }
        } catch (error) {
          // A stale task must not delete the FRESH service's cache entry for
          // the same id (a new call may have enqueued one after the reset).
          if (taskEpoch === epoch) {
            pending.delete(requestId);
            cache.delete(asset.id);
          }
          reject(error);
        }
      },
    });
  });
  cache.set(asset.id, promise);
  return promise;
}

/**
 * Test hook: drop cached results and settle/reject ALL outstanding work
 * between tests — in-flight requests, tasks awaiting their fetch, and
 * queued-but-not-started entries. The epoch bump makes stale bodies and
 * finalizers no-ops, so a reset mid-flight cannot starve later tests of
 * queue capacity or resurrect a dead worker.
 */
export function resetDecryptServiceForTests(): void {
  epoch++;
  resultCache.clear();
  fileResultCache.clear();
  for (const url of fullBlobUrls.values()) URL.revokeObjectURL(url);
  fullBlobUrls.clear();
  const entries = [...pending.entries()];
  pending.clear();
  for (const [, p] of entries) {
    p.worker.removeEventListener("message", p.listener);
    p.reject(new Error("decrypt service reset"));
  }
  const queued = queue.splice(0, queue.length);
  for (const entry of queued) {
    entry.reject(new Error("decrypt service reset"));
  }
  // Same defensive order as fatalWorkerError: null the module reference
  // before terminating, so a synchronously dispatched event cannot re-enter
  // as "current".
  const w = worker;
  worker = null;
  if (w) w.terminate();
  active = 0;
}
