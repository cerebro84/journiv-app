import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client/api";
import { resetSessionForTests, sessionStore } from "../../api/auth/session";
import { bytesToBase58, bytesToBase64 } from "./encoding";
import { parseAlbumLink, toServerSideLink } from "./link";
import { EnteProxyClient } from "./api";
import { saveAlbumKey } from "./sessionKey";

// apiBaseUrl() is "" under vitest (no VITE_API_BASE_URL); the generated client
// needs an absolute base to build request URLs.
vi.mock("../../api/client/baseUrl", () => ({
  apiBaseUrl: () => "https://journiv.example",
}));

/**
 * Wire-level custody tests: these stub `fetch` itself (NOT the api module), so
 * they see the exact serialized request the browser would send. If a key or
 * link fragment ever crosses the wire through connectEnte/attachEnte, these
 * fail.
 */

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

const calls: RecordedCall[] = [];

function stubFetch() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    // The generated client passes a Request object, not a string.
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, "https://journiv.example");
    const headers = Object.fromEntries(
      new Headers(
        input instanceof Request ? input.headers : init?.headers,
      ).entries(),
    );
    const body =
      init?.body?.toString() ??
      (input instanceof Request ? await input.clone().text() : undefined);
    calls.push({ url: url.href, headers, body });
    if (url.pathname.endsWith("/api/v1/integrations/connect")) {
      return new Response(
        JSON.stringify({
          status: "connected",
          provider: "ente",
          external_user_id: "42",
          connected_at: "2026-08-27T09:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.pathname.endsWith("/api/v1/media/attach-ente")) {
      return new Response(JSON.stringify({ media: [] }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });
}

const KEY = new Uint8Array(32).map((_, i) => (i * 7 + 1) % 256);
const FRAGMENT = bytesToBase58(KEY);
const LINK = `https://albums.ente.io/?t=tok123#${FRAGMENT}`;

beforeEach(() => {
  calls.length = 0;
  sessionStorage.clear();
  resetSessionForTests();
  sessionStore.adopt({ accessToken: "journiv-jwt-1", userId: "user-1" });
  vi.stubGlobal("fetch", stubFetch());
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetSessionForTests();
});

describe("ente wire custody", () => {
  it("connectEnte sends only the token and the fragment-free link, with the bearer", async () => {
    const parsed = parseAlbumLink(LINK);
    // What EnteConnectForm does:
    await api.connectEnte({
      access_token: parsed.accessToken,
      share_link: toServerSideLink(parsed),
    });
    saveAlbumKey(parsed.accessToken, parsed.collectionKey);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.headers.authorization).toBe("Bearer journiv-jwt-1");
    // The serialized body must contain no fragment and no key material.
    expect(call.body).toBe(
      JSON.stringify({
        provider: "ente",
        credentials: {
          access_token: "tok123",
          share_link: "https://albums.ente.io/?t=tok123",
        },
      }),
    );
    expect(call.body).not.toContain("#");
    expect(call.body).not.toContain(FRAGMENT);
    expect(call.body).not.toContain(bytesToBase64(KEY));
    // The key lives only in sessionStorage, under the tab-scoped prefix.
    expect(sessionStorage.getItem("ente:albumKey:tok123")).toBe(
      bytesToBase64(KEY),
    );
  });

  it("attachEnte sends only file ids and decrypted metadata — never a key", async () => {
    await api.attachEnte({
      moment_id: "3f6b2c9a-1111-4222-8333-444455556666",
      assets: [
        {
          asset_id: "123456789",
          title: "sunset.jpg",
          file_type: 0,
          file_size: 2_048_000,
          created_at: "2026-08-01T10:00:00.000Z",
        },
      ],
    });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.headers.authorization).toBe("Bearer journiv-jwt-1");
    expect(call.body).toBe(
      JSON.stringify({
        moment_id: "3f6b2c9a-1111-4222-8333-444455556666",
        assets: [
          {
            asset_id: "123456789",
            title: "sunset.jpg",
            file_type: 0,
            file_size: 2_048_000,
            created_at: "2026-08-01T10:00:00.000Z",
          },
        ],
      }),
    );
    expect(call.body).not.toContain(FRAGMENT);
    expect(call.body).not.toContain(bytesToBase64(KEY));
    expect(call.body).not.toMatch(/key/i);
  });

  it("path-token share links extract the same token on the wire", async () => {
    // Ente also emits https://host/<token>#<key>; the wire payload must carry
    // the path token as access_token and the fragment-free link.
    const pathLink = `https://albums.ente.io/tok999#${FRAGMENT}`;
    const parsed = parseAlbumLink(pathLink);
    await api.connectEnte({
      access_token: parsed.accessToken,
      share_link: toServerSideLink(parsed),
    });
    const call = calls[0];
    expect(JSON.parse(call.body as string).credentials).toEqual({
      access_token: "tok999",
      share_link: "https://albums.ente.io/tok999",
    });
    expect(call.body).not.toContain("#");
  });

  it("surfaces the proxy's error detail instead of the bare status line", async () => {
    // The backend already writes user-facing copy for a museum 401 on the
    // login routes; the client must show it, not "answered 401".
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              detail:
                "Ente rejected the sign-in. Check your email and password.",
            }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const client = new EnteProxyClient();
    await expect(
      client.verifySrpSession({
        sessionID: "sess-1",
        srpUserID: "user-1",
        srpM1: "bWEx",
      }),
    ).rejects.toThrow("Ente rejected the sign-in");
  });

  it("falls back to the status line when the error body is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    const client = new EnteProxyClient();
    await expect(client.diff(0)).rejects.toThrow(/401/);
  });
});
