import type { EnteProxyClient, EnteRemoteFile } from "./api";
import {
  type EncryptedBlob,
  openEncryptedStream,
  openSecretStream,
  unwrapFileKey,
} from "./crypto";
import { base64ToBytes } from "./encoding";
import { defineSecret } from "./secrets";

/** Ente's `FileType`: 0 image, 1 video, 2 live photo. */
export const FILE_TYPE = { image: 0, video: 1, livePhoto: 2 } as const;

export interface EnteAlbumAsset {
  id: number;
  title: string;
  fileType: number;
  /** Capture time, epoch ms. Ente stores microseconds. */
  createdAtMs: number | undefined;
  size: number | undefined;
  /** Diff timestamp of this row, echoed back as the next page's `sinceTime`. */
  updationTime: number | undefined;
  /** Secretstream header of the encrypted thumbnail (from the diff). */
  thumbnailHeader: Uint8Array;
  /**
   * Secretstream header of the encrypted FILE CONTENT (file.decryptionHeader)
   * — phase 2b's full-file decrypt uses it with the per-file key over
   * download/{id}. Empty when the row carries none.
   */
  contentHeader: Uint8Array;
  /**
   * The file key. Non-enumerable: never serialized, never sent, never logged.
   * This is the line that keeps custody client-side.
   */
  key: Uint8Array;
  encryptedMetadata: EncryptedBlob;
}

export interface LoadAlbumResult {
  assets: EnteAlbumAsset[];
  /** Rows that could not be unwrapped or decoded; see the error policy below. */
  skipped: number;
}

interface FileMetadataJson {
  title?: unknown;
  fileType?: unknown;
  creationTime?: unknown;
  modificationTime?: unknown;
}

/**
 * List every asset of the linked album, unwrapping each file key and
 * decrypting its metadata.
 *
 * Policy: a single bad row never blanks the album — it is counted in
 * `skipped`. But if *every* row fails, the collection key is almost certainly
 * wrong, and returning a successful empty album would hide that, so this
 * throws instead.
 */
export async function loadAlbumAssets(
  client: EnteProxyClient,
  collectionKey: Uint8Array,
  /** Defaults to the share-link diff; account mode passes its own page fetcher. */
  fetchPage: (
    sinceTime: number,
  ) => Promise<{ files: EnteRemoteFile[]; hasMore: boolean }> = (since) =>
    client.diff(since),
): Promise<LoadAlbumResult> {
  // Assets are keyed by file id so a later diff row (including a deletion)
  // replaces the earlier one, exactly like Ente's own client.
  const byId = new Map<number, EnteAlbumAsset>();
  let skipped = 0;
  // Live candidates across the WHOLE diff: a live row that a later tombstone
  // deletes must not count for the wrong-key guard, so track ids, not a
  // boolean — an album whose every photo was removed is a normal state.
  const liveCandidates = new Set<number>();
  let sinceTime = 0;

  // Museum pages the diff (~2500 rows per page). The cursor advances by the
  // greatest updationTime of EVERY row — deleted rows included, since museum
  // reports deletions through the diff with their own timestamps — before
  // any deletion filtering, or a deleted-only page would stall pagination.
  for (;;) {
    const page = await fetchPage(sinceTime);
    let maxUpdationTime = sinceTime;
    for (const file of page.files) {
      if (!Number.isFinite(file.id)) {
        continue;
      }
      if (
        file.updationTime !== undefined &&
        file.updationTime > maxUpdationTime
      ) {
        maxUpdationTime = file.updationTime;
      }
      if (file.isDeleted) {
        byId.delete(file.id);
        liveCandidates.delete(file.id);
        continue;
      }
      liveCandidates.add(file.id);
      try {
        if (!file.encryptedKey || !file.keyDecryptionNonce) {
          throw new Error("row has no wrapped key");
        }
        const key = await unwrapFileKey(
          {
            encryptedKey: file.encryptedKey,
            keyDecryptionNonce: file.keyDecryptionNonce,
          },
          collectionKey,
        );
        const encryptedMetadata: EncryptedBlob | undefined =
          file.metadata?.encryptedData && file.metadata?.decryptionHeader
            ? {
                encryptedData: file.metadata.encryptedData,
                decryptionHeader: file.metadata.decryptionHeader,
              }
            : undefined;

        let title = `photo ${file.id}`;
        let fileType: number = FILE_TYPE.image;
        let createdAtMs: number | undefined;
        if (encryptedMetadata) {
          // Metadata is a nicety: a row whose metadata cannot be decrypted
          // still yields a usable asset with fallback fields, it is not
          // skipped — only a bad wrapped key skips a row.
          try {
            const json = JSON.parse(
              new TextDecoder().decode(
                await openSecretStream(encryptedMetadata, key),
              ),
            ) as FileMetadataJson;
            if (typeof json.title === "string" && json.title.length > 0) {
              title = json.title;
            }
            if (typeof json.fileType === "number") {
              fileType = json.fileType;
            }
            const micros =
              typeof json.creationTime === "number"
                ? json.creationTime
                : typeof json.modificationTime === "number"
                  ? json.modificationTime
                  : undefined;
            if (micros !== undefined) {
              createdAtMs = Math.round(micros / 1000);
            }
          } catch {
            // Fall through with the defaults above.
          }
        }

        byId.set(
          file.id,
          defineSecret(
            {
              id: file.id,
              title,
              fileType,
              createdAtMs,
              size: file.info?.fileSize,
              updationTime: file.updationTime,
              thumbnailHeader: file.thumbnail?.decryptionHeader
                ? base64ToBytes(file.thumbnail.decryptionHeader)
                : new Uint8Array(0),
              contentHeader: file.file?.decryptionHeader
                ? base64ToBytes(file.file.decryptionHeader)
                : new Uint8Array(0),
              encryptedMetadata: encryptedMetadata ?? {
                encryptedData: "",
                decryptionHeader: "",
              },
            },
            "key",
            key,
          ),
        );
      } catch {
        // One corrupt or undecryptable row must not hide the others.
        skipped++;
      }
    }
    if (!page.hasMore) {
      break;
    }
    if (maxUpdationTime <= sinceTime) {
      // hasMore but no cursor progress means the upstream is misbehaving;
      // looping would never terminate and silently returning a partial album
      // would look like success.
      throw new Error("ente diff pagination made no progress");
    }
    sinceTime = maxUpdationTime;
  }

  const assets = [...byId.values()];
  if (liveCandidates.size > 0 && assets.length === 0) {
    throw new Error(
      "no asset in this album could be decrypted — the key in the link fragment is probably wrong",
    );
  }
  return { assets, skipped };
}

/** Fetch and decrypt one asset's thumbnail. Returns raw image bytes. */
export async function decryptAssetThumbnail(
  client: EnteProxyClient,
  asset: EnteAlbumAsset,
): Promise<Uint8Array> {
  if (asset.thumbnailHeader.length === 0) {
    throw new Error(`asset ${asset.id} has no thumbnail`);
  }
  const ciphertext = await client.previewBytes(asset.id);
  return openEncryptedStream(asset.thumbnailHeader, ciphertext, asset.key);
}
