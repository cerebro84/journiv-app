import { describe, expect, it } from "vitest";
import {
  openEncryptedStream,
  openSecretBox,
  openSecretStream,
  unwrapFileKey,
} from "./crypto";
import { base64ToBytes, bytesToBase64 } from "./encoding";
import { loadSodium, sodiumBytes } from "./sodium";
import { makeSyntheticAlbum } from "./testFixtures";

describe("ente crypto", () => {
  it("opens a secretbox produced by libsodium", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretbox_keygen();
    const nonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
    const plaintext = await sodiumBytes(new TextEncoder().encode("album name"));
    const ciphertext = s.crypto_secretbox_easy(plaintext, nonce, key);
    const out = await openSecretBox(
      { encryptedData: bytesToBase64(ciphertext), nonce: bytesToBase64(nonce) },
      key,
    );
    expect(new TextDecoder().decode(out)).toBe("album name");
  });

  it("rejects a secretbox opened with the wrong key", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretbox_keygen();
    const wrong = s.crypto_secretbox_keygen();
    const nonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
    const ciphertext = s.crypto_secretbox_easy(
      await sodiumBytes(new TextEncoder().encode("secret")),
      nonce,
      key,
    );
    await expect(
      openSecretBox(
        {
          encryptedData: bytesToBase64(ciphertext),
          nonce: bytesToBase64(nonce),
        },
        wrong,
      ),
    ).rejects.toThrow();
  });

  it("round-trips a secretstream blob", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    const plaintext = await sodiumBytes(
      new TextEncoder().encode('{"title":"a.jpg"}'),
    );
    const { state, header } =
      s.crypto_secretstream_xchacha20poly1305_init_push(key);
    const ciphertext = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      plaintext,
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_FINAL,
    );
    const out = await openSecretStream(
      {
        encryptedData: bytesToBase64(ciphertext),
        decryptionHeader: bytesToBase64(header),
      },
      key,
    );
    expect(new TextDecoder().decode(out)).toBe('{"title":"a.jpg"}');
  });

  it("reassembles a multi-chunk encrypted stream", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    // More than one 4 MiB plaintext chunk, so the ciphertext has two chunks.
    const plaintext = new Uint8Array(4 * 1024 * 1024 + 100);
    for (let i = 0; i < plaintext.length; i++) {
      plaintext[i] = i % 253;
    }
    const { state, header } =
      s.crypto_secretstream_xchacha20poly1305_init_push(key);
    const chunk = 4 * 1024 * 1024;
    const first = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      await sodiumBytes(plaintext.subarray(0, chunk)),
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE,
    );
    const second = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      await sodiumBytes(plaintext.subarray(chunk)),
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_FINAL,
    );
    const ciphertext = new Uint8Array(first.length + second.length);
    ciphertext.set(first, 0);
    ciphertext.set(second, first.length);
    const out = await openEncryptedStream(header, ciphertext, key);
    expect(out.length).toBe(plaintext.length);
    expect(Array.from(out.subarray(0, 1000))).toEqual(
      Array.from(plaintext.subarray(0, 1000)),
    );
    expect(Array.from(out.subarray(out.length - 100))).toEqual(
      Array.from(plaintext.subarray(plaintext.length - 100)),
    );
  });

  it("rejects a stream that ends without TAG_FINAL", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    const { state, header } =
      s.crypto_secretstream_xchacha20poly1305_init_push(key);
    // A MESSAGE-tagged chunk only: the stream is truncated at a chunk boundary.
    const ciphertext = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      await sodiumBytes(new TextEncoder().encode("partial")),
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE,
    );
    await expect(openEncryptedStream(header, ciphertext, key)).rejects.toThrow(
      /truncated/,
    );
  });

  it("rejects a short FINAL chunk with trailing bytes (authentication failure)", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    const { state, header } =
      s.crypto_secretstream_xchacha20poly1305_init_push(key);
    const ciphertext = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      await sodiumBytes(new TextEncoder().encode("complete")),
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_FINAL,
    );
    const withTrailing = new Uint8Array(ciphertext.length + 4);
    withTrailing.set(ciphertext);
    // The trailing bytes land inside the same pull, so libsodium's own
    // authentication fails before the custom guard runs.
    await expect(
      openEncryptedStream(header, withTrailing, key),
    ).rejects.toThrow();
  });

  it("rejects trailing bytes after an exactly-full FINAL chunk", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    // Exactly one 4 MiB plaintext chunk, so the ciphertext is exactly
    // 4 MiB + ABYTES: the FINAL tag is consumed in the first pull and the
    // trailing bytes reach the custom `read !== ciphertext.length` guard.
    const plaintext = new Uint8Array(4 * 1024 * 1024);
    const { state, header } =
      s.crypto_secretstream_xchacha20poly1305_init_push(key);
    const ciphertext = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      await sodiumBytes(plaintext),
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_FINAL,
    );
    const withTrailing = new Uint8Array(ciphertext.length + 4);
    withTrailing.set(ciphertext);
    await expect(
      openEncryptedStream(header, withTrailing, key),
    ).rejects.toThrow(/truncated/);
  });

  it("rejects truncation at a full MESSAGE-only chunk boundary", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    const plaintext = new Uint8Array(4 * 1024 * 1024);
    const { state, header } =
      s.crypto_secretstream_xchacha20poly1305_init_push(key);
    const ciphertext = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      await sodiumBytes(plaintext),
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE,
    );
    // A real Ente stream would continue with a FINAL chunk; this one stops.
    await expect(openEncryptedStream(header, ciphertext, key)).rejects.toThrow(
      /truncated/,
    );
  });

  it("rejects an empty ciphertext", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    const { header } = s.crypto_secretstream_xchacha20poly1305_init_push(key);
    await expect(
      openEncryptedStream(header, new Uint8Array(0), key),
    ).rejects.toThrow(/truncated/);
  });

  it("accepts a FINAL chunk that is exactly one full plaintext chunk", async () => {
    const s = await loadSodium();
    const key = s.crypto_secretstream_xchacha20poly1305_keygen();
    const plaintext = new Uint8Array(4 * 1024 * 1024);
    plaintext[0] = 42;
    plaintext[plaintext.length - 1] = 43;
    const { state, header } =
      s.crypto_secretstream_xchacha20poly1305_init_push(key);
    const ciphertext = s.crypto_secretstream_xchacha20poly1305_push(
      state,
      await sodiumBytes(plaintext),
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_FINAL,
    );
    // ciphertext is exactly 4 MiB + ABYTES, one chunk.
    const out = await openEncryptedStream(header, ciphertext, key);
    expect(out.length).toBe(plaintext.length);
    expect(out[0]).toBe(42);
    expect(out[out.length - 1]).toBe(43);
  });

  it("unwraps a file key with the collection key", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 7,
        title: "a.jpg",
        fileType: 0,
        creationTimeMicros: 1_700_000_000_000_000,
        thumbnailPlaintext: new Uint8Array([1, 2, 3]),
      },
    ]);
    const file = album.files[0];
    const key = await unwrapFileKey(file, album.collectionKey);
    expect(Array.from(key)).toEqual(Array.from(file.fileKey));
    // The metadata blob decrypts with that key.
    const metadata = await openSecretStream(file.metadata, key);
    expect(JSON.parse(new TextDecoder().decode(metadata)).title).toBe("a.jpg");
    expect(base64ToBytes(file.metadata.encryptedData).length).toBeGreaterThan(
      0,
    );
  });
});
