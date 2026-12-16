import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { EnteProxyClient } from "../../../lib/ente/api";
import {
  accountSnapshot,
  loadAccountAlbums,
  subscribeAccount,
  type AccountAlbum,
  type AccountSession,
} from "../../../lib/ente/account";
import { loadAlbumAssets, type EnteAlbumAsset } from "../../../lib/ente/album";
import { decryptThumbnailShared } from "../../../lib/ente/decryptService";
import {
  albumKeysRevision,
  albumKeysSnapshot,
  subscribeAlbumKeys,
} from "../../../lib/ente/sessionKey";
import type { AssetGridSource } from "../../media/assetGrid.types";

/**
 * The Ente album data source for the editor picker.
 *
 * Two modes, one grid:
 * - Account mode (phase 2a): the browser holds a signed-in Ente account;
 *   the picker lists every OWNED album (keys unwrapped client-side under
 *   the master key) and diffs the selected one through the account proxy.
 * - Share-link mode (phase 1): one linked album, key from sessionStorage.
 *
 * Thumbnails are fetched as ciphertext and decrypted on the SHARED worker
 * (decryptService), exposed as `blob:` URLs that are revoked when the
 * picker closes. Keys never leave this tab (docs/ente-integration.md).
 */
/** Photo ordering for the picker grid. Default: newest capture first. */
export type EntePhotoSort = "newest" | "oldest" | "name";

