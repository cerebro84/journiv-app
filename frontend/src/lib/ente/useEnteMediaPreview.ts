import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { EnteProxyClient } from "./api";
import { loadAlbumAssets, type EnteAlbumAsset } from "./album";
import { bytesToBase64 } from "./encoding";
import { storedAlbumKeys } from "./sessionKey";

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
 * fetched through journiv's proxy and decrypted in a Web Worker; the result
 * is a `blob:` URL revoked on change/unmount. No key or plaintext ever
 * leaves the tab.
 */
export function useEnteMediaPreview(fileId: string | null | undefined): {
  url: string | null;
  status: EntePreviewStatus;
} {
  // One album per tab (re-link replaces the key set), so the first stored
  // key is the linked album's.
  const stored = useMemo(() => storedAlbumKeys()[0] ?? null, []);
  const client = useMemo(() => new EnteProxyClient(), []);

  const albumQuery = useQuery({
    queryKey: ["ente", "album", stored?.token ?? "no-key"],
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
      if (albumQuery.isError) {
        setState({ url: null, status: "error" });
      } else if (!albumQuery.isLoading) {
        // Album loaded but the id is not in it (e.g. removed from the album).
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
    const worker = new Worker(new URL("./enteWorker.ts", import.meta.url), {
      type: "module",
    });
    void (async () => {
      try {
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
            keyB64: bytesToBase64(asset.key),
            headerB64: bytesToBase64(asset.thumbnailHeader),
            ciphertextB64: bytesToBase64(ciphertext),
          });
        });
        if (cancelled) return;
        objectUrl = URL.createObjectURL(
          new Blob([plaintext.buffer as ArrayBuffer]),
        );
        setState({ url: objectUrl, status: "ready" });
      } catch {
        if (!cancelled) setState({ url: null, status: "error" });
      }
    })();
    return () => {
      cancelled = true;
      worker.terminate();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // asset.key is a non-enumerable property, so it is not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId, stored, asset, client, albumQuery.isLoading, albumQuery.isError]);

  return state;
}
