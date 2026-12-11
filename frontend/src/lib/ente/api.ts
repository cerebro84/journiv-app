/**
 * HTTP client for a self-hosted Ente museum's public-album API.
 *
 * The museum reflects the request Origin in its CORS headers and allows the
 * `X-Auth-Access-Token` header, so the browser calls it directly and the
 * journiv backend never proxies media. Routes are mounted at the root of the
 * museum origin (no `/api/v1` prefix).
 *
 * Only the album access token is used here. It authorizes reading ciphertext;
 * it cannot decrypt anything, which is why it is the only credential the
 * server is ever allowed to see.
 */

/** Tolerant view of one entry of `/public-collection/diff`. */
export interface EnteRemoteFile {
  id: number;
  encryptedKey?: string;
  keyDecryptionNonce?: string;
  metadata?: { encryptedData?: string; decryptionHeader?: string };
  thumbnail?: { decryptionHeader?: string };
  info?: { fileSize?: number; thumbSize?: number };
  isDeleted?: boolean;
}

function asRemoteFile(raw: unknown): EnteRemoteFile {
  const record = (raw ?? {}) as Record<string, unknown>;
  const metadata = record.metadata as Record<string, unknown> | undefined;
  const thumbnail = record.thumbnail as Record<string, unknown> | undefined;
  const info = record.info as Record<string, unknown> | undefined;
  return {
    id: Number(record.id),
    encryptedKey: typeof record.encryptedKey === "string" ? record.encryptedKey : undefined,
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
          fileSize: typeof info.fileSize === "number" ? info.fileSize : undefined,
          thumbSize: typeof info.thumbSize === "number" ? info.thumbSize : undefined,
        }
      : undefined,
    isDeleted: record.isDeleted === true,
  };
}

export class EnteClient {
  private deviceToken: string | undefined;

  constructor(
    readonly baseUrl: string,
    readonly accessToken: string,
  ) {}

  private async request(path: string): Promise<Response> {
    const headers: Record<string, string> = {
      "X-Auth-Access-Token": this.accessToken,
    };
    // The museum rate-limits public links per device; it hands out a device
    // token in the response header and expects it back on later requests.
    if (this.deviceToken) {
      headers["X-Link-Device-Token"] = this.deviceToken;
    }
    const response = await fetch(`${this.baseUrl}${path}`, { headers });
    const issued = response.headers.get("X-Link-Device-Token");
    if (issued) {
      this.deviceToken = issued;
    }
    if (!response.ok) {
      throw new Error(`ente ${path} answered ${response.status}`);
    }
    return response;
  }

  async diff(sinceTime = 0): Promise<{ files: EnteRemoteFile[]; hasMore: boolean }> {
    const response = await this.request(
      `/public-collection/diff?sinceTime=${sinceTime}`,
    );
    const body = (await response.json()) as Record<string, unknown>;
    const rawFiles = Array.isArray(body.diff) ? body.diff : [];
    return {
      files: rawFiles.map(asRemoteFile),
      hasMore: body.hasMore === true,
    };
  }

  /** Encrypted thumbnail bytes (`/files/preview/:id` follows a redirect). */
  async thumbnailBytes(fileId: number): Promise<Uint8Array> {
    const response = await this.request(
      `/public-collection/files/preview/${fileId}`,
    );
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Encrypted original bytes. */
  async fileBytes(fileId: number): Promise<Uint8Array> {
    const response = await this.request(
      `/public-collection/files/download/${fileId}`,
    );
    return new Uint8Array(await response.arrayBuffer());
  }
}
