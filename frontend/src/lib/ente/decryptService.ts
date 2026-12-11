import { EnteProxyClient } from "./api";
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
const queue: Task[] = [];
let active = 0;
const resultCache = new Map<number, Promise<Uint8Array>>();

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("./enteWorker.ts", import.meta.url), {
      type: "module",
    });
  }
  return worker;
}

function pump(): void {
  while (active < MAX_CONCURRENT && queue.length > 0) {
    const task = queue.shift();
    if (!task) return;
    active++;
    void task().finally(() => {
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
            if (event.data.id !== asset.id) return;
            w.removeEventListener("message", onMessage);
            if (event.data.ok) res(event.data.bytes as Uint8Array);
            else rej(new Error(event.data.message));
          };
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
        resultCache.delete(asset.id);
        reject(error);
      }
    });
  });
  resultCache.set(asset.id, promise);
  return promise;
}

/** Test hook: drop cached results between tests. */
export function resetDecryptServiceForTests(): void {
  resultCache.clear();
  queue.length = 0;
  if (worker) {
    worker.terminate();
    worker = null;
  }
}
