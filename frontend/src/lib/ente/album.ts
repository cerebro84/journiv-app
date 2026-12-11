import type { EnteClient, EnteRemoteFile } from "./api";
import {
  type EncryptedBlob,
  openEncryptedStream,
  openSecretStream,
  unwrapFileKey,
} from "./crypto";
import { base64ToBytes } from "./encoding";

/** Ente's `FileType`: 0 image, 1 video, 2 live photo. */
export const FILE_TYPE = { image: 0, video: 1, livePhoto: 2 } as const;

export interface EnteAlbumAsset {
  id: number;
  title: string;
  fileType: number;
  /** Capture time, epoch ms. Ente stores microseconds. */
  createdAtMs: number | undefined;
  size: number | undefined;
  /** Secretstream header of the encrypted thumbnail (from the diff). */
  thumbnailHeader: Uint8Array;
  /**
   * The file key. In memory only — never serialize it, never send it, never
   * log it. This is the line that keeps custody client-side.
   */
  key: Uint8Array;
  encryptedMetadata: EncryptedBlob;
}

interface FileMetadataJson {
  title?: unknown;
  fileType?: unknown;
  creationTime?: unknown;
  modificationTime?: unknown;
}

function asRemoteFileOrNull(file: EnteRemoteFile): EnteRemoteFile | null {
  return Number.isFinite(file.id) ? file : null;
}

/**
 * List an album's assets, unwrapping each file key and decrypting its
 * metadata. A file whose key or metadata cannot be read is still listed, with
 * defaults, so one bad row cannot blank the album.
 */
export async function loadAlbumAssets(
  client: EnteClient,
  collectionKey: Uint8Array,
): Promise<EnteAlbumAsset[]> {
  const { files } = await client.diff(0);
  const assets: EnteAlbumAsset[] = [];
  for (const raw of files) {
    const file = asRemoteFileOrNull(raw);
    if (!file || file.isDeleted) {
      continue;
    }
    if (!file.encryptedKey || !file.keyDecryptionNonce) {
      continue;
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
        // Undecryptable metadata must not hide the asset.
      }
    }

    assets.push({
      id: file.id,
      title,
      fileType,
      createdAtMs,
      size: file.info?.fileSize,
      thumbnailHeader: file.thumbnail?.decryptionHeader
        ? base64ToBytes(file.thumbnail.decryptionHeader)
        : new Uint8Array(0),
      key,
      encryptedMetadata: encryptedMetadata ?? {
        encryptedData: "",
        decryptionHeader: "",
      },
    });
  }
  return assets;
}

/** Fetch and decrypt one asset's thumbnail. Returns raw image bytes. */
export async function decryptAssetThumbnail(
  client: EnteClient,
  asset: EnteAlbumAsset,
): Promise<Uint8Array> {
  if (asset.thumbnailHeader.length === 0) {
    throw new Error(`asset ${asset.id} has no thumbnail`);
  }
  const ciphertext = await client.thumbnailBytes(asset.id);
  return openEncryptedStream(asset.thumbnailHeader, ciphertext, asset.key);
}
