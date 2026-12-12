import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnteAlbumAsset } from "./album";
import type { EnteProxyClient } from "./api";
import {
  decryptFileShared,
  decryptThumbnailShared,
  resetDecryptServiceForTests,
} from "./decryptService";

const asset = (id: number): EnteAlbumAsset => ({
  id,
  title: `a${id}.jpg`,
  fileType: 0,
  createdAtMs: undefined,
  size: 4096,
  updationTime: id,
  thumbnailHeader: new Uint8Array(24),
  contentHeader: new Uint8Array(24).fill(1),
  key: new Uint8Array(32).fill(7),
  encryptedMetadata: { encryptedData: "", decryptionHeader: "" },
});

const client = {
  previewBytes: vi.fn(async (_id: number) => new Uint8Array([9, 9, 9])),
  downloadBytes: vi.fn(async (_id: number) => new Uint8Array([9, 9, 9])),
} as unknown as EnteProxyClient;

let workerCount = 0;
let postCount = 0;
let failNextPost = false;
let silent = false;

class FakeWorker {
  private listeners = new Map<string, Set<(e: unknown) => void>>();
  terminated = false;
  constructor() {
    workerCount++;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type: string, event: unknown) {
    for (const l of [...(this.listeners.get(type) ?? [])]) l(event);
  }
  postMessage(data: { id: number }) {
    postCount++;
    if (failNextPost) {
      failNextPost = false;
      // A load failure / crash: the worker never answers this request.
      this.emit("error", new Event("error"));
      return;
    }
    if (silent) return;
    this.emit("message", {
      data: { id: data.id, ok: true, bytes: new Uint8Array([1, 2, 3]) },
    });
  }
  terminate() {
    this.terminated = true;
  }
}

beforeEach(() => {
  workerCount = 0;
  postCount = 0;
  failNextPost = false;
  silent = false;
  resetDecryptServiceForTests();
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetDecryptServiceForTests();
});

describe("decryptService", () => {
  it("shares one worker request between concurrent callers for the same asset", async () => {
    const [a, b] = await Promise.all([
      decryptThumbnailShared(client, asset(1)),
      decryptThumbnailShared(client, asset(1)),
    ]);
    expect([...a]).toEqual([1, 2, 3]);
    expect([...b]).toEqual([1, 2, 3]);
    expect(postCount).toBe(1);
    expect(workerCount).toBe(1);

    // A later call hits the result cache: no new fetch, no new worker post.
    const c = await decryptThumbnailShared(client, asset(1));
    expect([...c]).toEqual([1, 2, 3]);
    expect(postCount).toBe(1);
    expect(vi.mocked(client.previewBytes).mock.calls.length).toBe(1);
  });

  it("rejects in-flight work on a worker crash and recovers the queue on a replacement", async () => {
    failNextPost = true;
    const results = await Promise.allSettled([
      decryptThumbnailShared(client, asset(1)),
      decryptThumbnailShared(client, asset(2)),
      decryptThumbnailShared(client, asset(3)),
      decryptThumbnailShared(client, asset(4)),
      decryptThumbnailShared(client, asset(5)),
      decryptThumbnailShared(client, asset(6)),
    ]);

    // The request that hit the dead worker rejects; every other task —
    // including the ones still queued behind it — completes on a fresh worker.
    expect(results[0].status).toBe("rejected");
    if (results[0].status === "rejected") {
      expect(String(results[0].reason)).toMatch(/crashed/);
    }
    for (const r of results.slice(1)) {
      expect(r.status).toBe("fulfilled");
    }
    expect(workerCount).toBe(2);

    // The failed asset's cache entry was dropped: asking again re-decrypts
    // (on the replacement worker) instead of replaying the rejection.
    const retry = await decryptThumbnailShared(client, asset(1));
    expect([...retry]).toEqual([1, 2, 3]);
  });

  it("reset rejects outstanding work and restores full capacity", async () => {
    silent = true; // worker never replies: the request stays in flight
    const stuck = decryptThumbnailShared(client, asset(1));
    await vi.waitFor(() => expect(postCount).toBe(1));

    resetDecryptServiceForTests();
    await expect(stuck).rejects.toThrow(/reset/);

    // After the reset the service is fully usable again, on a new worker.
    silent = false;
    const all = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        decryptThumbnailShared(client, asset(10 + i)),
      ),
    );
    expect(all.every((bytes) => [...bytes].join(",") === "1,2,3")).toBe(true);
    expect(workerCount).toBe(2);
  });

  it("reset rejects queued-but-not-started callers too", async () => {
    silent = true; // hold all four capacity slots open
    const calls = [1, 2, 3, 4, 5, 6].map((i) =>
      decryptThumbnailShared(client, asset(i)),
    );
    await vi.waitFor(() => expect(postCount).toBe(4)); // capacity full, 2 queued

    resetDecryptServiceForTests();
    const results = await Promise.allSettled(calls);
    expect(results.every((r) => r.status === "rejected")).toBe(true);

    // The service is fully usable afterwards.
    silent = false;
    const after = await decryptThumbnailShared(client, asset(1));
    expect([...after]).toEqual([1, 2, 3]);
  });

  it("decrypts the FULL FILE with the content header, cached apart from thumbnails", async () => {
    const previewCallsBefore =
      vi.mocked(client.previewBytes).mock.calls.length;
    const downloadCallsBefore =
      vi.mocked(client.downloadBytes).mock.calls.length;
    const postsBefore = postCount;

    const thumb = await decryptThumbnailShared(client, asset(1));
    expect([...thumb]).toEqual([1, 2, 3]);
    const file = await decryptFileShared(client, asset(1));
    expect([...file]).toEqual([1, 2, 3]);
    // Two fetches (preview + download), two worker posts, two cache slots —
    // a thumbnail and its original coexist for the same asset id. (Call
    // counts are deltas: earlier tests in this file share the mock.)
    expect(vi.mocked(client.previewBytes).mock.calls.length).toBe(
      previewCallsBefore + 1,
    );
    expect(vi.mocked(client.downloadBytes).mock.calls.length).toBe(
      downloadCallsBefore + 1,
    );
    expect(postCount).toBe(postsBefore + 2);
    // A repeat of either hits its own cache.
    await decryptThumbnailShared(client, asset(1));
    await decryptFileShared(client, asset(1));
    expect(postCount).toBe(postsBefore + 2);
  });

  it("reset during previewBytes does not resurrect a worker or post stale work", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gatedClient = {
      previewBytes: vi.fn(async (_id: number) => {
        await gate;
        return new Uint8Array([9]);
      }),
    } as unknown as EnteProxyClient;

    const stuck = decryptThumbnailShared(gatedClient, asset(1));
    await vi.waitFor(() =>
      expect(vi.mocked(gatedClient.previewBytes)).toHaveBeenCalled(),
    );
    // Reset while the task is still awaiting its fetch: it is in NEITHER the
    // pending map (no post yet) nor the queue, so only the epoch guard can
    // stop it — it must throw instead of posting onto a fresh worker.
    resetDecryptServiceForTests();
    release();
    await expect(stuck).rejects.toThrow(/reset/);
    await new Promise((r) => setTimeout(r, 20));
    expect(postCount).toBe(0);
    expect(workerCount).toBe(0);
  });
});
