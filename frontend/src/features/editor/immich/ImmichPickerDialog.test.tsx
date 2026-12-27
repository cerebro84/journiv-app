import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetAccountStoresForTests,
  saveAccountSession,
} from "../../../lib/ente/account";
import { bytesToBase64 } from "../../../lib/ente/encoding";
import { loadSodium } from "../../../lib/ente/sodium";
import { api } from "../../../api/client/api";
import type { IntegrationAssetResponse } from "../../../api/generated/types.gen";
import { createAppQueryClient } from "../../../app/queryClient";
import { setTestViewportWidth } from "../../../test/viewport";
import { ImmichPickerDialog } from "./ImmichPickerDialog";

vi.mock("../../../api/client/api", () => ({
  api: { immichAssets: vi.fn() },
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 140,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        key: index,
        index,
        start: index * 140,
        size: 140,
      })),
    measure: () => {},
    measureElement: () => {},
  }),
}));

const asset = (id: string): IntegrationAssetResponse => ({
  id,
  type: "IMAGE",
  title: `${id}.jpg`,
  taken_at: "2026-08-01T10:00:00Z",
  thumb_url: `/thumb/${id}`,
  original_url: `/orig/${id}`,
});

function setup(
  props: Partial<React.ComponentProps<typeof ImmichPickerDialog>> = {},
) {
  const onOpenChange = vi.fn();
  const onPickDevice = vi.fn();
  const onPickImmich = vi.fn();
  const client = createAppQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <ImmichPickerDialog
        open
        onOpenChange={onOpenChange}
        connection="connected"
        importMode="link_only"
        onPickDevice={onPickDevice}
        onPickImmich={onPickImmich}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { onOpenChange, onPickDevice, onPickImmich };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.immichAssets).mockResolvedValue({
    assets: [asset("a"), asset("b")],
    page: 1,
    limit: 100,
    total: 2,
    has_more: false,
  });
});

