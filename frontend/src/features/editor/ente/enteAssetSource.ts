import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { EnteProxyClient } from "../../../lib/ente/api";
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
 * The album list comes from journiv's ciphertext proxy and is decrypted
 * locally with the key held in this tab (sessionStorage, reactive via
 * subscribeAlbumKeys so a re-link is observed without remount); thumbnails
 * are fetched as ciphertext and decrypted on the SHARED worker
 * (decryptService), exposed as `blob:` URLs that are revoked when the
 * picker closes.
 */
export function useEnteAssetSource(enabled: boolean): {
  source: AssetGridSource;
  resolve: (ids: string[]) => EnteAlbumAsset[];
  hasKey: boolean;
} {
  const keys = useSyncExternalStore(subscribeAlbumKeys, albumKeysSnapshot);
  const keyRevision = albumKeysRevision();
  const stored = enabled ? (keys[0] ?? null) : null;
  const client = useMemo(() => new EnteProxyClient(), []);

  const query = useQuery({
    // The revision (never key bytes) makes a same-token key correction a new
    // query, so the album is refetched instead of serving the old error/data.
    queryKey: ["ente", "album", stored?.token ?? "no-key", keyRevision],
    queryFn: async () => {
      if (!stored) throw new Error("no album key in this tab");
      return loadAlbumAssets(client, stored.key);
    },
    enabled: enabled && stored !== null,
    staleTime: 30_000,
    retry: false,
  });

  const assets = useMemo(() => query.data?.assets ?? [], [query.data]);

  // Thumbnails: shared worker, one blob URL per asset id. Each asset's
  // thumbnail is encrypted with the PER-FILE key (asset.key), never the
  // collection key.
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [thumbAllFailed, setThumbAllFailed] = useState(false);
  useEffect(() => {
    if (!enabled || !stored || assets.length === 0) {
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
        const plaintext = await decryptThumbnailShared(client, asset);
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
      for (let i = 0; i < assets.length && !cancelled; i += WAVE) {
        await Promise.all(
          assets.slice(i, i + WAVE).map((asset) => decryptOne(asset)),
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
  }, [enabled, stored, assets, client]);

  const items = useMemo(
    () =>
      assets.map((asset) => ({
        id: String(asset.id),
        thumbUrl: thumbUrls[asset.id] ?? "",
        label: asset.title,
        badge: asset.fileType === 1 ? ("video" as const) : null,
        durationSec: null,
      })),
    [assets, thumbUrls],
  );

  const source = useMemo<AssetGridSource>(
    () => ({
      useItems: () => ({
        items,
        isLoading: query.isLoading,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: () => {},
        isError: query.isError || thumbAllFailed,
        refetch: () => {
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
          stored === null
            ? "Link the album in Settings → Providers → Ente first — the key lives in this browser tab."
            : thumbAllFailed
              ? "Every thumbnail failed to decrypt — the key in this tab probably belongs to a different album. Re-link in Settings → Providers → Ente."
              : "The album couldn’t be read. Re-link it in Settings → Providers → Ente.",
        retryLabel: "Retry",
      },
    }),
    [items, query.isLoading, query.isError, query, stored, thumbAllFailed],
  );

  const resolve = useMemo(
    () => (ids: string[]) => {
      const wanted = new Set(ids);
      return assets.filter((asset) => wanted.has(String(asset.id)));
    },
    [assets],
  );

  return { source, resolve, hasKey: stored !== null };
}
