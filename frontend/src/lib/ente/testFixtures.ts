import { bytesToBase64 } from "./encoding";
import { loadSodium, sodiumBytes, type Sodium } from "./sodium";

/**
 * Builds synthetic Ente payloads with libsodium's *encrypt* side, so tests can
 * exercise the decrypt path without real photos and without any Ente code.
 *
 * The shapes mirror the museum's wire format: a secretbox-wrapped file key, a
 * secretstream metadata blob, a secretstream thumbnail.
 */

export interface SyntheticAlbumFile {
  id: number;
  fileKey: Uint8Array;
  encryptedKey: string;
  keyDecryptionNonce: string;
  metadata: { encryptedData: string; decryptionHeader: string };
  thumbnail: { decryptionHeader: string };
  thumbnailCiphertext: Uint8Array;
  /** The encrypted ORIGINAL and its header (phase 2b's full-file path). */
  file: { decryptionHeader: string };
  fileCiphertext: Uint8Array;
  filePlaintext: Uint8Array;
  metadataPlaintext: string;
  thumbnailPlaintext: Uint8Array;
  updationTime: number;
  isDeleted: boolean;
}

export interface SyntheticAlbum {
  collectionKey: Uint8Array;
  files: SyntheticAlbumFile[];
}

/** Encrypt one blob as a single FINAL secretstream message. */
async function encryptBlob(
  s: Sodium,
  plaintext: Uint8Array,
  key: Uint8Array,
): Promise<{
  encryptedData: string;
  decryptionHeader: string;
  ciphertext: Uint8Array;
}> {
  const { state, header } = s.crypto_secretstream_xchacha20poly1305_init_push(
    await sodiumBytes(key),
  );
  const ciphertext = s.crypto_secretstream_xchacha20poly1305_push(
    state,
    await sodiumBytes(plaintext),
    null,
    s.crypto_secretstream_xchacha20poly1305_TAG_FINAL,
  );
  return {
    encryptedData: bytesToBase64(ciphertext),
    decryptionHeader: bytesToBase64(header),
    ciphertext,
  };
}

export async function makeSyntheticAlbum(
  fileSpecs: Array<{
    id: number;
    title: string;
    fileType: number;
    creationTimeMicros: number;
    thumbnailPlaintext: Uint8Array;
    updationTime?: number;
    isDeleted?: boolean;
  }>,
  collectionKey?: Uint8Array,
): Promise<SyntheticAlbum> {
  const s = await loadSodium();
  const key = collectionKey ?? s.crypto_secretbox_keygen();
  const files: SyntheticAlbumFile[] = [];
  for (const spec of fileSpecs) {
    const fileKey = s.crypto_secretbox_keygen();
    const keyNonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
    const encryptedKey = s.crypto_secretbox_easy(
      await sodiumBytes(fileKey),
      await sodiumBytes(keyNonce),
      await sodiumBytes(key),
    );

    const metadataPlaintext = JSON.stringify({
      title: spec.title,
      fileType: spec.fileType,
      creationTime: spec.creationTimeMicros,
      modificationTime: spec.creationTimeMicros,
    });
    const metadata = await encryptBlob(
      s,
      new TextEncoder().encode(metadataPlaintext),
      fileKey,
    );
    const thumbnail = await encryptBlob(s, spec.thumbnailPlaintext, fileKey);
    // The "original": phase 2b re-encrypts the thumbnail plaintext as the
    // file content — the tests' downloads are small stand-ins for originals.
    const file = await encryptBlob(s, spec.thumbnailPlaintext, fileKey);

    files.push({
      id: spec.id,
      fileKey,
      encryptedKey: bytesToBase64(encryptedKey),
      keyDecryptionNonce: bytesToBase64(keyNonce),
      metadata: {
        encryptedData: metadata.encryptedData,
        decryptionHeader: metadata.decryptionHeader,
      },
      thumbnail: { decryptionHeader: thumbnail.decryptionHeader },
      thumbnailCiphertext: thumbnail.ciphertext,
      file: { decryptionHeader: file.decryptionHeader },
      fileCiphertext: file.ciphertext,
      filePlaintext: spec.thumbnailPlaintext,
      metadataPlaintext,
      thumbnailPlaintext: spec.thumbnailPlaintext,
      updationTime: spec.updationTime ?? spec.id,
      isDeleted: spec.isDeleted ?? false,
    });
  }
  return { collectionKey: key, files };
}
