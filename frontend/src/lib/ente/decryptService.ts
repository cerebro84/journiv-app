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

type Task = () => Promise<void>;

let worker: Worker | null = null;
// Bumped by resetDecryptServiceForTests, so a finalizer of a task from before
// the reset can never decrement the fresh service's `active`.
let epoch = 0;
const queue: Task[] = [];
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
      event.preventDefault();
      fatalWorkerError(new Error("Ente decrypt worker crashed"));
    });
    w.addEventListener("messageerror", (event) => {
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
    const task = queue.shift();
    if (!task) return;
    active++;
    const taskEpoch = epoch;
    void task().finally(() => {
      if (taskEpoch !== epoch) return; // a reset happened; fresh state owns the counters
      active--;
      pump();
    });
  }
}

function enqueue(task: Task): void {
  queue.push(task);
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
    enqueue(async () => {
      try {
        const ciphertext = await client.previewBytes(asset.id);
        const w = getWorker();
        const plaintext = await new Promise<Uint8Array>((res, rej) => {
          const onMessage = (event: MessageEvent) => {
            if (event.data?.id !== asset.id) return;
            pending.delete(asset.id);
            w.removeEventListener("message", onMessage);
            if (event.data.ok) res(event.data.bytes as Uint8Array);
            else rej(new Error(event.data.message));
          };
          pending.set(asset.id, { worker: w, listener: onMessage, reject: rej });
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
        pending.delete(asset.id);
        resultCache.delete(asset.id);
        reject(error);
      }
    });
  });
  resultCache.set(asset.id, promise);
  return promise;
}

/**
 * Test hook: drop cached results and settle/reject any outstanding work
 * between tests. The epoch bump makes stale finalizers no-ops, so a reset
 * mid-flight cannot starve later tests of queue capacity.
 */
export function resetDecryptServiceForTests(): void {
  epoch++;
  resultCache.clear();
  queue.length = 0;
  const entries = [...pending.entries()];
  pending.clear();
  for (const [, p] of entries) {
    p.worker.removeEventListener("message", p.listener);
    p.reject(new Error("decrypt service reset"));
  }
  if (worker) {
    worker.terminate();
    worker = null;
  }
  active = 0;
}
