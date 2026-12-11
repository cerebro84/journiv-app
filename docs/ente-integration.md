# Ente integration — client-side key custody

Status: design, not implemented.
Base: `v0.1.0-beta.26` (`c5ea6b1`, 2026-09-27).
Owner: personal fork of `journiv/journiv-app`; not proposed upstream yet.

## Why this exists

Journiv has exactly one media provider: Immich (`PROVIDER_REGISTRY` in
`app/integrations/service.py`). Its model is *server-side fetch* — the server
holds the credentials, calls the provider's API, and either copies the file or
stores a reference it resolves on demand (`ImportMode.LINK_ONLY`).

Ente cannot work that way. Ente is end-to-end encrypted: the server (museum)
stores `encrypted_key` / `key_decryption_nonce` per collection and per file, and
never holds a decryptable thumbnail or original. A provider that followed the
Immich shape would have to be given the user's key material and decrypt on the
server. That is a downgrade of the one property Ente exists to provide, and it
is a decision about custody, not about code.

## Decision

**Keys never leave the browser.** The journiv server stores references and
ciphertext-free metadata; decryption happens in the web app.

Two phases, in this order:

1. **Public album link.** The album key travels in the URL fragment, which
   browsers never send to a server. No login, no SRP, read-only.
2. **Account login.** SRP authentication, then Argon2id key derivation and the
   normal Ente key hierarchy. Same decryption code as phase 1.

Phase 1 is the deliverable that makes Ente visible in the web app. Phase 2 is a
separate project and must not gate phase 1.

## Why not the existing provider interface

`app/integrations/{provider}.py` (`connect()`, `list_assets()`, `sync()`) assumes
the server can read assets. Under client-side custody the server cannot, so an
`ente.py` provider module would be a stub that lies about what it can do.

What phase 1 reuses instead:

- `Media.external_provider` is a free-form `String(50)` (documented as
  `'immich'`, `'jellyfin'`), and `external_asset_id` / `external_url` /
  `external_metadata` already exist. **Media rows need no migration.**
- `Integration.provider` is also `String(50)`, so adding `ENTE = "ente"` to the
  `IntegrationProvider` enum costs **no database migration**.
- The settings surface already has a Providers page
  (`frontend/src/features/settings/settingsNav.ts`, `.../integrations/`), which
  is where the Ente entry belongs.

## Licence boundary — read this before writing code

| | licence |
|---|---|
| this fork | PolyForm Noncommercial 1.0.0 (inherited; keep `LICENSE.md` intact) |
| Ente | AGPL-3.0 |

**Do not copy Ente source into this tree.** Not their TypeScript crypto, not
their Rust/wasm prelogin module, not their Go handlers. AGPL-3.0 code cannot be
combined with a PolyForm-Noncommercial project in either direction.

The primitives are standard libsodium and the *format* is not the code:

- `libsodium-wrappers` (ISC) — compatible, and the only crypto dependency this
  needs.
- Argon2id via `crypto_pwhash`; `crypto_secretbox` (XSalsa20-Poly1305) for key
  and metadata blobs; `crypto_secretstream_xchacha20poly1305` for file content
  and thumbnails.

Read Ente's code to learn the format; write our own against the primitives. If
this ever stops being personal, get real advice before shipping.

## Phase 1 — public album link

### Flow

1. The user creates a **public album** in Ente and copies its link. The link has
   the form `https://<ente-host>/...?t=<album-token>#<album-key>` — the token in
   the query, the key in the fragment.
2. In journiv: **Settings → Providers → Ente**, the user pastes the link.
   - The browser splits it. **The token is sent to the server; the fragment is
     not.** The fragment is kept in the browser only.
3. The picker lists the album's assets (metadata decrypted locally) and attaches
   the chosen ones to the moment.
4. Each attachment becomes a `Media` row with `external_provider = "ente"`,
   `external_asset_id = <file id>`, and the album token in
   `external_metadata` (or `external_url`). **No key, ever.**
5. Rendering: the browser fetches the encrypted thumbnail, decrypts it in a Web
   Worker, and draws a `blob:` URL.

