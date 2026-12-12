import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSessionForTests, sessionStore } from "../../api/auth/session";
import { decryptAssetThumbnail, FILE_TYPE, loadAlbumAssets } from "./album";
import { EnteProxyClient } from "./api";
import { bytesToBase58, bytesToBase64 } from "./encoding";
import { parseAlbumLink, toServerSideLink } from "./link";
import { makeSyntheticAlbum, type SyntheticAlbum } from "./testFixtures";

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/**
 * A fetch mock that answers like journiv's same-origin Ente proxy serving
 * `pages` (an array of diff pages, served in order).
 */
function mockProxy(pages: Array<SyntheticAlbum>, calls: RecordedCall[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    // apiBaseUrl() may be relative in tests; resolve against a dummy origin.
    const url = new URL(String(input), "https://journiv.example");
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({ url: url.href, headers, body: init?.body?.toString() });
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
              isDeleted: f.isDeleted,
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
      const file = pages
        .flatMap((p) => p.files)
        .find((f) => f.id === Number(preview[1]));
      if (!file) {
        return new Response("no such file", { status: 404 });
      }
      return new Response(
        file.thumbnailCiphertext.slice().buffer as ArrayBuffer,
        {
          status: 200,
        },
      );
    }
    return new Response("not found", { status: 404 });
  });
}

