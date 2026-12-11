import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { EnteProxyClient } from "../../../lib/ente/api";
import { loadAlbumAssets, type EnteAlbumAsset } from "../../../lib/ente/album";
import { bytesToBase64 } from "../../../lib/ente/encoding";
import { storedAlbumKeys } from "../../../lib/ente/sessionKey";
import type { AssetGridSource } from "../../media/assetGrid.types";

/**
 * The Ente album data source for the editor picker.
 *
 * The album list comes from journiv's ciphertext proxy and is decrypted
 * locally with the key held in this tab (sessionStorage); thumbnails are
 * fetched as ciphertext and decrypted in a Web Worker, then exposed as
 * `blob:` URLs that are revoked when the picker closes.
 */
export function useEnteAssetSource(enabled: boolean): {
  source: AssetGridSource;
  resolve: (ids: string[]) => EnteAlbumAsset[];
  hasKey: boolean;
} {
  const stored = useMemo(() => storedAlbumKeys()[0] ?? null, []);
  const client = useMemo(() => new EnteProxyClient(), []);

  const query = useQuery({
    queryKey: ["ente", "album", stored?.token ?? "no-key"],
    queryFn: async () => {
      if (!stored) throw new Error("no album key in this tab");
      return loadAlbumAssets(client, stored.key);
    },
    enabled: enabled && stored !== null,
    staleTime: 30_000,
    retry: false,
  });

  const assets = useMemo(() => query.data?.assets ?? [], [query.data]);

  // Thumbnails: decrypt in a worker, one blob URL per asset id.
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const workerRef = useRef<Worker | null>(null);
  useEffect(() => {
    if (!enabled || !stored || assets.length === 0) {
      return;
    }
    const worker = new Worker(
      new URL("../../../lib/ente/enteWorker.ts", import.meta.url),
      {
        type: "module",
      },
    );
    workerRef.current = worker;
    let cancelled = false;
    const urls: string[] = [];
    const decryptOne = async (asset: EnteAlbumAsset): Promise<void> => {
      if (asset.thumbnailHeader.length === 0) return;
      const ciphertext = await client.previewBytes(asset.id);
      const plaintext = await new Promise<Uint8Array>((resolve, reject) => {
        const onMessage = (event: MessageEvent) => {
          if (event.data.id !== asset.id) return;
          worker.removeEventListener("message", onMessage);
          if (event.data.ok) resolve(event.data.bytes as Uint8Array);
          else reject(new Error(event.data.message));
        };
        worker.addEventListener("message", onMessage);
        worker.postMessage({
          id: asset.id,
          keyB64: bytesToBase64(stored.key),
          headerB64: bytesToBase64(asset.thumbnailHeader),
          ciphertextB64: bytesToBase64(ciphertext),
        });
      });
      if (cancelled) return;
      const url = URL.createObjectURL(
        new Blob([plaintext.buffer as ArrayBuffer]),
      );
      urls.push(url);
      setThumbUrls((prev) =>
        prev[asset.id] ? prev : { ...prev, [asset.id]: url },
      );
    };
    // Small concurrency: thumbnails are tiny, but hundreds of them at once
    // would jank the worker queue.
    void (async () => {
      const queue = [...assets];
      const workers = Array.from({ length: 4 }, async () => {
        while (!cancelled && queue.length > 0) {
          const asset = queue.shift();
          if (asset) await decryptOne(asset).catch(() => {});
        }
      });
      await Promise.all(workers);
    })();
    return () => {
      cancelled = true;
      worker.terminate();
      workerRef.current = null;
      for (const url of urls) URL.revokeObjectURL(url);
      setThumbUrls({});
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
        isError: query.isError,
        refetch: () => {
          void query.refetch();
        },
      }),
      empty: {
        title: "This album is empty",
        description: "Add photos in Ente, then reopen this picker.",
      },
      error: {
        title: "Couldn’t load the Ente album",
        description:
          stored === null
            ? "Link the album in Settings → Providers → Ente first — the key lives in this browser tab."
            : "The album couldn’t be read. Re-link it in Settings → Providers → Ente.",
        retryLabel: "Retry",
      },
    }),
    [items, query.isLoading, query.isError, query, stored],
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
