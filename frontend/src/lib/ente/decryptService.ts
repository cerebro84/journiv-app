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

/**
 * Fetch and decrypt one asset's thumbnail through the shared worker.
 * Concurrent calls for the same asset id share one result.
 */
export function decryptThumbnailShared(
  client: EnteProxyClient,
  asset: EnteAlbumAsset,
): Promise<Uint8Array> {
  const cached = resultCache.get(asset.id);
  if (cached) return cached;
  const promise = new Promise<Uint8Array>((resolve, reject) => {
    const taskEpoch = epoch;
    enqueue({
      reject,
      run: async () => {
        try {
          const ciphertext = await client.previewBytes(asset.id);
          // A reset while we were fetching must not resurrect a dead worker
          // or post stale work onto the fresh service.
          if (taskEpoch !== epoch) throw new Error("decrypt service reset");
          const w = getWorker();
          const plaintext = await new Promise<Uint8Array>((res, rej) => {
            const onMessage = (event: MessageEvent) => {
              if (event.data?.id !== asset.id) return;
              pending.delete(asset.id);
              w.removeEventListener("message", onMessage);
              if (event.data.ok) res(event.data.bytes as Uint8Array);
              else rej(new Error(event.data.message));
            };
            pending.set(asset.id, {
              worker: w,
              listener: onMessage,
              reject: rej,
            });
            w.addEventListener("message", onMessage);
            w.postMessage({
              id: asset.id,
              // Per-FILE key — never the collection key.
              keyB64: bytesToBase64(asset.key),
              headerB64: bytesToBase64(asset.thumbnailHeader),
              ciphertextB64: bytesToBase64(ciphertext),
            });
          });
          resolve(plaintext);
        } catch (error) {
          // A stale task must not delete the FRESH service's cache entry for
          // the same id (a new call may have enqueued one after the reset).
          if (taskEpoch === epoch) {
            pending.delete(asset.id);
            resultCache.delete(asset.id);
          }
          reject(error);
        }
      },
    });
  });
  resultCache.set(asset.id, promise);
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
