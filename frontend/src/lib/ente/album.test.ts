import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptAssetThumbnail, FILE_TYPE, loadAlbumAssets } from "./album";
import { EnteClient } from "./api";
import { bytesToBase58, bytesToBase64 } from "./encoding";
import { parseAlbumLink, toServerSideLink } from "./link";
import { makeSyntheticAlbum, type SyntheticAlbum } from "./testFixtures";

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
}

/** A fetch mock that answers like a museum serving `album`. */
function mockMuseum(album: SyntheticAlbum, calls: RecordedCall[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: url.href, headers });
    if (url.pathname === "/public-collection/diff") {
      return new Response(
        JSON.stringify({
          diff: album.files.map((f) => ({
            id: f.id,
            encryptedKey: f.encryptedKey,
            keyDecryptionNonce: f.keyDecryptionNonce,
            metadata: f.metadata,
            thumbnail: f.thumbnail,
            info: { fileSize: 4096 },
            updationTime: 1,
          })),
          hasMore: false,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Link-Device-Token": "device-token-1",
          },
        },
      );
    }
    const preview = url.pathname.match(
      /^\/public-collection\/files\/preview\/(\d+)$/,
    );
    if (preview) {
      const file = album.files.find((f) => f.id === Number(preview[1]));
      if (!file) {
        return new Response("no such file", { status: 404 });
      }
      return new Response(file.thumbnailCiphertext.slice().buffer as ArrayBuffer, {
        status: 200,
      });
    }
    return new Response("not found", { status: 404 });
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("ente album loading", () => {
  it("lists assets and decrypts a thumbnail without leaking the key", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const album = await makeSyntheticAlbum([
      {
        id: 1,
        title: "sunset.jpg",
        fileType: 0,
        creationTimeMicros: 1_700_000_000_000_000,
        thumbnailPlaintext: png,
      },
      {
        id: 2,
        title: "clip.mp4",
        fileType: 1,
        creationTimeMicros: 1_700_000_500_000_000,
        thumbnailPlaintext: new Uint8Array([9, 9, 9]),
      },
    ]);
    const calls: RecordedCall[] = [];
    vi.stubGlobal("fetch", mockMuseum(album, calls));

    const link = `https://ente.example.com/?t=tok123#${bytesToBase58(album.collectionKey)}`;
    const parsed = parseAlbumLink(link);
    expect(toServerSideLink(parsed)).toBe("https://ente.example.com/?t=tok123");

    const client = new EnteClient(parsed.baseUrl, parsed.accessToken);
    const assets = await loadAlbumAssets(client, parsed.collectionKey);

    expect(assets.map((a) => a.title)).toEqual(["sunset.jpg", "clip.mp4"]);
    expect(assets[0].fileType).toBe(FILE_TYPE.image);
    expect(assets[1].fileType).toBe(FILE_TYPE.video);
    // Ente timestamps are epoch microseconds.
    expect(assets[0].createdAtMs).toBe(1_700_000_000_000);
    expect(assets[0].size).toBe(4096);

    const thumbnail = await decryptAssetThumbnail(client, assets[0]);
    expect(Array.from(thumbnail)).toEqual(Array.from(png));

    // The album token is sent as a header, the key never leaves the browser.
    expect(calls[0].headers["X-Auth-Access-Token"]).toBe("tok123");
    // The device token handed out by the museum is reused on the next call.
    expect(calls[1].headers["X-Link-Device-Token"]).toBe("device-token-1");
    const fragment = bytesToBase58(album.collectionKey);
    const keyBase64 = bytesToBase64(album.collectionKey);
    for (const call of calls) {
      expect(call.url).not.toContain("#");
      expect(call.url).not.toContain(fragment);
      expect(JSON.stringify(call.headers)).not.toContain(fragment);
      expect(JSON.stringify(call.headers)).not.toContain(keyBase64);
    }
  });

  it("keeps a file whose metadata cannot be decrypted", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 5,
        title: "ok.jpg",
        fileType: 0,
        creationTimeMicros: 1,
        thumbnailPlaintext: new Uint8Array([1]),
      },
    ]);
    // Corrupt the metadata ciphertext of the only file.
    album.files[0].metadata.encryptedData = bytesToBase64(
      new Uint8Array([1, 2, 3, 4]),
    );
    const calls: RecordedCall[] = [];
    vi.stubGlobal("fetch", mockMuseum(album, calls));
    const parsed = parseAlbumLink(
      `https://ente.example.com/?t=t#${bytesToBase58(album.collectionKey)}`,
    );
    const assets = await loadAlbumAssets(
      new EnteClient(parsed.baseUrl, parsed.accessToken),
      parsed.collectionKey,
    );
    expect(assets).toHaveLength(1);
    expect(assets[0].title).toBe("photo 5");
  });

  it("surfaces a museum error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    const client = new EnteClient("https://ente.example.com", "bad");
    await expect(client.diff(0)).rejects.toThrow(/401/);
  });
});
