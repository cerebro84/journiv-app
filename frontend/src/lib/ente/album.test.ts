import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptAssetThumbnail, FILE_TYPE, loadAlbumAssets } from "./album";
import { EnteProxyClient } from "./api";
import { bytesToBase58, bytesToBase64 } from "./encoding";
import { parseAlbumLink, toServerSideLink } from "./link";
import { makeSyntheticAlbum, type SyntheticAlbum } from "./testFixtures";

interface RecordedCall {
  url: string;
  body: string | undefined;
}

/**
 * A fetch mock that answers like journiv's same-origin Ente proxy serving
 * `pages` (an array of diff pages, served in order).
 */
function mockProxy(pages: Array<SyntheticAlbum>, calls: RecordedCall[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://journiv.example");
    calls.push({ url: url.href, body: init?.body?.toString() });
    if (url.pathname === "/api/v1/integrations/ente/diff") {
      const since = Number(url.searchParams.get("sinceTime") ?? "0");
      // Serve the first page whose oldest row is newer than `since`.
      const use =
        pages.find(
          (p) => Math.min(...p.files.map((f) => f.updationTime)) > since,
        ) ?? pages[pages.length - 1];
      const index = pages.indexOf(use);
      return new Response(
        JSON.stringify({
          diff: use.files
            .filter((f) => f.updationTime > since)
            .map((f) => ({
              id: f.id,
              encryptedKey: f.encryptedKey,
              keyDecryptionNonce: f.keyDecryptionNonce,
              metadata: f.metadata,
              thumbnail: f.thumbnail,
              info: { fileSize: 4096 },
              updationTime: f.updationTime,
            })),
          hasMore: index < pages.length - 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    const preview = url.pathname.match(
      /^\/api\/v1\/integrations\/ente\/preview\/(\d+)$/,
    );
    if (preview) {
      const file = pages.flatMap((p) => p.files).find((f) => f.id === Number(preview[1]));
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

const LINK = (key: Uint8Array) =>
  `https://albums.ente.example/?t=tok123#${bytesToBase58(key)}`;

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
        updationTime: 10,
      },
      {
        id: 2,
        title: "clip.mp4",
        fileType: 1,
        creationTimeMicros: 1_700_000_500_000_000,
        thumbnailPlaintext: new Uint8Array([9, 9, 9]),
        updationTime: 20,
      },
    ]);
    const calls: RecordedCall[] = [];
    vi.stubGlobal("fetch", mockProxy([album], calls));

    const parsed = parseAlbumLink(LINK(album.collectionKey));
    expect(toServerSideLink(parsed)).toBe("https://albums.ente.example/?t=tok123");

    const client = new EnteProxyClient();
    const { assets, skipped } = await loadAlbumAssets(client, parsed.collectionKey);

    expect(skipped).toBe(0);
    expect(assets.map((a) => a.title)).toEqual(["sunset.jpg", "clip.mp4"]);
    expect(assets[0].fileType).toBe(FILE_TYPE.image);
    expect(assets[1].fileType).toBe(FILE_TYPE.video);
    // Ente timestamps are epoch microseconds.
    expect(assets[0].createdAtMs).toBe(1_700_000_000_000);
    expect(assets[0].size).toBe(4096);

    const thumbnail = await decryptAssetThumbnail(client, assets[0]);
    expect(Array.from(thumbnail)).toEqual(Array.from(png));

    // The key never appears in any request URL or body. Requests are
    // same-origin proxy calls; only the album token lives server-side.
    const fragment = bytesToBase58(album.collectionKey);
    const keyBase64 = bytesToBase64(album.collectionKey);
    for (const call of calls) {
      expect(call.url.startsWith("https://journiv.example/api/v1/integrations/ente/")).toBe(
        true,
      );
      expect(call.url).not.toContain("#");
      expect(call.url).not.toContain(fragment);
      expect(call.body ?? "").not.toContain(fragment);
      expect(call.url + (call.body ?? "")).not.toContain(keyBase64);
    }
  });

  it("keeps the key out of asset serialization", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 1,
        title: "a.jpg",
        fileType: 0,
        creationTimeMicros: 1,
        thumbnailPlaintext: new Uint8Array([1]),
      },
    ]);
    vi.stubGlobal("fetch", mockProxy([album], []));
    const parsed = parseAlbumLink(LINK(album.collectionKey));
    const { assets } = await loadAlbumAssets(
      new EnteProxyClient(),
      parsed.collectionKey,
    );
    const serialized = JSON.stringify(assets[0]);
    expect(serialized).not.toContain(bytesToBase58(album.collectionKey));
    expect(serialized).not.toContain("key");
    expect(Object.keys(assets[0]).sort()).toEqual([
      "createdAtMs",
      "encryptedMetadata",
      "fileType",
      "id",
      "size",
      "thumbnailHeader",
      "title",
      "updationTime",
    ]);
  });

  it("follows every diff page, advancing sinceTime", async () => {
    const page1 = await makeSyntheticAlbum([
      {
        id: 1,
        title: "one.jpg",
        fileType: 0,
        creationTimeMicros: 1,
        thumbnailPlaintext: new Uint8Array([1]),
        updationTime: 10,
      },
      {
        id: 2,
        title: "two.jpg",
        fileType: 0,
        creationTimeMicros: 2,
        thumbnailPlaintext: new Uint8Array([2]),
        updationTime: 20,
      },
    ]);
    // Both pages belong to the same album, so they share its collection key.
    const page2 = await makeSyntheticAlbum(
      [
        {
          id: 3,
          title: "three.jpg",
          fileType: 0,
          creationTimeMicros: 3,
          thumbnailPlaintext: new Uint8Array([3]),
          updationTime: 30,
        },
      ],
      page1.collectionKey,
    );
    const calls: RecordedCall[] = [];
    vi.stubGlobal("fetch", mockProxy([page1, page2], calls));
    const parsed = parseAlbumLink(LINK(page1.collectionKey));
    const { assets } = await loadAlbumAssets(
      new EnteProxyClient(),
      parsed.collectionKey,
    );
    expect(assets.map((a) => a.title)).toEqual(["one.jpg", "two.jpg", "three.jpg"]);
    const diffCalls = calls.filter((c) => c.url.includes("/diff"));
    expect(diffCalls.map((c) => new URL(c.url).searchParams.get("sinceTime"))).toEqual([
      "0",
      "20",
    ]);
  });

  it("skips a row whose wrapped key is corrupt but keeps the others", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 1,
        title: "good.jpg",
        fileType: 0,
        creationTimeMicros: 1,
        thumbnailPlaintext: new Uint8Array([1]),
      },
      {
        id: 2,
        title: "bad.jpg",
        fileType: 0,
        creationTimeMicros: 2,
        thumbnailPlaintext: new Uint8Array([2]),
      },
    ]);
    // Corrupt the second file's wrapped key: unwrapping must fail for that row.
    album.files[1].encryptedKey = bytesToBase64(new Uint8Array([1, 2, 3]));
    vi.stubGlobal("fetch", mockProxy([album], []));
    const parsed = parseAlbumLink(LINK(album.collectionKey));
    const { assets, skipped } = await loadAlbumAssets(
      new EnteProxyClient(),
      parsed.collectionKey,
    );
    expect(assets.map((a) => a.title)).toEqual(["good.jpg"]);
    expect(skipped).toBe(1);
  });

  it("throws when no row can be decrypted (wrong key in the fragment)", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 1,
        title: "a.jpg",
        fileType: 0,
        creationTimeMicros: 1,
        thumbnailPlaintext: new Uint8Array([1]),
      },
    ]);
    vi.stubGlobal("fetch", mockProxy([album], []));
    const wrongKey = new Uint8Array(32).fill(9);
    const parsed = parseAlbumLink(LINK(wrongKey));
    await expect(
      loadAlbumAssets(new EnteProxyClient(), parsed.collectionKey),
    ).rejects.toThrow(/decrypt/);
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
    vi.stubGlobal("fetch", mockProxy([album], []));
    const parsed = parseAlbumLink(LINK(album.collectionKey));
    const { assets } = await loadAlbumAssets(
      new EnteProxyClient(),
      parsed.collectionKey,
    );
    expect(assets).toHaveLength(1);
    expect(assets[0].title).toBe("photo 5");
  });

  it("surfaces a proxy error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    const client = new EnteProxyClient();
    await expect(client.diff(0)).rejects.toThrow(/401/);
  });
});
