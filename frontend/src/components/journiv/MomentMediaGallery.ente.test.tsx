import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client/api";
import { resetSessionForTests, sessionStore } from "../../api/auth/session";
import type {
  MomentMediaResponse,
  MomentResponse,
} from "../../api/generated/types.gen";
import { createAppQueryClient } from "../../app/queryClient";
import { resetDecryptServiceForTests } from "../../lib/ente/decryptService";
import { bytesToBase58 } from "../../lib/ente/encoding";
import { parseAlbumLink } from "../../lib/ente/link";
import { clearAllAlbumKeys, saveAlbumKey } from "../../lib/ente/sessionKey";
import { makeSyntheticAlbum } from "../../lib/ente/testFixtures";
import { MomentMediaGallery } from "./MomentMediaGallery";
import { useMomentMedia } from "./useMomentMedia";

vi.mock("../../api/client/api", () => ({ api: { momentMedia: vi.fn() } }));

vi.setConfig({ testTimeout: 25_000 });

class FakeWorker {
  private listeners: Array<(e: MessageEvent) => void> = [];
  addEventListener(_t: string, fn: (e: MessageEvent) => void) {
    this.listeners.push(fn);
  }
  removeEventListener(_t: string, fn: (e: MessageEvent) => void) {
    this.listeners = this.listeners.filter((l) => l !== fn);
  }
  postMessage(data: Record<string, unknown>) {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    for (const l of [...this.listeners]) {
      l({ data: { id: data.id, ok: true, bytes } } as MessageEvent);
    }
  }
  terminate() {}
}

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

function Harness({ node }: { node: MomentResponse }) {
  const media = useMomentMedia(node.id, (node.media_count ?? 0) > 0);
  return <MomentMediaGallery moment={node} media={media} />;
}

function renderMedia(node: MomentResponse) {
  const client = createAppQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  return render(
    <QueryClientProvider client={client}>
      <Harness node={node} />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetDecryptServiceForTests();
  clearAllAlbumKeys(); // emits the key-store change (raw clear() would not)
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
  const parsed = parseAlbumLink(
    `https://albums.ente.io/?t=tok123#${bytesToBase58(album.collectionKey)}`,
  );
  saveAlbumKey(parsed.accessToken, parsed.collectionKey);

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
        return new Response(
          album.files[0].thumbnailCiphertext.slice().buffer as ArrayBuffer,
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
});
