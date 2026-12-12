import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client/api";
import { resetSessionForTests, sessionStore } from "../../api/auth/session";
import type {
  MomentMediaResponse,
  MomentResponse,
} from "../../api/generated/types.gen";
import { createAppQueryClient } from "../../app/queryClient";
import { resetDecryptServiceForTests } from "../../lib/ente/decryptService";
import { bytesToBase58, bytesToBase64 } from "../../lib/ente/encoding";
import { parseAlbumLink } from "../../lib/ente/link";
import {
  clearAccountSession,
  saveAccountSession,
} from "../../lib/ente/account";
import { clearAllAlbumKeys, saveAlbumKey } from "../../lib/ente/sessionKey";
import { loadSodium, sodiumBytes } from "../../lib/ente/sodium";
import { makeSyntheticAlbum } from "../../lib/ente/testFixtures";
import { MomentMediaGallery } from "./MomentMediaGallery";
import { useMomentMedia } from "./useMomentMedia";

vi.mock("../../api/client/api", () => ({ api: { momentMedia: vi.fn() } }));

vi.setConfig({ testTimeout: 25_000 });

class FakeWorker {
  // Keyed by event type, like a real Worker: the service listens for
  // "message" replies but also "error"/"messageerror", which must NOT
  // receive message replies.
  private listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  addEventListener(t: string, fn: (e: MessageEvent) => void) {
    const list = this.listeners.get(t) ?? [];
    list.push(fn);
    this.listeners.set(t, list);
  }
  removeEventListener(t: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(
      t,
      (this.listeners.get(t) ?? []).filter((l) => l !== fn),
    );
  }
  postMessage(data: Record<string, unknown>) {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    for (const l of [...(this.listeners.get("message") ?? [])]) {
      l({ data: { id: data.id, ok: true, bytes } } as MessageEvent);
    }
  }
  terminate() {}
}

// Set in beforeEach; the fetch stub's account branches use them.
let testSodium: Awaited<ReturnType<typeof loadSodium>>;
let testMasterKey: Uint8Array;
// Account-path requests, recorded for the custody assertions.
const accountFetches: Array<{ url: string; headers: Record<string, string> }> =
  [];
let downloadCount = 0;

const moment = (mediaCount: number) =>
  ({
    id: "moment-1",
    user_id: "user-1",
    logged_at_utc: "2026-08-17T18:04:00Z",
    logged_date_tz: "2026-08-17",
    logged_timezone: "America/Los_Angeles",
    media_count: mediaCount,
    is_pinned: false,
    mood_activity: [],
    tags: [],
    people: [],
    media: [],
  }) as unknown as MomentResponse;

const enteImage = (fileId: string) =>
  ({
    id: "media-ente-1",
    created_at: "2026-08-17T18:05:00Z",
    media_type: "image",
    mime_type: "image/jpeg",
    upload_status: "completed",
    // Ente rows carry NO signed URLs by design (backend nulls them).
    signed_url: null,
    signed_thumbnail_url: null,
    moment_id: "moment-1",
    alt_text: "Ente sunset",
    origin: { source: "ente", external_id: fileId },
  }) as MomentMediaResponse;

function Harness({
  node,
  onOpenItem,
}: {
  node: MomentResponse;
  onOpenItem?: (id: string) => void;
}) {
  const media = useMomentMedia(node.id, (node.media_count ?? 0) > 0);
  return (
    <MomentMediaGallery moment={node} media={media} onOpenItem={onOpenItem} />
  );
}

