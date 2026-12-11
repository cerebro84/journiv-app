import { sessionStore } from "../../api/auth/session";
import { apiBaseUrl } from "../../api/client/baseUrl";
import { authenticatedFetch } from "../../api/client/config";
import type { EnteKeyAttributes, SrpAttributes } from "./account";

/**
 * Client for journiv's Ente proxy endpoints.
 *
 * The browser never talks to the Ente museum directly. Museum's
 * CollectionLinkMiddleware authorizes only Ente's own app origins, loopback,
 * or the album owner's configured custom domain, so a Journiv origin would be
 * rejected there. These same-origin endpoints forward to the museum with the
 * album token stored (encrypted) on the integration row — a credential for
 * ciphertext only — while the collection key stays in the browser.
 *
 * Requests go through the app's `authenticatedFetch` (bearer token from the
 * session, 401 → refresh → retry) against `apiBaseUrl()`, exactly like the
 * generated API client — these endpoints are authenticated like any other
 * `/api/v1` route. No Ente credential header is ever set here.
 */

/** Tolerant view of one entry of `/public-collection/diff`. */
export interface EnteRemoteFile {
  id: number;
  encryptedKey?: string;
  keyDecryptionNonce?: string;
  metadata?: { encryptedData?: string; decryptionHeader?: string };
  thumbnail?: { decryptionHeader?: string };
  info?: { fileSize?: number; thumbSize?: number };
  updationTime?: number;
  isDeleted?: boolean;
}

function asRemoteFile(raw: unknown): EnteRemoteFile {
  const record = (raw ?? {}) as Record<string, unknown>;
  const metadata = record.metadata as Record<string, unknown> | undefined;
  const thumbnail = record.thumbnail as Record<string, unknown> | undefined;
  const info = record.info as Record<string, unknown> | undefined;
  return {
    id: Number(record.id),
    encryptedKey:
      typeof record.encryptedKey === "string" ? record.encryptedKey : undefined,
    keyDecryptionNonce:
      typeof record.keyDecryptionNonce === "string"
        ? record.keyDecryptionNonce
        : undefined,
    metadata: metadata
      ? {
          encryptedData:
            typeof metadata.encryptedData === "string"
              ? metadata.encryptedData
              : undefined,
          decryptionHeader:
            typeof metadata.decryptionHeader === "string"
              ? metadata.decryptionHeader
              : undefined,
        }
      : undefined,
    thumbnail: thumbnail
      ? {
          decryptionHeader:
            typeof thumbnail.decryptionHeader === "string"
              ? thumbnail.decryptionHeader
              : undefined,
        }
      : undefined,
    info: info
      ? {
          fileSize:
            typeof info.fileSize === "number" ? info.fileSize : undefined,
          thumbSize:
            typeof info.thumbSize === "number" ? info.thumbSize : undefined,
        }
      : undefined,
    updationTime:
      typeof record.updationTime === "number" ? record.updationTime : undefined,
    isDeleted: record.isDeleted === true,
  };
}

export class EnteProxyClient {
  constructor(private readonly basePath = "/api/v1/integrations/ente") {}

  private async request(path: string): Promise<Response> {
    const headers = new Headers();
    const token = sessionStore.getAccessToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    const response = await authenticatedFetch(
      `${apiBaseUrl()}${this.basePath}${path}`,
      { headers, credentials: "include" },
    );
    if (!response.ok) {
      throw new Error(`ente proxy ${path} answered ${response.status}`);
    }
    return response;
  }

