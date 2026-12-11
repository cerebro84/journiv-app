import { describe, expect, it } from "vitest";
import {
  base58ToBytes,
  base64ToBytes,
  bytesToBase58,
  bytesToBase64,
  hexToBytes,
} from "./encoding";

describe("ente encoding", () => {
  it("round-trips base58, including leading zero bytes", () => {
    const bytes = new Uint8Array([0, 0, 1, 2, 3, 255, 128, 0]);
    expect(Array.from(base58ToBytes(bytesToBase58(bytes)))).toEqual(
      Array.from(bytes),
    );
  });

  it("round-trips base64 over more than the spread-argument limit", () => {
    const bytes = new Uint8Array(200_000);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = i % 251;
    }
    expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(
      Array.from(bytes),
    );
  });

  it("round-trips hex", () => {
    expect(Array.from(hexToBytes("00ff10"))).toEqual([0, 255, 16]);
  });

  it("rejects malformed hex", () => {
    expect(() => hexToBytes("abc")).toThrow(); // odd length
    expect(() => hexToBytes("zz")).toThrow(); // not hex
    // parseInt("0z", 16) would silently yield 0 — must be rejected instead.
    expect(() => hexToBytes("0z")).toThrow();
    expect(() => hexToBytes("1g")).toThrow();
    expect(() => hexToBytes("")).toThrow();
  });

  it("never echoes key material in hex errors", () => {
    try {
      hexToBytes("deadbeef0z");
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain("deadbeef");
    }
  });

  it("rejects characters outside the base58 alphabet", () => {
    expect(() => base58ToBytes("0OIl")).toThrow();
  });
});