### What lives where

| datum | server | browser |
|---|---|---|
| album token | yes | yes |
| album key (fragment) | **never** | yes |
| file ids | yes | yes |
| decrypted metadata (titles, dates) | no | derived, not persisted |
| decrypted thumbnails | no | memory only |

### Endpoints (museum, verified against the server source)

- `GET /api/v1/public-collection/info` — collection summary
- `GET /api/v1/public-collection/diff` — file list
- `GET /api/v1/public-collection/files/thumbnail/v3/:fileID` — encrypted thumb
- `GET /api/v1/public-collection/files/download/v3/:fileID` — encrypted original
- `GET /api/v1/public-collection/files/data/fetch` — file metadata blobs

Auth is the album token (`auth.GetAccessToken`); public collections may also
require a link device token. **CORS is not an obstacle:** museum reflects the
request `Origin` (`Access-Control-Allow-Origin: <origin>`, credentials allowed,
`X-Auth-*` in the allow-headers list), so the browser can call museum directly
and the journiv server never proxies media.

### Crypto for this phase

1. `albumKey` = base64url-decoded fragment.
2. Collection metadata: `crypto_secretbox_open_easy` with `albumKey` over
   `{encryptedData, decryptionHeader}`.
3. Each file entry carries its own wrapped key; unwrap with the collection key.
4. Thumbnail/original: `crypto_secretstream_xchacha20poly1305_init_pull` with the
   file key, then pull chunks to `TAG_FINAL`.

### Acceptance criteria

- A passwordless public album can be linked from Settings and survives a reload.
- The picker shows decrypted thumbnails; attaching one creates a `Media` row
  with `external_provider = "ente"` and no key in it.
- The moment gallery renders the attached photo after a full page reload.
- `grep -r "<fragment>" ` over the server's DB/logs finds nothing.
- The server can be stopped after linking and the picker still shows its cached
  album list (link is a server-side reference, thumbnails come from museum).

Rendering limits (phase 1, deliberate): Ente rows carry no signed URLs, so the
full-screen lightbox (keyed on signed URLs) does not open for them — the
gallery shows the decrypted thumbnail inline instead. Videos render as their
decrypted poster thumbnail, not playable; audio as a tile. Full-file decrypt
(`download/{id}`) is phase 2. The workspace Media grid renders Ente rows the
same way (decrypted thumbnail via the shared worker, locked tile when the
album is not linked in that tab); `MediaLibraryItem.origin` carries the
`ente` marker so the grid can tell them apart from broken signed URLs.

### Known limitations (state them, do not hide them)

- Read-only. No upload, no album creation, no deletes.
- Password-protected links are out of scope for phase 1 (`/file-link/pass-info`
  and `/verify-password` exist; wire them later).
- The key is per browser. A second device sees the media rows and prompts to
  re-link the album. That is the custody model working, not a bug.
- Video is out of scope for phase 1 (same secretstream, larger surface).

## Phase 2 — account login

- SRP-6a against museum (`/users/srp/*`), producing the auth token. Ente's own
  implementation is a wasm module; ours must be a spec implementation.
- `crypto_pwhash` (Argon2id) with the server-provided `opsLimit`/`memLimit` to
  derive the KEK; unwrap the master key; unwrap collection keys; unwrap file
  keys.
- The auth token may be held in the browser and sent per request. The master key
  must not be persisted server-side; if persisted at all, it is in the browser
  and behind an explicit "remember on this device" opt-in.

Acceptance: sign in, browse all albums, attach a photo, and prove the server
never receives the password, the master key, or a decrypted byte.

## Security requirements (both phases)

- Decrypt in a Web Worker; never on the main thread.
- Keys in memory only by default. Any persistence is opt-in, browser-side, and
  documented.
- Never put the key in a URL that reaches the server, a request body, a log
  line, an error report, or analytics.
- Revoke `blob:` URLs on unmount. Decrypted thumbnails are memory-only.
- If a CSP is introduced, `img-src` needs `blob:`; do not widen `connect-src`
  beyond the configured Ente origin.
