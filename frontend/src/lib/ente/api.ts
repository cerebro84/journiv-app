import { sessionStore } from "../../api/auth/session";
import { apiBaseUrl } from "../../api/client/baseUrl";
import { authenticatedFetch } from "../../api/client/config";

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

  async diff(
    sinceTime = 0,
  ): Promise<{ files: EnteRemoteFile[]; hasMore: boolean }> {
    const response = await this.request(`/diff?sinceTime=${sinceTime}`);
    const body = (await response.json()) as Record<string, unknown>;
    // Strict envelope: a drifted or malformed response must throw, not be
    // read as a final empty page — that would silently return a partial
    // album while pagination believes it is done.
    if (!Array.isArray(body.diff)) {
      throw new Error("ente diff response has no diff array");
    }
    if (typeof body.hasMore !== "boolean") {
      throw new Error("ente diff response has no hasMore boolean");
    }
    return {
      files: body.diff.map(asRemoteFile),
      hasMore: body.hasMore,
    };
  }

  /** Encrypted thumbnail bytes. */
  async previewBytes(fileId: number): Promise<Uint8Array> {
    const response = await this.request(`/preview/${fileId}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Encrypted original bytes. */
  async downloadBytes(fileId: number): Promise<Uint8Array> {
    const response = await this.request(`/download/${fileId}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}