beforeEach(() => {
  sessionStore.adopt({ accessToken: "journiv-jwt-1", userId: "user-1" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetSessionForTests();
});

const LINK = (key: Uint8Array) =>
  `https://albums.ente.example/?t=tok123#${bytesToBase58(key)}`;

describe("ente album loading", () => {
  it("lists assets and decrypts a thumbnail without leaking the key", async () => {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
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
    expect(toServerSideLink(parsed)).toBe(
      "https://albums.ente.example/?t=tok123",
    );

    const client = new EnteProxyClient();
    const { assets, skipped } = await loadAlbumAssets(
      client,
      parsed.collectionKey,
    );

    expect(skipped).toBe(0);
    expect(assets.map((a) => a.title)).toEqual(["sunset.jpg", "clip.mp4"]);
    expect(assets[0].fileType).toBe(FILE_TYPE.image);
    expect(assets[1].fileType).toBe(FILE_TYPE.video);
    // Ente timestamps are epoch microseconds.
    expect(assets[0].createdAtMs).toBe(1_700_000_000_000);
    expect(assets[0].size).toBe(4096);

    const thumbnail = await decryptAssetThumbnail(client, assets[0]);
    expect(Array.from(thumbnail)).toEqual(Array.from(png));

    // The key never appears in any request URL, header or body. Requests are
    // authenticated same-origin proxy calls; only the album token lives
    // server-side, and no Ente credential header is ever set client-side.
    const fragment = bytesToBase58(album.collectionKey);
    const keyBase64 = bytesToBase64(album.collectionKey);
    for (const call of calls) {
      const url = new URL(call.url);
      expect(url.pathname.startsWith("/api/v1/integrations/ente/")).toBe(true);
      expect(call.headers["authorization"]).toBe("Bearer journiv-jwt-1");
      expect(
        Object.keys(call.headers).some((h) => h.startsWith("x-auth")),
      ).toBe(false);
      expect(call.url).not.toContain("#");
      expect(call.url).not.toContain(fragment);
      expect(call.body ?? "").not.toContain(fragment);
      expect(JSON.stringify(call.headers)).not.toContain(fragment);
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
      "contentHeader",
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
    expect(assets.map((a) => a.title)).toEqual([
      "one.jpg",
      "two.jpg",
      "three.jpg",
    ]);
    const diffCalls = calls.filter((c) => c.url.includes("/diff"));
    expect(
      diffCalls.map((c) => new URL(c.url).searchParams.get("sinceTime")),
    ).toEqual(["0", "20"]);
  });

  it("advances the cursor past a deleted-only page and applies the deletion", async () => {
    // Page 1 holds a live row (id 2, updationTime 10); page 2 deletes it
    // (updationTime 20, hasMore=true); page 3 has another live asset. The
    // cursor must advance across the deletion, and the id must actually be
    // removed from the result.
    const page1 = await makeSyntheticAlbum([
      {
        id: 2,
        title: "deleted.jpg",
        fileType: 0,
        creationTimeMicros: 2,
        thumbnailPlaintext: new Uint8Array([2]),
        updationTime: 10,
      },
    ]);
    const page2 = await makeSyntheticAlbum(
      [
        {
          id: 2,
          title: "deleted.jpg",
          fileType: 0,
          creationTimeMicros: 2,
          thumbnailPlaintext: new Uint8Array([2]),
          updationTime: 20,
          isDeleted: true,
        },
      ],
      page1.collectionKey,
    );
    const page3 = await makeSyntheticAlbum(
      [
        {
          id: 1,
          title: "live.jpg",
          fileType: 0,
          creationTimeMicros: 1,
          thumbnailPlaintext: new Uint8Array([1]),
          updationTime: 30,
        },
      ],
      page1.collectionKey,
    );
    const calls: RecordedCall[] = [];
    vi.stubGlobal("fetch", mockProxy([page1, page2, page3], calls));
    const parsed = parseAlbumLink(LINK(page1.collectionKey));
    const { assets } = await loadAlbumAssets(
      new EnteProxyClient(),
      parsed.collectionKey,
    );
    expect(assets.map((a) => a.title)).toEqual(["live.jpg"]);
    const diffCalls = calls.filter((c) => c.url.includes("/diff"));
    expect(
      diffCalls.map((c) => new URL(c.url).searchParams.get("sinceTime")),
    ).toEqual(["0", "10", "20"]);
  });

  it("returns an empty album when a live row is later deleted and nothing survives", async () => {
    // Page 1: live row id 7 (updationTime 10). Page 2: its tombstone
    // (updationTime 20), hasMore=false. No survivor — but the row WAS live,
    // so this must NOT throw the wrong-key error.
    const page1 = await makeSyntheticAlbum([
      {
        id: 7,
        title: "later-deleted.jpg",
        fileType: 0,
        creationTimeMicros: 7,
        thumbnailPlaintext: new Uint8Array([7]),
        updationTime: 10,
      },
    ]);
    const page2 = await makeSyntheticAlbum(
      [
        {
          id: 7,
          title: "later-deleted.jpg",
          fileType: 0,
          creationTimeMicros: 7,
          thumbnailPlaintext: new Uint8Array([7]),
          updationTime: 20,
          isDeleted: true,
        },
      ],
      page1.collectionKey,
    );
    vi.stubGlobal("fetch", mockProxy([page1, page2], []));
    const parsed = parseAlbumLink(LINK(page1.collectionKey));
    const { assets } = await loadAlbumAssets(
      new EnteProxyClient(),
      parsed.collectionKey,
    );
    expect(assets).toEqual([]);
  });

  it("still throws the wrong-key error when a live row cannot be decrypted", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 1,
        title: "locked.jpg",
        fileType: 0,
        creationTimeMicros: 1,
        thumbnailPlaintext: new Uint8Array([1]),
        updationTime: 10,
      },
    ]);
    vi.stubGlobal("fetch", mockProxy([album], []));
    const parsed = parseAlbumLink(LINK(album.collectionKey));
    // Decrypt with a DIFFERENT (wrong) collection key: the wrapped file key
    // will not open, the live row is skipped, and the guard must fire.
    const wrongKey = new Uint8Array(32).fill(9);
    await expect(
      loadAlbumAssets(new EnteProxyClient(), wrongKey),
    ).rejects.toThrow("probably wrong");
    expect(parsed.collectionKey).not.toEqual(wrongKey);
  });

  it("returns an empty album (not a wrong-key error) when every row is a deletion", async () => {
    // An album whose photos were all removed is a normal state: the diff is
    // deletion tombstones only, hasMore=false. That must NOT trip the
    // wrong-key guard.
    const page = await makeSyntheticAlbum([
      {
        id: 5,
        title: "gone.jpg",
        fileType: 0,
        creationTimeMicros: 5,
        thumbnailPlaintext: new Uint8Array([5]),
        updationTime: 20,
        isDeleted: true,
      },
    ]);
    vi.stubGlobal("fetch", mockProxy([page], []));
    const parsed = parseAlbumLink(LINK(page.collectionKey));
    const { assets, skipped } = await loadAlbumAssets(
      new EnteProxyClient(),
      parsed.collectionKey,
    );
    expect(assets).toEqual([]);
    expect(skipped).toBe(0);
  });

  it("throws when the diff envelope is malformed (no diff array / no hasMore)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify({ diff: "nope" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    await expect(
      loadAlbumAssets(new EnteProxyClient(), new Uint8Array(32)),
    ).rejects.toThrow("no diff array");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify({ diff: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    await expect(
      loadAlbumAssets(new EnteProxyClient(), new Uint8Array(32)),
    ).rejects.toThrow("no hasMore boolean");
  });

  it("throws when hasMore is true but the page makes no cursor progress", async () => {
    const album = await makeSyntheticAlbum([
      {
        id: 1,
        title: "stuck.jpg",
        fileType: 0,
        creationTimeMicros: 1,
        thumbnailPlaintext: new Uint8Array([1]),
        // updationTime 0: never greater than sinceTime 0.
        updationTime: 0,
      },
    ]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      // apiBaseUrl() may be relative in tests; resolve against a dummy origin.
      const url = new URL(String(input), "https://journiv.example");
      if (url.pathname.endsWith("/diff")) {
        return new Response(
          JSON.stringify({
            diff: album.files.map((f) => ({
              id: f.id,
              encryptedKey: f.encryptedKey,
              keyDecryptionNonce: f.keyDecryptionNonce,
              updationTime: f.updationTime,
            })),
            hasMore: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const parsed = parseAlbumLink(LINK(album.collectionKey));
    await expect(
      loadAlbumAssets(new EnteProxyClient(), parsed.collectionKey),
    ).rejects.toThrow(/no progress/);
    // Exactly two pages: the first, then it must throw instead of looping.
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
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