export function useEnteAssetSource(enabled: boolean): {
  source: AssetGridSource;
  resolve: (ids: string[]) => EnteAlbumAsset[];
  hasKey: boolean;
  /** Account mode's album selector; empty in share-link mode. */
  albums: Array<{ id: string; name: string }>;
  selectedAlbumId: string | null;
  onAlbumChange: (id: string) => void;
  photoSort: EntePhotoSort;
  onPhotoSortChange: (sort: EntePhotoSort) => void;
} {
  const keys = useSyncExternalStore(subscribeAlbumKeys, albumKeysSnapshot);
  const keyRevision = albumKeysRevision();
  const account = useSyncExternalStore(subscribeAccount, accountSnapshot);
  const stored = !account && enabled ? (keys[0] ?? null) : null;
  const client = useMemo(() => new EnteProxyClient(), []);

  // --- Account mode: album list, then the selected album's diff ----------
  const [selectedAlbumId, setSelectedAlbumId] = useState<string | null>(null);

  const albumsQuery = useQuery({
    queryKey: ["ente", "account-albums", account?.token ?? "no-account"],
    queryFn: () => loadAccountAlbums(client, account as AccountSession),
    // Gated on the picker being open, like every other fetch here — a
    // signed-in account must not poll the proxy from a closed picker.
    enabled: Boolean(account) && enabled,
    staleTime: 30_000,
    retry: false,
  });
  const albums: AccountAlbum[] = useMemo(
    () => albumsQuery.data ?? [],
    [albumsQuery.data],
  );
  const activeAlbum = useMemo(
    () =>
      albums.find((album) => album.id === selectedAlbumId) ?? albums[0] ?? null,
    [albums, selectedAlbumId],
  );

  const shareLinkQuery = useQuery({
    // The revision (never key bytes) makes a same-token key correction a new
    // query, so the album is refetched instead of serving the old error/data.
    queryKey: ["ente", "album", stored?.token ?? "no-key", keyRevision],
    queryFn: async () => {
      if (!stored) throw new Error("no album key in this tab");
      return loadAlbumAssets(client, stored.key);
    },
    enabled: !account && enabled && stored !== null,
    staleTime: 30_000,
    retry: false,
  });

  const accountDiffQuery = useQuery({
    queryKey: [
      "ente",
      "account-diff",
      account?.token ?? "no-account",
      activeAlbum?.id ?? "no-album",
    ],
    queryFn: async () => {
      if (!account || !activeAlbum) {
        throw new Error("no signed-in account or album");
      }
      return loadAlbumAssets(client, activeAlbum.key, (sinceTime) =>
        client.accountCollectionDiff(account.token, activeAlbum.id, sinceTime),
      );
    },
    enabled: Boolean(account) && enabled && activeAlbum !== null,
    staleTime: 30_000,
    retry: false,
  });

  const query = account ? accountDiffQuery : shareLinkQuery;
  const assets = useMemo(() => query.data?.assets ?? [], [query.data]);

  // Photo ordering: newest capture first by default (museum diff order is
  // updation order — oldest first — which buries recent shots at the end
  // of a large album). Missing capture times sort as epoch, i.e. last in
  // newest-first. resolve() follows this order too, so an attach lands in
  // the order the user saw on screen.
  const [photoSort, setPhotoSort] = useState<EntePhotoSort>("newest");
  const sortedAssets = useMemo(() => {
    const sorted = [...assets];
    switch (photoSort) {
      case "oldest":
        sorted.sort((a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0));
        break;
      case "name":
        sorted.sort((a, b) => a.title.localeCompare(b.title));
        break;
      default:
        sorted.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
    }
    return sorted;
  }, [assets, photoSort]);

  // Thumbnails: shared worker, one blob URL per asset id. Each asset's
  // thumbnail is encrypted with the PER-FILE key (asset.key), never the
  // collection key.
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [thumbAllFailed, setThumbAllFailed] = useState(false);
  useEffect(() => {
    const hasSource = account ? activeAlbum !== null : stored !== null;
    if (!enabled || !hasSource || sortedAssets.length === 0) {
      return;
    }
    let cancelled = false;
    const urls: string[] = [];
    let attempted = 0;
    let failed = 0;
    const decryptOne = async (asset: EnteAlbumAsset): Promise<void> => {
      // A closed picker must not schedule new work: the decrypt queue is
      // shared with gallery tiles, and stale FIFO entries would push theirs
      // back.
      if (cancelled) return;
      if (asset.thumbnailHeader.length === 0) return;
      attempted++;
      try {
        const plaintext = await decryptThumbnailShared(
          client,
          asset,
          // Account mode must route byte fetches through the account proxy
          // (browser token); without the mode the decrypt falls back to the
          // share-link preview endpoint, which needs a server-held album
          // token account-mode users never create — every thumbnail failed.
          account ? { accountToken: account.token } : undefined,
        );
        if (cancelled) return;
        const url = URL.createObjectURL(
          new Blob([plaintext.buffer as ArrayBuffer]),
        );
        urls.push(url);
        setThumbUrls((prev) =>
          prev[asset.id] ? prev : { ...prev, [asset.id]: url },
        );
      } catch {
        // One bad thumbnail must not blank the grid — but if EVERY thumbnail
        // fails, something systemic is wrong (wrong album key after a
        // re-link, proxy down) and the picker must say so.
        failed++;
      }
    };
    void (async () => {
      // Waves, not one eager Promise.all over the whole album: between waves
      // a closed picker stops scheduling, so closing early leaves at most
      // one wave in flight instead of the entire album queued.
      const WAVE = 4;
      for (let i = 0; i < sortedAssets.length && !cancelled; i += WAVE) {
        await Promise.all(
          sortedAssets.slice(i, i + WAVE).map((asset) => decryptOne(asset)),
        );
      }
      if (!cancelled && attempted > 0 && failed === attempted) {
        setThumbAllFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      for (const url of urls) URL.revokeObjectURL(url);
      setThumbUrls({});
      setThumbAllFailed(false);
    };
  }, [enabled, stored, account, activeAlbum, sortedAssets, client]);

  const items = useMemo(
    () =>
      sortedAssets.map((asset) => ({
        id: String(asset.id),
        thumbUrl: thumbUrls[asset.id] ?? "",
        label: asset.title,
        badge: asset.fileType === 1 ? ("video" as const) : null,
        durationSec: null,
      })),
    [sortedAssets, thumbUrls],
  );

  const source = useMemo<AssetGridSource>(
    () => ({
      useItems: () => ({
        items,
        isLoading: query.isLoading,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: () => {},
        isError: query.isError || thumbAllFailed || albumsQuery.isError,
        refetch: () => {
          void albumsQuery.refetch();
          void query.refetch();
        },
      }),
      empty: {
        title: "This album is empty",
        description: "Add photos in Ente, then reopen this picker.",
      },
      error: {
        title: thumbAllFailed
          ? "Couldn’t decrypt the thumbnails"
          : "Couldn’t load the Ente album",
        description:
          account !== null
            ? thumbAllFailed
              ? "Every thumbnail failed to decrypt — your Ente sign-in in this tab may have expired. Sign in again in Settings → Providers → Ente."
              : "The album couldn’t be read. Sign in again in Settings → Providers → Ente, then retry."
            : stored === null
              ? "Link the album in Settings → Providers → Ente first — the key lives in this browser tab."
              : thumbAllFailed
                ? "Every thumbnail failed to decrypt — the key in this tab probably belongs to a different album. Re-link in Settings → Providers → Ente."
                : "The album couldn’t be read. Re-link it in Settings → Providers → Ente.",
        retryLabel: "Retry",
      },
      // An albums-list failure must not fall through to a silently empty
      // grid: surface it through the same error state.
      ...(albumsQuery.isError && !thumbAllFailed
        ? {
            error: {
              title: "Couldn’t load your Ente albums",
              description:
                "The album list couldn’t be read through the proxy. Check the connection, then retry.",
              retryLabel: "Retry",
            },
          }
        : {}),
    }),
    [
      items,
      query.isLoading,
      query.isError,
      query,
      account,
      stored,
      thumbAllFailed,
      albumsQuery.isError,
      albumsQuery,
    ],
  );

  const resolve = useMemo(
    () => (ids: string[]) => {
      const wanted = new Set(ids);
      return sortedAssets.filter((asset) => wanted.has(String(asset.id)));
    },
    [sortedAssets],
  );

  const hasKey = account !== null || stored !== null;
  return {
    source,
    resolve,
    hasKey,
    albums: account ? albums.map(({ id, name }) => ({ id, name })) : [],
    selectedAlbumId: activeAlbum?.id ?? null,
    onAlbumChange: setSelectedAlbumId,
    photoSort,
    onPhotoSortChange: setPhotoSort,
  };
}