- The server never fetches Ente media. If a future change wants a proxy, it is
  a custody decision and needs its own record.

## Testing without personal photos

Do not commit real photographs, and do not depend on Ente's code to build
fixtures. Write a small generator (libsodium in a script or a test helper) that
produces a synthetic album: a known key, a secretbox-wrapped collection blob, a
few secretstream-encrypted 1×1 PNGs. The browser-side test decrypts those and
asserts the bytes. The generator is ours, so the licence question does not
arise.

## Android (journoid) — later, and separately

The web implementation cannot be reused. journoid needs the same crypto in
Kotlin (libsodium via JNI, an SRP-6a library, Argon2), which is a project of its
own. Two rules when it happens:

- journoid must not depend on a fork-only server endpoint without capability
  detection, or it stops working against a stock journiv.
- The client repo is GPLv3; no code from this fork may cross into it. The wire
  format is shared, the source is not.

## Open questions

1. Album binding: global (one list of linked albums, like Immich) or per
   journal? Global is simpler and matches the picker; per journal needs a
   column and a UI.
2. Where the album list lives: a small `ente_album` table (one migration) or a
   JSON column on `Journal`. Recommend the table — the token is a credential and
   belongs in a typed row, not a bag.
3. "Remember on this device" for the key: IndexedDB or re-paste per session.
   Default to re-paste; the feature can be added once the flow is proven.
4. Thumbnail caching: memory only in phase 1; if it moves to IndexedDB, that is
   plaintext on disk and needs a decision.

## Addendum 2026-12-11 — review corrected two claims; architecture changed to a ciphertext proxy

A read-only review of the first implementation (model
`nvidia/moonshotai/kimi-k3.1-pro`, checked against the ente-io/ente source)
corrected two claims in the Phase 1 section above and forced one design
change. This addendum records them; the older text is kept as history.

1. **The browser cannot call museum directly.** Museum's
   `CollectionLinkMiddleware.validateOrigin` admits only Ente's own app
   origins, loopback, or the album owner's configured custom domain —
   reflected `Access-Control-Allow-Origin` is not authorization. A journiv
   origin is rejected, so the "CORS is not an obstacle" paragraph above is
   wrong for any ordinary deployment. **Change:** the browser calls
   journiv's same-origin proxy (`GET /api/v1/integrations/ente/{diff,
   preview/{id}, download/{id}}`), which forwards to museum with the stored
   album token. This is still custody-safe: the proxy moves ciphertext and
   the token only; the collection key never leaves the browser, so the
   "keys never leave the browser" decision stands. The "server never fetches
   Ente media" line is amended to "server never fetches *decryptable* Ente
   media".
2. **The link's origin is not the museum API origin.** Share links point at
   the public-albums web app; museum is a separate host (ente.photos runs
   albums and api apart; self-hosted quickstart uses :3002 vs :8080). The
   museum origin is therefore instance config (`ENTE_BASE_URL`, admin-only
   override as for Immich), never derived from the pasted link.
3. **Endpoint paths corrected** (verified against museum's router): the
   public-collection routes are mounted at the **root**, not `/api/v1`:
   `GET /public-collection/info`, `GET /public-collection/diff?sinceTime=`,
   `GET /public-collection/files/preview/:id` (307 to a CDN),
   `GET /public-collection/files/download/:id`. The device-token request
   header is `X-Auth-Link-Device-Token`; the SSRF guard strips
   `X-Auth-Access-Token` on cross-host redirects so the album token never
   follows the preview 307 to the CDN.
4. **The fragment is base58 of the raw 32-byte key** (legacy: 64-char hex),
   not base64url as the Phase 1 crypto list said. Diff pages cap at ~2500
   rows (`hasMore`), so the client loops with `sinceTime` = greatest
   `updationTime` seen.

Enforcement added in code: `extract_album_token()` refuses a share link that
still carries its `#fragment` (a client bug must fail loudly, not store the
key), and the collection key and every file key are non-enumerable
properties, so `JSON.stringify` cannot leak them.
