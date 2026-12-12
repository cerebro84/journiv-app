import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  accountSnapshot,
  loadAccountAssetIndex,
  subscribeAccount,
  type AccountSession,
} from "./account";
import { EnteProxyClient } from "./api";
import { loadAlbumAssets, type EnteAlbumAsset } from "./album";
import {
  decryptFileShared,
  decryptThumbnailShared,
  type DecryptMode,
} from "./decryptService";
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
 * diff (share-link mode) or the signed-in account's asset index (account
 * mode), unwrapped locally. Ciphertext is fetched through journiv's proxy —
 * share-link or account endpoint, per the mode — and decrypted on the
 * SHARED worker (decryptService); the result is a `blob:` URL revoked on
 * change/unmount. No key or plaintext ever leaves the tab.
 */
export function useEnteMediaPreview(fileId: string | null | undefined): {
  url: string | null;
  status: EntePreviewStatus;
  /** The resolved asset (key non-enumerable) — the full-file opener needs it. */
  asset: EnteAlbumAsset | undefined;
} {
  // Reactive: a re-link in Settings (same tab) updates this without a remount.
  const keys = useSyncExternalStore(subscribeAlbumKeys, albumKeysSnapshot);
  const keyRevision = albumKeysRevision();
  const account = useSyncExternalStore(subscribeAccount, accountSnapshot);
  const stored = keys[0] ?? null;
  const client = useMemo(() => new EnteProxyClient(), []);

  const indexQuery = useQuery({
    queryKey: ["ente", "account-index", account?.token ?? "no-account"],
    queryFn: () => loadAccountAssetIndex(client, account as AccountSession),
    enabled: account !== null && fileId != null,
    staleTime: 60_000,
    retry: false,
  });

  const albumQuery = useQuery({
    // The revision (never key bytes) makes a same-token key correction a new
    // query, so the album is refetched instead of serving the old error/data.
    queryKey: ["ente", "album", stored?.token ?? "no-key", keyRevision],
    queryFn: async () => {
      if (!stored) throw new Error("no album key in this tab");
      return loadAlbumAssets(client, stored.key);
    },
    enabled: account === null && stored !== null && fileId != null,
    staleTime: 30_000,
    retry: false,
  });

  const asset = useMemo<EnteAlbumAsset | undefined>(() => {
    if (fileId == null) return undefined;
    const wanted = Number(fileId);
    if (account !== null) return indexQuery.data?.get(wanted);
    return albumQuery.data?.assets.find((a) => a.id === wanted);
  }, [account, indexQuery.data, albumQuery.data, fileId]);

  const assetQuery = account !== null ? indexQuery : albumQuery;

  const [state, setState] = useState<{
    url: string | null;
    status: EntePreviewStatus;
  }>({
    url: null,
    status: fileId == null ? "idle" : stored || account ? "loading" : "locked",
  });

  useEffect(() => {
    if (fileId == null) {
      setState({ url: null, status: "idle" });
      return;
    }
    if (!stored && !account) {
      setState({ url: null, status: "locked" });
      return;
    }
    if (!asset) {
      if (assetQuery.isError || !assetQuery.isLoading) {
        // Source loaded but the id is not in it (e.g. removed from the
        // album), or the source itself failed.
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
    void decryptThumbnailShared(client, asset, {
      accountToken: account?.token,
    })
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
  }, [
    fileId,
    stored,
    account,
    asset,
    client,
    assetQuery.isLoading,
    assetQuery.isError,
  ]);

  return { url: state.url, status: state.status, asset };
}

// --- Full-file decrypt (phase 2b's viewer input) ---------------------------

// One blob URL per decrypted original, for the tab's lifetime. The plaintext
// bytes already sit in the shared worker's file cache; the blob URL adds the
// browser-side handle the <img>/<video> needs. Revoking on close would
// force a re-decrypt of multi-megabyte files on every open.
const fullBlobUrls = new Map<number, string>();

/**
 * Decrypt (or reuse) an asset's ORIGINAL and return a `blob:` URL for it.
 * Heavy: multi-megabyte ciphertext through the proxy + worker — call on
 * user intent (a click to open full screen), never speculatively.
 */
export async function openEnteFullFile(
  client: EnteProxyClient,
  asset: EnteAlbumAsset,
  mode?: DecryptMode,
): Promise<string> {
  const cached = fullBlobUrls.get(asset.id);
  if (cached) return cached;
  const bytes = await decryptFileShared(client, asset, mode);
  const url = URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer]));
  fullBlobUrls.set(asset.id, url);
  return url;
}
