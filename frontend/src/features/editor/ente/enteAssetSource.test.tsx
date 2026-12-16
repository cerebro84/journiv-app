import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSessionForTests, sessionStore } from "../../../api/auth/session";
import { resetDecryptServiceForTests } from "../../../lib/ente/decryptService";
import { makeSyntheticAlbum } from "../../../lib/ente/testFixtures";
import { bytesToBase58, bytesToBase64 } from "../../../lib/ente/encoding";
import { parseAlbumLink } from "../../../lib/ente/link";
import { clearAllAlbumKeys, saveAlbumKey } from "../../../lib/ente/sessionKey";
import {
  clearAccountSession,
  resetAccountStoresForTests,
  saveAccountSession,
} from "../../../lib/ente/account";
import { loadSodium } from "../../../lib/ente/sodium";
import { useEnteAssetSource } from "./enteAssetSource";

// Capture what the worker is asked to decrypt, and how many workers exist.
const workerMessages: Array<Record<string, unknown>> = [];
let workerCount = 0;

class FakeWorker {
  // Keyed by event type, like a real Worker: the service listens for
  // "message" replies but also "error"/"messageerror", which must NOT
  // receive message replies.
  private listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  constructor() {
    workerCount++;
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((l) => l !== fn),
    );
  }
  postMessage(data: Record<string, unknown>) {
    workerMessages.push(data);
    // Reply with a fixed plaintext, as the real worker would after decrypting.
    const bytes = new Uint8Array([1, 2, 3]);
    for (const l of [...(this.listeners.get("message") ?? [])]) {
      l({ data: { id: data.id, ok: true, bytes } } as MessageEvent);
    }
  }
  terminate() {}
}

const LINK = (key: Uint8Array) =>
  `https://albums.ente.io/?t=tok123#${bytesToBase58(key)}`;