  /**
   * Account-mode request: the browser supplies the museum `X-Auth-Token` it
   * obtained at login. The proxy forwards it and stores nothing — the token
   * never becomes a journiv-side credential. Login-time requests (SRP
   * handshake, 2FA) have no museum token yet and go through `request`.
   */
  private async accountRequest(
    path: string,
    museumToken: string | null,
    init?: { method?: string; body?: unknown },
  ): Promise<Response> {
    const headers = new Headers();
    const token = sessionStore.getAccessToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    if (museumToken !== null) {
      headers.set("X-Auth-Token", museumToken);
    }
    if (init?.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    const response = await authenticatedFetch(
      `${apiBaseUrl()}${this.basePath}/account${path}`,
      {
        method: init?.method ?? "GET",
        headers,
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
        credentials: "include",
      },
    );
    if (!response.ok) {
      throw new Error(`ente proxy ${path} answered ${response.status}`);
    }
    return response;
  }

  private async accountJson(
    path: string,
    museumToken: string | null,
    init?: { method?: string; body?: unknown },
  ): Promise<unknown> {
    const response = await this.accountRequest(path, museumToken, init);
    return response.json();
  }

  async diff(
    sinceTime = 0,
  ): Promise<{ files: EnteRemoteFile[]; hasMore: boolean }> {
    const response = await this.request(`/diff?sinceTime=${sinceTime}`);
    return parseDiffEnvelope(await response.json());
  }

  /** Encrypted thumbnail bytes (share-link mode). */
  async previewBytes(fileId: number): Promise<Uint8Array> {
    const response = await this.request(`/preview/${fileId}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Encrypted original bytes (share-link mode). */
  async downloadBytes(fileId: number): Promise<Uint8Array> {
    const response = await this.request(`/download/${fileId}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  // --- Account mode (phase 2a) -------------------------------------------

  // Login-time surface (no museum token yet). These satisfy the
  // `AccountProxy` interface in account.ts structurally.

  srpAttributes(email: string): Promise<SrpAttributes> {
    // Museum wraps the attributes object ({attributes: {…}}) — unwrap here,
    // with a strict envelope so a drifted response throws, not half-reads.
    return this.accountJson(
      `/account/srp-attributes?email=${encodeURIComponent(email)}`,
      null,
    ).then((body) => {
      const attributes = (body as Record<string, unknown>)?.attributes;
      if (
        !attributes ||
        typeof (attributes as SrpAttributes).srpUserID !== "string" ||
        typeof (attributes as SrpAttributes).kekSalt !== "string"
      ) {
        throw new Error("ente srp-attributes response has no attributes");
      }
      return attributes as SrpAttributes;
    });
  }

  createSrpSession(body: {
    srpUserID: string;
    srpA: string;
  }): Promise<{ sessionID: string; srpB: string }> {
    return this.accountJson("/account/create-session", null, {
      method: "POST",
      body,
    }) as Promise<{ sessionID: string; srpB: string }>;
  }

  verifySrpSession(body: {
    sessionID: string;
    srpUserID: string;
    srpM1: string;
  }): Promise<{
    id: number;
    token?: string;
    encryptedToken?: string;
    twoFactorSessionID?: string;
    keyAttributes?: EnteKeyAttributes;
  }> {
    return this.accountJson("/account/verify-session", null, {
      method: "POST",
      body,
    }) as Promise<{
      id: number;
      token?: string;
      encryptedToken?: string;
      twoFactorSessionID?: string;
      keyAttributes?: EnteKeyAttributes;
    }>;
  }

  verifyTwoFactor(body: { code: string; sessionID: string }): Promise<{
    id: number;
    keyAttributes: EnteKeyAttributes;
    encryptedToken: string;
  }> {
    return this.accountJson("/account/two-factor-verify", null, {
      method: "POST",
      body,
    }) as Promise<{
      id: number;
      keyAttributes: EnteKeyAttributes;
      encryptedToken: string;
    }>;
  }

  /** Owned collections, encrypted (account mode). */
  accountCollections(
    museumToken: string,
    sinceTime = 0,
  ): Promise<Array<Record<string, unknown>>> {
    return this.accountJson(
      `/account/collections?sinceTime=${sinceTime}`,
      museumToken,
    ) as Promise<Array<Record<string, unknown>>>;
  }

  /** One owned collection's encrypted file rows (account mode). */
  accountCollectionDiff(
    museumToken: string,
    collectionId: string,
    sinceTime = 0,
  ): Promise<{ files: EnteRemoteFile[]; hasMore: boolean }> {
    return this.accountJson(
      `/account/collection-diff?collectionID=${encodeURIComponent(collectionId)}&sinceTime=${sinceTime}`,
      museumToken,
    ) as Promise<{ files: EnteRemoteFile[]; hasMore: boolean }>;
  }

  /** Encrypted thumbnail bytes for an account-mode file. */
  async accountPreviewBytes(
    museumToken: string,
    fileId: number,
  ): Promise<Uint8Array> {
    const response = await this.accountRequest(
      `/preview/${fileId}`,
      museumToken,
    );
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Encrypted original bytes for an account-mode file. */
  async accountDownloadBytes(
    museumToken: string,
    fileId: number,
  ): Promise<Uint8Array> {
    const response = await this.accountRequest(
      `/download/${fileId}`,
      museumToken,
    );
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** Strict diff envelope shared by both proxy modes. */
function parseDiffEnvelope(body: unknown): {
  files: EnteRemoteFile[];
  hasMore: boolean;
} {
  const record = (body ?? {}) as Record<string, unknown>;
  // Strict envelope: a drifted or malformed response must throw, not be
  // read as a final empty page — that would silently return a partial
  // album while pagination believes it is done.
  if (!Array.isArray(record.diff)) {
    throw new Error("ente diff response has no diff array");
  }
  if (typeof record.hasMore !== "boolean") {
    throw new Error("ente diff response has no hasMore boolean");
  }
  return {
    files: record.diff.map(asRemoteFile),
    hasMore: record.hasMore,
  };
}
