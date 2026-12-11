import { describe, expect, it } from "vitest";
import { bytesToBase58 } from "./encoding";
import { parseAlbumLink, toServerSideLink } from "./link";

const KEY = new Uint8Array(32).map((_, i) => (i * 7 + 1) % 256);
const FRAGMENT = bytesToBase58(KEY);
const HEX_FRAGMENT = Array.from(KEY, (b) =>
  b.toString(16).padStart(2, "0"),
).join("");

describe("ente album link", () => {
  it("splits token and key", () => {
    const parsed = parseAlbumLink(
      `https://ente.example.com/?t=tok123#${FRAGMENT}`,
    );
    expect(parsed.accessToken).toBe("tok123");
    expect(Array.from(parsed.collectionKey)).toEqual(Array.from(KEY));
  });

  it("keeps the key out of serialization", () => {
    const parsed = parseAlbumLink(
      `https://ente.example.com/?t=tok123#${FRAGMENT}`,
    );
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain(FRAGMENT);
    expect(serialized).not.toContain(HEX_FRAGMENT);
    expect(serialized).not.toContain("collectionKey");
    expect(Object.keys(parsed).sort()).toEqual(["accessToken", "shareLink"]);
  });

  it("accepts a legacy hex fragment", () => {
    const parsed = parseAlbumLink(
      `https://ente.example.com/?t=tok123#${HEX_FRAGMENT}`,
    );
    expect(Array.from(parsed.collectionKey)).toEqual(Array.from(KEY));
  });

  it("accepts a token in the path", () => {
    const parsed = parseAlbumLink(
      `https://ente.example.com/tok123#${FRAGMENT}`,
    );
    expect(parsed.accessToken).toBe("tok123");
  });

  it("strips the fragment for the server-side form", () => {
    const parsed = parseAlbumLink(
      `https://ente.example.com/?t=tok 123#${FRAGMENT}`,
    );
    const serverSide = toServerSideLink(parsed);
    expect(serverSide).toBe("https://ente.example.com/?t=tok%20123");
    expect(serverSide).not.toContain("#");
    expect(serverSide).not.toContain(FRAGMENT);
  });

  it("rejects a link without a fragment", () => {
    expect(() => parseAlbumLink("https://ente.example.com/?t=tok123")).toThrow(
      /fragment/,
    );
  });

  it("rejects a fragment that is not a 32-byte key", () => {
    const short = bytesToBase58(new Uint8Array(16));
    expect(() =>
      parseAlbumLink(`https://ente.example.com/?t=tok123#${short}`),
    ).toThrow(/32/);
  });

  it("rejects a link without a token", () => {
    expect(() =>
      parseAlbumLink(`https://ente.example.com/#${FRAGMENT}`),
    ).toThrow(/token/);
  });

  it("rejects a non-http scheme", () => {
    expect(() =>
      parseAlbumLink(`ftp://ente.example.com/?t=x#${FRAGMENT}`),
    ).toThrow(/scheme/);
  });
});