function renderMedia(node: MomentResponse, onOpenItem?: (id: string) => void) {
  const client = createAppQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  return render(
    <QueryClientProvider client={client}>
      <Harness node={node} onOpenItem={onOpenItem} />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetDecryptServiceForTests();
  clearAllAlbumKeys(); // emits the key-store change (raw clear() would not)
  clearAccountSession(); // no account leaks between tests
  accountFetches.length = 0;
  downloadCount = 0;
  resetSessionForTests();
  sessionStore.adopt({ accessToken: "journiv-jwt-1", userId: "user-1" });
  vi.stubGlobal("Worker", FakeWorker);
  URL.createObjectURL = vi.fn(() => "blob:ente-thumb") as never;
  URL.revokeObjectURL = vi.fn() as never;

  const album = await makeSyntheticAlbum([
    {
      id: 42,
      title: "sunset.jpg",
      fileType: 0,
      creationTimeMicros: 1_700_000_000_000_000,
      thumbnailPlaintext: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      updationTime: 10,
    },
  ]);
  // Account-mode fixtures: the fake museum wraps the album's collection key
  // under THIS master key, so a session built on it can unwrap the album.
  testSodium = await loadSodium();
  testMasterKey = new Uint8Array(32).map((_, i) => (i * 17 + 5) % 256);
  const parsed = parseAlbumLink(
    `https://albums.ente.io/?t=tok123#${bytesToBase58(album.collectionKey)}`,
  );
  saveAlbumKey(parsed.accessToken, parsed.collectionKey);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = input instanceof Request ? input.url : String(input);
      const url = new URL(raw, "https://journiv.example");
      if (url.pathname.includes("/ente/account/")) {
        accountFetches.push({
          url: url.href,
          headers: Object.fromEntries(
            new Headers(
              input instanceof Request ? input.headers : init?.headers,
            ).entries(),
          ),
        });
      }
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
        return new Response(
          album.files[0].thumbnailCiphertext.slice().buffer as ArrayBuffer,
        );
      }
      // Phase 2b: the full original (the overlay's input). Share-link mode.
      if (url.pathname.includes("/download/")) {
        downloadCount++;
        return new Response(
          album.files[0].fileCiphertext.slice().buffer as ArrayBuffer,
        );
      }
      // Account mode: album index sources. The collection key is wrapped
      // under the test account's master key so loadAccountAssetIndex can
      // unwrap it.
      if (url.pathname === "/api/v1/integrations/ente/account/collections") {
        return new Response(
          JSON.stringify({
            collections: [
              {
                id: 7,
                name: "Account album",
                encryptedKey: bytesToBase64(
                  testSodium.crypto_secretbox_easy(
                    await sodiumBytes(album.collectionKey),
                    await sodiumBytes(new Uint8Array(24).fill(8)),
                    await sodiumBytes(testMasterKey),
                  ),
                ),
                keyDecryptionNonce: bytesToBase64(new Uint8Array(24).fill(8)),
                updationTime: 1,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        url.pathname === "/api/v1/integrations/ente/account/collection-diff"
      ) {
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
      if (
        url.pathname === "/api/v1/integrations/ente/account/preview/42" ||
        url.pathname === "/api/v1/integrations/ente/account/download/42"
      ) {
        if (url.pathname.includes("/download/")) downloadCount++;
        return new Response(
          album.files[0].fileCiphertext.slice().buffer as ArrayBuffer,
        );
      }
      return new Response("nf", { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
  resetDecryptServiceForTests();
  resetSessionForTests();
});

describe("MomentMediaGallery · Ente rows", () => {
  it("renders an Ente row as a decrypted blob image, never a /media/…/signed URL", async () => {
    vi.mocked(api.momentMedia).mockResolvedValue([enteImage("42")]);
    renderMedia(moment(1));

    const img = await screen.findByAltText("Ente sunset");
    await waitFor(() =>
      expect(img.getAttribute("src")).toBe("blob:ente-thumb"),
    );
    // The internal signed endpoint must never be referenced for an Ente row.
    expect(img.getAttribute("src")).not.toContain("/api/v1/media/");
    expect(document.querySelector('img[src*="/signed"]')).toBeNull();
  });

  it("shows a locked tile when the tab has no album key", async () => {
    clearAllAlbumKeys(); // emits the key-store change, unlike raw clear()
    vi.mocked(api.momentMedia).mockResolvedValue([enteImage("42")]);
    renderMedia(moment(1));
    expect(
      await screen.findByText(/link the album in this browser tab/i),
    ).toBeTruthy();
  });

  it("opens a ready Ente row through its own overlay, not the signed-URL lightbox", async () => {
    const onOpenItem = vi.fn();
    const signedImage = {
      id: "media-1",
      created_at: "2026-08-17T18:05:00Z",
      media_type: "image",
      mime_type: "image/jpeg",
      upload_status: "completed",
      signed_url: "https://sig/plain.jpg",
      signed_thumbnail_url: "https://sig/plain-thumb.jpg",
      moment_id: "moment-1",
      alt_text: "Plain",
      origin: { source: "internal" },
    } as MomentMediaResponse;
    vi.mocked(api.momentMedia).mockResolvedValue([
      enteImage("42"),
      signedImage,
    ]);
    renderMedia(moment(2), onOpenItem);

    const enteImg = await screen.findByAltText("Ente sunset");
    await waitFor(() =>
      expect(enteImg.getAttribute("src")).toBe("blob:ente-thumb"),
    );
    // Phase 2b: the Ente row DOES open — but through its own overlay
    // (decrypt-on-demand), not the signed-URL lightbox: no open button
    // aria-label collides with the lightbox path, and onOpenItem (the
    // signed-URL viewer's hook) is never called for the Ente row.
    expect(
      screen.queryByRole("button", { name: /View photo: Ente sunset/ }),
    ).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: /View photo: Plain/ }),
    ).toBeTruthy();
    expect(onOpenItem).not.toHaveBeenCalled();
  });

  it("decrypts the original on demand and shows it full screen (phase 2b)", async () => {
    vi.mocked(api.momentMedia).mockResolvedValue([enteImage("42")]);
    renderMedia(moment(1), vi.fn());

    const enteImg = await screen.findByAltText("Ente sunset");
    await waitFor(() =>
      expect(enteImg.getAttribute("src")).toBe("blob:ente-thumb"),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /View photo: Ente sunset/ }),
    );

    // The overlay: a dialog with the DECRYPTED original (blob: URL, not a
    // signed one), closed by its button.
    const dialog = await screen.findByRole("dialog", { name: "Ente sunset" });
    const fullImg = dialog.querySelector("img");
    expect(fullImg?.getAttribute("src")).toMatch(/^blob:/);
    expect(fullImg?.getAttribute("src")).not.toContain("/api/v1/media/");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Ente sunset" })).toBeNull();
  });

  it("in ACCOUNT mode the full open goes through the account proxy with X-Auth-Token", async () => {
    // Sign in: the album key store stays empty; the account index is the
    // only source.
    saveAccountSession({
      email: "writer@example.com",
      userId: 1,
      token: "acc-token-1",
      masterKeyB64: bytesToBase64(testMasterKey),
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    });
    vi.mocked(api.momentMedia).mockResolvedValue([enteImage("42")]);
    renderMedia(moment(1), vi.fn());

    const enteImg = await screen.findByAltText("Ente sunset");
    await waitFor(() =>
      expect(enteImg.getAttribute("src")).toBe("blob:ente-thumb"),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /View photo: Ente sunset/ }),
    );

    const dialog = await screen.findByRole("dialog", { name: "Ente sunset" });
    expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/);

    // Every account request carried the browser's museum token…
    expect(accountFetches.length).toBeGreaterThan(0);
    for (const call of accountFetches) {
      expect(call.headers["x-auth-token"]).toBe("acc-token-1");
    }
    // …and the FULL-FILE open hit the ACCOUNT download path, never the
    // share-link download endpoint.
    const downloadCalls = accountFetches.filter((c) =>
      c.url.includes("/account/download/42"),
    );
    expect(downloadCalls.length).toBe(1);
    expect(
      accountFetches.some((c) =>
        c.url.includes("/integrations/ente/download/"),
      ),
    ).toBe(false);
  });

  it("reuses the decrypted original on a second open (no second download)", async () => {
    saveAccountSession({
      email: "writer@example.com",
      userId: 1,
      token: "acc-token-1",
      masterKeyB64: bytesToBase64(testMasterKey),
      keyAttributes: {
        kekSalt: "s",
        encryptedKey: "e",
        keyDecryptionNonce: "n",
        publicKey: "p",
        encryptedSecretKey: "esk",
        secretKeyDecryptionNonce: "skn",
        memLimit: 8192,
        opsLimit: 1,
      },
    });
    vi.mocked(api.momentMedia).mockResolvedValue([enteImage("42")]);
    renderMedia(moment(1), vi.fn());

    const enteImg = await screen.findByAltText("Ente sunset");
    await waitFor(() =>
      expect(enteImg.getAttribute("src")).toBe("blob:ente-thumb"),
    );
    const openButton = () =>
      screen.getByRole("button", { name: /View photo: Ente sunset/ });

    await userEvent.click(openButton());
    await screen.findByRole("dialog", { name: "Ente sunset" });
    const downloadsAfterFirst = downloadCount;
    await userEvent.click(screen.getByRole("button", { name: "Close" }));

    await userEvent.click(openButton());
    await screen.findByRole("dialog", { name: "Ente sunset" });
    expect(downloadCount).toBe(downloadsAfterFirst);
  });
});