describe("ImmichPickerDialog", () => {
  it("renders nothing while closed", () => {
    setup({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("browses Immich and confirms a selection", async () => {
    const { onPickImmich, onOpenChange } = setup();
    const tile = await screen.findByRole("checkbox", { name: "a.jpg" });
    await userEvent.click(tile);
    await userEvent.click(screen.getByRole("button", { name: "Add 1 item" }));
    expect(onPickImmich).toHaveBeenCalledWith([
      expect.objectContaining({ id: "a" }),
    ]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([
    ["dialog", 1440, "dialog-content"],
    ["bottom sheet", 390, "drawer-popup"],
  ])("uses the adaptive %s presentation", async (_name, width, slot) => {
    setTestViewportWidth(width);
    setup();
    expect((await screen.findByRole("dialog")).dataset.slot).toBe(slot);
  });

  it("keeps the selected assets when the adaptive primitive swaps", async () => {
    setTestViewportWidth(1440);
    setup();
    await userEvent.click(
      await screen.findByRole("checkbox", { name: "a.jpg" }),
    );

    act(() => setTestViewportWidth(390));

    expect(
      await screen.findByRole("button", { name: "Add 1 item" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("routes the device tab to the native picker", async () => {
    const { onPickDevice, onOpenChange } = setup();
    await userEvent.click(screen.getByRole("tab", { name: "This device" }));
    await userEvent.click(screen.getByRole("button", { name: "Choose files" }));
    expect(onPickDevice).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("explains link mode and copy mode", async () => {
    setup({ importMode: "copy" });
    expect(await screen.findByText(/copied into Journiv/i)).toBeTruthy();
  });

  it("defaults a disconnected picker to the device tab", async () => {
    setup({ connection: "disconnected" });
    expect(
      await screen.findByRole("button", { name: "Choose files" }),
    ).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(api.immichAssets).not.toHaveBeenCalled();
  });

  it("shows a reconnect prompt on the Immich tab when the key is stale", async () => {
    setup({ connection: "error" });
    await userEvent.click(screen.getByRole("tab", { name: "Immich" }));
    expect(await screen.findByText("Immich needs reconnecting")).toBeTruthy();
    expect(api.immichAssets).not.toHaveBeenCalled();
  });

  it("clears the selection when switching source tabs (no cross-tab no-op confirm)", async () => {
    const onPickEnte = vi.fn();
    setup({ ente: { onPick: onPickEnte } });
    await userEvent.click(
      await screen.findByRole("checkbox", { name: "a.jpg" }),
    );
    expect(
      await screen.findByRole("button", { name: "Add 1 item" }),
    ).toBeTruthy();

    await userEvent.click(screen.getByRole("tab", { name: "Ente" }));
    // The Ente tab starts empty: the Immich selection must not leak into it.
    expect(await screen.findByRole("button", { name: "Add" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onPickEnte).not.toHaveBeenCalled();
  });

  it("shows the Ente album selector in the Ente tab and switches albums", async () => {
    // Regression: the Immich dialog's Ente tab rendered the grid without
    // the album switcher the standalone Ente dialog has, pinning account
    // users to whichever album resolved first.
    const sodium = await loadSodium();
    const masterKey = new Uint8Array(32).map((_, i) => (i * 7 + 5) % 256);
    const collNonce = new Uint8Array(24).fill(9);
    const wrap = (seed: number) =>
      sodium.crypto_secretbox_easy(
        new Uint8Array(32).map((_, i) => (i * 13 + seed) % 256),
        collNonce,
        masterKey,
      );
    const diffRequests: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = input instanceof Request ? input.url : String(input);
        const url = new URL(raw, "https://journiv.example");
        if (url.pathname.endsWith("/account/collections")) {
          return new Response(
            JSON.stringify({
              collections: [
                {
                  id: 42,
                  name: "One",
                  encryptedKey: bytesToBase64(wrap(1)),
                  keyDecryptionNonce: bytesToBase64(collNonce),
                },
                {
                  id: 43,
                  name: "Two",
                  encryptedKey: bytesToBase64(wrap(2)),
                  keyDecryptionNonce: bytesToBase64(collNonce),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/account/collection-diff")) {
          diffRequests.push(url.searchParams.get("collectionID"));
          return new Response(JSON.stringify({ diff: [], hasMore: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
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

    setup({ ente: { onPick: vi.fn() } });
    await userEvent.click(screen.getByRole("tab", { name: "Ente" }));

    const select = (await screen.findByLabelText("Album")) as HTMLSelectElement;
    expect(select.value).toBe("42");
    // The photo-sort select sits beside it, defaulting to newest-first.
    const sortSelect = screen.getByLabelText("Sort") as HTMLSelectElement;
    expect(sortSelect.value).toBe("newest");
    await waitFor(() => expect(diffRequests).toContain("42"));

    await userEvent.selectOptions(select, "43");
    await waitFor(() => expect(select.value).toBe("43"));
    await waitFor(() => expect(diffRequests).toContain("43"));
  });

  it("defaults to filtering by the entry date and lets the user switch to all photos", async () => {
    setup({ date: "2026-08-10", dateTimezone: "America/New_York" });
    await screen.findByRole("checkbox", { name: "a.jpg" });
    expect(api.immichAssets).toHaveBeenCalledWith({
      page: 1,
      limit: 100,
      taken_after: "2026-08-10T04:00:00.000Z",
      taken_before: "2026-08-11T03:59:59.999Z",
    });

    await userEvent.click(screen.getByRole("checkbox", { name: "a.jpg" }));
    expect(screen.getByRole("button", { name: "Add 1 item" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "All photos" }));
    expect(api.immichAssets).toHaveBeenLastCalledWith({
      page: 1,
      limit: 100,
    });
    // Selection clears when changing filter scope so stale IDs cannot submit.
    expect(screen.getByRole("button", { name: "Add" })).toBeTruthy();
  });

  it("offers to browse all photos when the entry date has no Immich assets", async () => {
    vi.mocked(api.immichAssets)
      .mockResolvedValueOnce({
        assets: [],
        page: 1,
        limit: 100,
        total: 0,
        has_more: false,
      })
      .mockResolvedValueOnce({
        assets: [asset("all-1")],
        page: 1,
        limit: 100,
        total: 1,
        has_more: false,
      });

    setup({ date: "2026-08-10", dateTimezone: "UTC" });
    expect(
      await screen.findByText("No Immich photos from this day"),
    ).toBeTruthy();
    await userEvent.click(
      screen.getByRole("button", { name: "Browse all photos" }),
    );
    expect(
      await screen.findByRole("checkbox", { name: "all-1.jpg" }),
    ).toBeTruthy();
  });

  it("opens unfiltered when defaultToDate is false while still offering the date toggle", async () => {
    setup({
      date: "2026-08-10",
      dateTimezone: "America/New_York",
      defaultToDate: false,
    });
    await screen.findByRole("checkbox", { name: "a.jpg" });
    expect(api.immichAssets).toHaveBeenCalledWith({
      page: 1,
      limit: 100,
    });

    await userEvent.click(
      screen.getByRole("button", { name: /From Aug 10, 2026/ }),
    );
    expect(api.immichAssets).toHaveBeenLastCalledWith({
      page: 1,
      limit: 100,
      taken_after: "2026-08-10T04:00:00.000Z",
      taken_before: "2026-08-11T03:59:59.999Z",
    });
  });

  it("omits the date filter and queries all photos when the date range is unavailable", async () => {
    setup({
      date: "2011-12-30",
      dateTimezone: "Pacific/Apia",
      defaultToDate: true,
    });
    await screen.findByRole("checkbox", { name: "a.jpg" });
    expect(api.immichAssets).toHaveBeenCalledWith({
      page: 1,
      limit: 100,
    });
    expect(
      screen.queryByRole("group", { name: "Filter Immich photos" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /From / })).toBeNull();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetAccountStoresForTests();
});
