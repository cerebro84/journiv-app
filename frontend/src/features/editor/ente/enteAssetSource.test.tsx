import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSessionForTests, sessionStore } from "../../../api/auth/session";
import { resetDecryptServiceForTests } from "../../../lib/ente/decryptService";
import { makeSyntheticAlbum } from "../../../lib/ente/testFixtures";
import { bytesToBase58, bytesToBase64 } from "../../../lib/ente/encoding";
import { parseAlbumLink } from "../../../lib/ente/link";
import { clearAllAlbumKeys, saveAlbumKey } from "../../../lib/ente/sessionKey";
import { useEnteAssetSource } from "./enteAssetSource";

// Capture what the worker is asked to decrypt, and how many workers exist.
const workerMessages: Array<Record<string, unknown>> = [];
let workerCount = 0;

class FakeWorker {
  private listeners: Array<(e: MessageEvent) => void> = [];
  constructor() {
    workerCount++;
  }
  addEventListener(_type: string, fn: (e: MessageEvent) => void) {
    this.listeners.push(fn);
  }
  removeEventListener(_type: string, fn: (e: MessageEvent) => void) {
    this.listeners = this.listeners.filter((l) => l !== fn);
  }
  postMessage(data: Record<string, unknown>) {
    workerMessages.push(data);
    // Reply with a fixed plaintext, as the real worker would after decrypting.
    const bytes = new Uint8Array([1, 2, 3]);
    for (const l of [...this.listeners]) {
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
        const file = album.files[0];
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
  });

  it("reports locked when the tab holds no album key", async () => {
    const { result } = renderHook(() => useEnteAssetSource(true), { wrapper });
    expect(result.current.hasKey).toBe(false);
    expect(result.current.source.useItems().isError).toBe(false);
  });
});
