import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { EnteProxyClient } from "./api";
import { loadAlbumAssets, type EnteAlbumAsset } from "./album";
import { decryptThumbnailShared } from "./decryptService";
import {
  albumKeysRevision,
  albumKeysSnapshot,
  subscribeAlbumKeys,
} from "./sessionKey";

export type EntePreviewStatus =
  | "idle"
  | "locked"
  | "loading"
  | "ready"
  | "error";

/**
 * Decrypt one attached Ente asset's thumbnail for display in the moment
 * gallery. The media row carries only the museum file id
 * (`origin.external_id`); the per-file key comes from the linked album's
 * diff, unwrapped locally with the tab's collection key. Ciphertext is
 * fetched through journiv's proxy and decrypted on the SHARED worker
 * (decryptService); the result is a `blob:` URL revoked on change/unmount.
 * No key or plaintext ever leaves the tab.
 */
export function useEnteMediaPreview(fileId: string | null | undefined): {
  url: string | null;
  status: EntePreviewStatus;
} {
  // Reactive: a re-link in Settings (same tab) updates this without a remount.
  const keys = useSyncExternalStore(subscribeAlbumKeys, albumKeysSnapshot);
  const keyRevision = albumKeysRevision();
  const stored = keys[0] ?? null;
  const client = useMemo(() => new EnteProxyClient(), []);

  const albumQuery = useQuery({
    // The revision (never key bytes) makes a same-token key correction a new
    // query, so the album is refetched instead of serving the old error/data.
    queryKey: ["ente", "album", stored?.token ?? "no-key", keyRevision],
    queryFn: async () => {
      if (!stored) throw new Error("no album key in this tab");
      return loadAlbumAssets(client, stored.key);
    },
    enabled: stored !== null && fileId != null,
    staleTime: 30_000,
    retry: false,
  });

  const asset = useMemo<EnteAlbumAsset | undefined>(() => {
    if (fileId == null) return undefined;
    const wanted = Number(fileId);
    return albumQuery.data?.assets.find((a) => a.id === wanted);
  }, [albumQuery.data, fileId]);

  const [state, setState] = useState<{
    url: string | null;
    status: EntePreviewStatus;
  }>({
    url: null,
    status: fileId == null ? "idle" : stored ? "loading" : "locked",
  });

  useEffect(() => {
    if (fileId == null) {
      setState({ url: null, status: "idle" });
      return;
    }
    if (!stored) {
      setState({ url: null, status: "locked" });
      return;
    }
    if (!asset) {
      if (albumQuery.isError || !albumQuery.isLoading) {
        // Album loaded but the id is not in it (e.g. removed from the
        // album), or the album itself failed.
        setState({ url: null, status: "error" });
      }
      return;
    }
    if (asset.thumbnailHeader.length === 0) {
      setState({ url: null, status: "error" });
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setState({ url: null, status: "loading" });
    void decryptThumbnailShared(client, asset)
      .then((plaintext) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(
          new Blob([plaintext.buffer as ArrayBuffer]),
        );
        setState({ url: objectUrl, status: "ready" });
      })
      .catch(() => {
        if (!cancelled) setState({ url: null, status: "error" });
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // asset.key is a non-enumerable property, so it is not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId, stored, asset, client, albumQuery.isLoading, albumQuery.isError]);

  return state;
}