beforeEach(() => {
  workerMessages.length = 0;
  workerCount = 0;
  resetDecryptServiceForTests();
  clearAllAlbumKeys(); // emits the key-store change (raw clear() would not)
  resetSessionForTests();
  // A saved account session in sessionStorage would flip share-link tests
  // into account mode; clear removes the record, reset re-reads empty.
  clearAccountSession();
  resetAccountStoresForTests();
  sessionStore.adopt({ accessToken: "journiv-jwt-1", userId: "user-1" });
  vi.stubGlobal("Worker", FakeWorker);
  // jsdom's URL lacks createObjectURL; patch the method directly and restore.
  URL.createObjectURL = vi.fn(() => "blob:fake") as never;
  URL.revokeObjectURL = vi.fn() as never;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
  resetDecryptServiceForTests();
  resetSessionForTests();
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** Serve a synthetic album through the same proxy shape as album.test.ts. */
function stubProxy(album: Awaited<ReturnType<typeof makeSyntheticAlbum>>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const raw = input instanceof Request ? input.url : String(input);
      const url = new URL(raw, "https://journiv.example");
      if (url.pathname.endsWith("/api/v1/integrations/ente/diff")) {
        return new Response(
          JSON.stringify({
            diff: album.files.map((f) => ({
              id: f.id,
              encryptedKey: f.encryptedKey,
              keyDecryptionNonce: f.keyDecryptionNonce,
              metadata: f.metadata,
              thumbnail: f.thumbnail,
              file: f.file,
              info: { fileSize: 4096 },
              updationTime: f.updationTime,
              isDeleted: f.isDeleted,
            })),
            hasMore: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname.includes("/preview/")) {
        // Serve the ciphertext of the REQUESTED file, not always files[0].
        const id = Number(url.pathname.split("/preview/")[1]);
        const file = album.files.find((f) => f.id === id) ?? album.files[0];
        return new Response(
          file.thumbnailCiphertext.slice().buffer as ArrayBuffer,
        );
      }
      return new Response("nf", { status: 404 });
    }),
  );
}

describe("useEnteAssetSource", () => {
  it("decrypts each thumbnail with the PER-FILE key, never the collection key", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 42,
        title: "one.jpg",
        fileType: 0,
        creationTimeMicros: 1_700_000_000_000_000,
        thumbnailPlaintext: new Uint8Array([1, 2, 3]),
        updationTime: 10,
      },
    ]);
    stubProxy(album);

    const parsed = parseAlbumLink(LINK(album.collectionKey));
    saveAlbumKey(parsed.accessToken, parsed.collectionKey);

    const { result } = renderHook(() => useEnteAssetSource(true), { wrapper });
    await waitFor(() => {
      const items = result.current.source.useItems().items;
      expect(items.length).toBe(1);
      expect(items[0].thumbUrl).toBe("blob:fake");
    });

    expect(workerMessages.length).toBe(1);
    const msg = workerMessages[0];
    // The worker must get the file key (wrapped per-asset), NOT the
    // collection key.
    expect(msg.keyB64).toBe(bytesToBase64(album.files[0].fileKey));
    expect(msg.keyB64).not.toBe(bytesToBase64(album.collectionKey));
    expect(String(msg.keyB64)).not.toContain(
      bytesToBase64(album.collectionKey),
    );
  });

  it("uses ONE shared worker for a many-asset album (bounded, not per-tile)", async () => {
    const specs = Array.from({ length: 8 }, (_, i) => ({
      id: 100 + i,
      title: `p${i}.jpg`,
      fileType: 0,
      creationTimeMicros: 1_700_000_000_000_000 + i,
      thumbnailPlaintext: new Uint8Array([i]),
      updationTime: 10 + i,
    }));
    const album = await makeSyntheticAlbum(specs);
    stubProxy(album);
    const parsed = parseAlbumLink(LINK(album.collectionKey));
    saveAlbumKey(parsed.accessToken, parsed.collectionKey);

    const { result } = renderHook(() => useEnteAssetSource(true), { wrapper });
    await waitFor(() => {
      const items = result.current.source.useItems().items;
      expect(items.length).toBe(8);
      expect(items.every((item) => item.thumbUrl === "blob:fake")).toBe(true);
    });

    expect(workerMessages.length).toBe(8);
    expect(workerCount).toBe(1);

    // Each message carries THAT file's per-file key — never the collection
    // key. The worker replies carry REQUEST ids (a thumbnail and a full file
    // for one asset must not collide), so the assertion is set-shaped: the
    // posted keys are exactly the album's per-file keys, one each.
    const postedKeys = workerMessages.map((msg) => String(msg.keyB64)).sort();
    const expectedKeys = album.files
      .map((f) => bytesToBase64(f.fileKey))
      .sort();
    expect(postedKeys).toEqual(expectedKeys);
    for (const key of postedKeys) {
      expect(key).not.toBe(bytesToBase64(album.collectionKey));
    }
  });

  it("refetches the album when the key is corrected for the SAME token (re-link, no remount)", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 42,
        title: "one.jpg",
        fileType: 0,
        creationTimeMicros: 1_700_000_000_000_000,
        thumbnailPlaintext: new Uint8Array([1, 2, 3]),
        updationTime: 10,
      },
    ]);
    stubProxy(album);
    const parsed = parseAlbumLink(LINK(album.collectionKey));

    // First link stores a WRONG key under the album's token.
    saveAlbumKey(parsed.accessToken, new Uint8Array(32).fill(1));
    const { result } = renderHook(() => useEnteAssetSource(true), { wrapper });
    await waitFor(
      () => expect(result.current.source.useItems().isError).toBe(true),
      { timeout: 10_000 },
    );

    // Re-link the correct key for the same token: the key-store revision must
    // turn this into a NEW query, not serve the retained error.
    saveAlbumKey(parsed.accessToken, parsed.collectionKey);
    await waitFor(
      () => {
        const items = result.current.source.useItems().items;
        expect(items.length).toBe(1);
        expect(items[0].thumbUrl).toBe("blob:fake");
      },
      { timeout: 10_000 },
    );
  });

  it("reports locked when the tab holds no album key", async () => {
    const { result } = renderHook(() => useEnteAssetSource(true), { wrapper });
    expect(result.current.hasKey).toBe(false);
    expect(result.current.source.useItems().isError).toBe(false);
  });

  it("stops scheduling thumbnail work once the picker is closed", async () => {
    const specs = Array.from({ length: 8 }, (_, i) => ({
      id: 200 + i,
      title: `q${i}.jpg`,
      fileType: 0,
      creationTimeMicros: 1_700_000_000_000_000 + i,
      thumbnailPlaintext: new Uint8Array([i]),
      updationTime: 20 + i,
    }));
    const album = await makeSyntheticAlbum(specs);

    // Hold every preview response on a gate so the first wave stays in
    // flight while we close the picker.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let previewFetches = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = input instanceof Request ? input.url : String(input);
        const url = new URL(raw, "https://journiv.example");
        if (url.pathname.endsWith("/api/v1/integrations/ente/diff")) {
          return new Response(
            JSON.stringify({
              diff: album.files.map((f) => ({
                id: f.id,
                encryptedKey: f.encryptedKey,
                keyDecryptionNonce: f.keyDecryptionNonce,
                metadata: f.metadata,
                thumbnail: f.thumbnail,
                file: f.file,
                info: { fileSize: 4096 },
                updationTime: f.updationTime,
                isDeleted: f.isDeleted,
              })),
              hasMore: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.includes("/preview/")) {
          previewFetches++;
          await gate;
          const id = Number(url.pathname.split("/preview/")[1]);
          const file = album.files.find((f) => f.id === id) ?? album.files[0];
          return new Response(
            file.thumbnailCiphertext.slice().buffer as ArrayBuffer,
          );
        }
        return new Response("nf", { status: 404 });
      }),
    );

    const parsed = parseAlbumLink(LINK(album.collectionKey));
    saveAlbumKey(parsed.accessToken, parsed.collectionKey);
    const { result, unmount } = renderHook(() => useEnteAssetSource(true), {
      wrapper,
    });
    await waitFor(
      () => expect(result.current.source.useItems().items.length).toBe(8),
      { timeout: 10_000 },
    );
    // Prove a wave is actually in flight before closing — without this the
    // assertion below could pass vacuously (0 fetches).
    await waitFor(() => expect(previewFetches).toBe(4), { timeout: 10_000 });

    // Close the picker while the first wave is still held on the gate, then
    // let everything run: only one wave may ever have been scheduled.
    unmount();
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(previewFetches).toBe(4);
  });

  it("account mode fetches thumbnails through the ACCOUNT preview endpoint", async () => {
    // Regression: the picker called decryptThumbnailShared WITHOUT the
    // account mode, so byte fetches fell back to the share-link preview
    // endpoint (server-held album token) and every thumbnail failed for
    // account-mode users — while the gallery, which passes the mode, worked.
    const sodium = await loadSodium();
    const masterKey = new Uint8Array(32).map((_, i) => (i * 7 + 5) % 256);
    const collectionKey = new Uint8Array(32).map((_, i) => (i * 13 + 1) % 256);
    const album = await makeSyntheticAlbum(
      [
        {
          id: 501,
          title: "pic.jpg",
          fileType: 0,
          creationTimeMicros: 1_700_000_000_000_000,
          thumbnailPlaintext: new Uint8Array([9, 9]),
          updationTime: 10,
        },
      ],
      collectionKey,
    );
    const collNonce = new Uint8Array(24).fill(9);
    const encryptedCollKey = sodium.crypto_secretbox_easy(
      collectionKey,
      collNonce,
      masterKey,
    );

    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = input instanceof Request ? input.url : String(input);
        const url = new URL(raw, "https://journiv.example");
        requested.push(url.pathname);
        if (url.pathname.endsWith("/account/collections")) {
          return new Response(
            JSON.stringify({
              collections: [
                {
                  id: 42,
                  name: "Album",
                  encryptedKey: bytesToBase64(encryptedCollKey),
                  keyDecryptionNonce: bytesToBase64(collNonce),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/account/collection-diff")) {
          return new Response(
            JSON.stringify({
              diff: album.files.map((f) => ({
                id: f.id,
                encryptedKey: f.encryptedKey,
                keyDecryptionNonce: f.keyDecryptionNonce,
                metadata: f.metadata,
                thumbnail: f.thumbnail,
                file: f.file,
                info: { fileSize: 4096 },
                updationTime: f.updationTime,
                isDeleted: f.isDeleted,
              })),
              hasMore: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.includes("/account/preview/")) {
          const id = Number(url.pathname.split("/preview/")[1]);
          const file = album.files.find((f) => f.id === id) ?? album.files[0];
          return new Response(
            file.thumbnailCiphertext.slice().buffer as ArrayBuffer,
          );
        }
        // The share-link preview must NOT be reachable from here: account
        // mode has no server-held album token to fetch it with.
        return new Response("nf", { status: 404 });
      }),
    );

    saveAccountSession({
      email: "user@example.com",
      userId: 7,
      token: "museum-token",
      masterKeyB64: bytesToBase64(masterKey),
      keyAttributes: {
        encryptedKey: "e",
        keyDecryptionNonce: "e",
        publicKey: "e",
        encryptedSecretKey: "e",
        secretKeyDecryptionNonce: "e",
        kekSalt: "e",
        opsLimit: 2,
        memLimit: 67108864,
      },
    });

    const { result } = renderHook(() => useEnteAssetSource(true), { wrapper });
    await waitFor(() => {
      const items = result.current.source.useItems().items;
      expect(items.length).toBe(1);
      expect(items[0].thumbUrl).toBe("blob:fake");
    });

    expect(result.current.albums).toEqual([{ id: "42", name: "Album" }]);
    expect(requested.some((p) => p.endsWith("/account/preview/501"))).toBe(
      true,
    );
    expect(requested.some((p) => p.endsWith("/ente/preview/501"))).toBe(false);
  });

  it("orders photos newest-first by default and honors the sort choice", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 11,
        title: "b.jpg",
        fileType: 0,
        creationTimeMicros: 1_700_000_100_000_000,
        thumbnailPlaintext: new Uint8Array([2]),
        updationTime: 10,
      },
      {
        id: 12,
        title: "a.jpg",
        fileType: 0,
        creationTimeMicros: 1_700_000_200_000_000,
        thumbnailPlaintext: new Uint8Array([1]),
        updationTime: 11,
      },
      {
        id: 13,
        title: "c.jpg",
        fileType: 0,
        creationTimeMicros: 1_700_000_050_000_000,
        thumbnailPlaintext: new Uint8Array([3]),
        updationTime: 12,
      },
    ]);
    stubProxy(album);
    const parsed = parseAlbumLink(LINK(album.collectionKey));
    saveAlbumKey(parsed.accessToken, parsed.collectionKey);

    const { result } = renderHook(() => useEnteAssetSource(true), { wrapper });
    const labels = () =>
      result.current.source.useItems().items.map((i) => i.label);

    // Diff order is b,a,c (updation order); newest capture is a, then b, c.
    await waitFor(() => expect(labels()).toEqual(["a.jpg", "b.jpg", "c.jpg"]));
    expect(result.current.photoSort).toBe("newest");

    act(() => result.current.onPhotoSortChange("oldest"));
    await waitFor(() => expect(labels()).toEqual(["c.jpg", "b.jpg", "a.jpg"]));
    // resolve() follows the displayed order, not diff order.
    expect(result.current.resolve(["11", "12", "13"]).map((a) => a.id)).toEqual(
      [13, 11, 12],
    );

    act(() => result.current.onPhotoSortChange("name"));
    await waitFor(() => expect(labels()).toEqual(["a.jpg", "b.jpg", "c.jpg"]));
  });
});
