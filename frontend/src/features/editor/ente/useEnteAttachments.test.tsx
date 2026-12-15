import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../api/client/api";
import { ApiError } from "../../../api/client/errors";
import { queryKeys } from "../../../api/query/keys";
import type { EnteAlbumAsset } from "../../../lib/ente/album";
import { mapEnteAttachError, useEnteAttachments } from "./useEnteAttachments";

vi.mock("../../../api/client/api", () => ({
  api: {
    attachEnte: vi.fn(),
  },
}));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const asset = (overrides: Partial<EnteAlbumAsset> = {}): EnteAlbumAsset => ({
  id: 123456789,
  title: "sunset.jpg",
  fileType: 0,
  size: 2_048_000,
  createdAtMs: Date.UTC(2026, 7, 1, 10, 0, 0), // 2026-08-01T10:00:00Z
  updationTime: 30,
  key: new Uint8Array(32),
  thumbnailHeader: new Uint8Array(24),
  contentHeader: new Uint8Array(24).fill(1),
  encryptedMetadata: { encryptedData: "AAAA", decryptionHeader: "BBBB" },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("useEnteAttachments", () => {
  it("maps decrypted assets to the attach payload — ids and metadata only, never a key", async () => {
    vi.mocked(api.attachEnte).mockResolvedValue({ media: [] });
    const { result } = renderHook(() => useEnteAttachments(), { wrapper });

    await result.current.attach({
      momentId: "3f6b2c9a-1111-4222-8333-444455556666",
      assets: [
        asset(),
        asset({
          id: 987654321,
          title: "clip.mp4",
          fileType: 1,
          createdAtMs: undefined,
        }),
      ],
    });

    expect(api.attachEnte).toHaveBeenCalledTimes(1);
    const body = vi.mocked(api.attachEnte).mock.calls[0][0];
    expect(body.moment_id).toBe("3f6b2c9a-1111-4222-8333-444455556666");
    expect(body.assets).toEqual([
      {
        asset_id: "123456789",
        title: "sunset.jpg",
        file_type: 0,
        file_size: 2_048_000,
        created_at: "2026-08-01T10:00:00.000Z",
      },
      {
        asset_id: "987654321",
        title: "clip.mp4",
        file_type: 1,
        file_size: 2_048_000,
        created_at: null,
      },
    ]);
    // Custody: the serialized body must not contain key material.
    expect(JSON.stringify(body)).not.toMatch(/key/i);
    expect(JSON.stringify(body)).not.toContain("AAAA");
  });

  it("invalidates the moment media query on success", async () => {
    vi.mocked(api.attachEnte).mockResolvedValue({ media: [] });
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderHook(() => useEnteAttachments(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });

    await result.current.attach({ momentId: "m-1", assets: [asset()] });

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: queryKeys.momentMedia("m-1"),
      }),
    );
  });

  it("surfaces a friendly message when the server says Ente is not configured", async () => {
    vi.mocked(api.attachEnte).mockRejectedValue(
      new ApiError("Request failed", { status: 400 }),
    );
    const { result } = renderHook(() => useEnteAttachments(), { wrapper });

    await expect(
      result.current.attach({ momentId: "m-1", assets: [asset()] }),
    ).rejects.toThrow();
    await waitFor(() =>
      expect(result.current.error).toContain("Ente isn’t configured"),
    );
  });
});

describe("mapEnteAttachError", () => {
  it("maps a 400 to the not-configured message and anything else to the generic one", () => {
    expect(mapEnteAttachError(new ApiError("x", { status: 400 }))).toContain(
      "Ente isn’t configured",
    );
    expect(mapEnteAttachError(new ApiError("x", { status: 500 }))).toContain(
      "Couldn’t add from Ente",
    );
    expect(mapEnteAttachError(new TypeError("network down"))).toContain(
      "Couldn’t add from Ente",
    );
  });
});
