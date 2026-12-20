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
decrypted poster thumbnail, not playable; audio as a tile. The workspace Media
grid renders Ente rows the same way (decrypted thumbnail via the shared
worker, locked tile when the album is not linked in that tab);
`MediaLibraryItem.origin` carries the `ente` marker so the grid can tell them
apart from broken signed URLs.

Phase 2b (landed): clicking a ready Ente **image** decrypts the ORIGINAL on
demand (`download/{id}` + `file.decryptionHeader` + the per-file key — the
same secretstream scheme as thumbnails) and opens it in a self-contained
full-screen overlay (`.jv-ente-viewer`), not the shared lightbox — the
lightbox's slides are keyed on signed URLs, and an on-demand decrypt cannot
preload a slide list; cross-slide navigation between Ente and signed rows
stays a future phase. The decrypted original's `blob:` URL lives for the
tab (the plaintext bytes sit in the shared worker's file cache anyway).
A format the browser cannot render (HEIC, for one) surfaces as an inline
error. Videos keep the poster-only rendering for now — the original would
decrypt identically, but playback support varies by container, and the
overlay's error path would be the common case for HEIC-derived mov files.

### Known limitations (state them, do not hide them)

- Read-only. No upload, no album creation, no deletes.
- Password-protected links are out of scope for phase 1 (`/file-link/pass-info`
  and `/verify-password` exist; wire them later).
- The key is per browser. A second device sees the media rows and prompts to
  re-link the album. That is the custody model working, not a bug.
- Video is out of scope for phase 1 (same secretstream, larger surface).

## Phase 2 — account login

Phase 1 reads one album through a share link. Phase 2 signs in with the
Ente **account**, which unlocks every owned album and full-file decrypt.
Everything below was verified against Ente's own source
(`web/packages/accounts`, `rust/crates/{accounts,core,collections}`); cite
it, do not re-derive it.

### Custody model (what crosses the proxy, and what never does)

- The password never leaves the browser, and museum never receives it
  either — that is what SRP is for. Only the SRP handshake messages
  (`srpA`, `srpM1`) cross journiv's proxy.
- The KEK and master key never leave the browser. Journiv stores **no
  key material**: it forwards ciphertext plus the `X-Auth-Token` header
  the browser supplies per request, and persists nothing new. If the
  account is later disconnected there is no secret to purge.
- The museum auth token crosses the proxy on every request (same shape as
  phase 1's album token, different header: `X-Auth-Token`, not
  `X-Auth-Access-Token`). Held in `sessionStorage` like the album key —
  it dies with the tab and a reload re-uses it. With "Remember this
  device" on, the token and the ciphertext `keyAttributes` also persist
  in `localStorage`; **the master key never does** — see the phase 2c
  decision below.

### The wire chain, step by step

1. `GET /users/srp/attributes?email=<email>` → `{ srpUserID, srpSalt,
   memLimit, opsLimit, kekSalt, isEmailMFAEnabled }` (404 = no account
   with that email).
2. **KEK** = `crypto_pwhash` (Argon2id v0x13, `p=1`, 32-byte output),
   password + `kekSalt`, with the server's own `memLimit`/`opsLimit`.
   This is byte-identical to libsodium's `crypto_pwhash` with
   `ALG_ARGON2ID13` — verified in
   `rust/crates/core/src/crypto/argon.rs:78-101` — so our existing
   `libsodium-wrappers-sumo` computes it directly. Ente's servers accept
   up to 1 GiB / 4 ops ("sensitive"); the adaptive fallback that halves
   memory and doubles ops (`argon.rs:129-187`) exists for **signup on
   memory-constrained devices only** — at login the stored params must
   be used verbatim, and a browser that cannot allocate them fails to
   log in on that device. Accept that; document it in the UI.
3. **login key** = first 16 bytes of
   `crypto_kdf_derive_from_key(32, 1, "loginctx", KEK)` (BLAKE2b subkey,
   `rust/crates/core/src/crypto/kdf.rs`).
4. **SRP-6a**, 4096-bit group, SHA-256 (`rust/crates/accounts/src/auth/srp.rs`):
   `POST /users/srp/create-session {srpUserID, srpA}` → `{sessionID,
   srpB}`; then `POST /users/srp/verify-session {sessionID, srpUserID,
   srpM1}` → `{srpM2, id, keyAttributes?, token?/encryptedToken?,
   twoFactorSessionID?}`. Three wire quirks a spec implementation gets
   wrong without this note: `A` is zero-padded to 512 bytes on the wire;
   `M1 = H(A | B | S)` (the Rust `srp` crate's own M1 differs — Ente
   computes it by hand); and the session key is `K = H(S)`, not raw `S`.
   `srpM2 = H(A | M1 | K)` must be verified or the server is not proven.
5. **Master key** = `secretbox_open(keyAttributes.encrypted_key,
   key_decryption_nonce, KEK)`. Never sent anywhere; used only to unwrap
   collection keys.
6. **Collection keys**: `GET /collections/v2?sinceTime=` lists owned
   collections; for an owned one,
   `collectionKey = secretbox_open(encryptedKey, keyDecryptionNonce,
   masterKey)` (`rust/crates/collections/src/lib.rs:8-30`; collections
   owned by *others* use crypto_box sealed keys — out of scope, we only
   attach to the user's own albums).
7. **Files**: `GET /collections/v2/diff?collectionID=&sinceTime=` — same
   row shape phase 1 already consumes (`encryptedKey` per file wrapped
   with the collection key → existing `unwrapFileKey`; metadata via
   secretstream; thumbnails via per-file key + `thumbnail` header).
   **Full-file decrypt** is the same secretstream shape with
   `file.decryptionHeader` over `GET /files/download/:id` — the existing
   `openEncryptedStream` applies unchanged.
8. `encryptedToken` variant: when the response carries `encryptedToken`
   instead of `token`, the token is `secretbox_open(encryptedToken,
   nonce?, loginKey)` — museum withholds it so that only someone who
   completed SRP can read it. Follow
   `web/packages/accounts/services/user.ts` for the exact pairing.
9. **Two-factor**: a `twoFactorSessionID` in the verify-session response
   means login pauses for TOTP (`POST /users/two-factor/verify`).
   Phase 2a supports TOTP or refuses the login with an explicit message
   — decide before building, an account with 2FA enabled must not
   half-login into a state that looks connected but cannot fetch.

### Implementation shape

- `frontend/src/lib/ente/srp.ts`: a spec SRP-6a client over
  `BigInt` (no Ente code — AGPL). Reference vectors: the Rust crate's
  tests plus a live handshake against the self-hosted museum. The three
  wire quirks above get their own tests.
- `frontend/src/lib/ente/account.ts`: the chain above (attributes → KEK →
  login → master key → collection keys), keyed off a reactive store like
  phase 1's `sessionKey.ts`. KDF runs on the existing worker (1 GiB
  Argon2id will stall the main thread otherwise).
- `EnteProxyClient` gains an account mode that sends `X-Auth-Token`; the
  server-side proxy endpoints gain a second auth surface — they must
  accept the browser-supplied token header and forward it, never store
  it. The SSRF guard strips it on cross-host redirects, as it already
  strips `X-Auth-Access-Token`.
- The picker lists all owned albums (collection keys decrypted
  client-side); `download/{id}` behind a full-file viewer is what
  removes the phase-1 "thumbnail only" limit — including video.

### Milestones

- **2a — login + browse (LANDED, reviewed SOUND):** email/password login,
  album list with decrypted names, picker across all owned albums,
  attach. Phase-1 gallery code unchanged (rows carry
  `origin.external_id`; the preview path is identical). The wire chain
  above is implemented in `srp.ts` + `account.ts`; the proxy surface is
  `/integrations/ente/account/*`.
- **2b — full-file decrypt (LANDED, reviewed SOUND):** `download/{id}` +
  a full-screen viewer for ente rows (images; video if the format
  cooperates), removing the phase-1 rendering limits documented above.
- **2c — persistence (LANDED, reviewed SOUND):** the custody decision
  below. No key material at rest; a remembered device needs the password
  to unlock, is opt-in, and sign out revokes the session at museum.
  Four reviewing revisions: the two reviews of the first found that museum
  answers a dead token with 401 (not the zero-row success this file used to
  claim), which made a retry unable to ever clear itself; the fix that
  followed had to be narrowed twice — first to museum's own 401 rather than
  any 401/403, then to the two error bodies museum itself writes (`invalid
  token`, `token expired`), because the status code alone cannot tell it from
  a reverse proxy's 401 or from museum's `missing token`. The rule the whole
  exercise produced: **only a response that names the credential as dead may
  destroy the local handles; anything else parks and warns.**

### Phase 2c custody decision (2026-12-12)

Question: how long may the account's key material live in the browser?

**Decision: the token persists, the key does not.**

- "Remember this device" (a checkbox on the sign-in form, **off by
  default**, and clearable from both the signed-in and the locked
  state — the button stays live even while an unlock is running) writes
  `{email, userId, token, keyAttributes, rememberedAt}` to
  `localStorage` under **one key per token**, `ente:device:<token>` — there is
  no shared record any more, so two sign-ins cannot overwrite each other.
  `keyAttributes` holds **no plaintext key**: `encryptedKey` and
  `encryptedSecretKey` are the master key sealed under the KEK and the
  account secret key sealed under the master key. The other fields are
  not secret at all — `kekSalt`, the two nonces, the public key and the
  Argon2id limits (`GET /users/srp/attributes` answers those for any
  address). So the key material is useless without the password, while
  the token in the same record is neither encrypted nor public: see the
  cost below.
- **The password, KEK, login key and master key reach no durable
  storage** (`localStorage`/IndexedDB). Reopening a tab asks for the
  password once; the KEK is re-derived on the worker from the stored
  Argon2id parameters and unwraps the master key into that tab only,
  exactly as at login. No SRP round-trip and no TOTP: the second factor
  guards issuance of the token the record already holds. The live
  session itself stays `sessionStorage` (2a's policy, tab lifetime —
  including a browser's own session restore).
- **Sign out revokes, then clears.** The form calls museum's
  `/users/logout` for this session, then clears both stores. Offline, the
  local sign-out still completes, but this session's token is **parked** in
  the tab first, so the warning that it may still be valid survives a
  navigation and carries a retry (the same parked list Forget uses). A museum
  retry answered by museum with its own "invalid token" or "token expired" 401
  means the token no longer authenticates — the proxy reports it as success,
  because that is the desired end state. Nothing else is: museum's third 401
  (`missing token`) means the header was stripped in transit, and a proxy in
  front of museum emits 401s of its own, so both stay unconfirmed (park kept,
  warning shown) rather than destroy the local handles on a guess. "Forget this device" drops the
  durable record without touching a live tab session, and is offered in
  both the signed-in and the locked state; when the device is locked
  there is no live session to preserve, so it also revokes the record's
  token at museum, **and waits for the answer**. The token is parked in
  this tab *before* the request (a tab killed mid-request would otherwise
  lose the only handle on a session still open at museum) and removed
  only on confirmation. If museum cannot be reached, the section says
  plainly that the token may still be valid, with a retry; the parked
  list holds every unconfirmed token, so a second failure never
  overwrites a first, and the only thing that removes one is its own
  confirmed revocation — **Sign out does not clear the list**, because it
  revokes this tab's session token and nothing else, and a parked token
  belongs to an earlier session. A profile copied earlier is not revoked
  until a retry succeeds, or until you revoke the session in Ente. Sign
  out has the same exposure and reports it the same way.
- **Rejected: persisting the master key.** Plaintext in `localStorage`
  would turn a copied browser profile or a single same-origin XSS into
  permanent access to the whole library, where the current blast radius
  ends when the tab closes. Wrapping it under a device secret (WebAuthn
  PRF) is a real option, but it is its own milestone with its own
  enrollment UX and review — not a flag on this one.
- **Cost accepted, stated in full:** a copied browser profile gives an
  attacker two things.
  1. **The session token** — a general museum session, so it can read
     and *mutate* the account's files (create, update, trash) until it
     is revoked server-side. "Sign out" now revokes the live session,
     so a *copied value of that same token* stops working too once the
     revocation lands — subject to ente-src's own note that a token may
     stay cached on other instances for up to ~10 minutes. What
     revocation cannot recall is the copy itself, or the ciphertext
     below: a profile copied before the revocation keeps both. Revoke
     the device's sessions in Ente if in doubt.
  2. **An offline password verifier** — `encryptedKey` +
     `keyDecryptionNonce` + the (public) salt and Argon2id params. A
     guess can be checked locally: derive the KEK, attempt
     `secretbox_open`, and a success yields both the password and the
     master key, with no server throttling and no observation. The salt
     and params are public on their own (`GET /users/srp/attributes`
     answers for any address), but the ciphertext is what makes a local
     guess *checkable*, and the ciphertext is part of this record.
     Revoking the token ends server access; it does not erase this
     ciphertext or the guessing surface.
- **What phase 2c actually changes for that verifier:** before it, the
  ciphertext sat on the server and a copied profile carried the token,
  which reached it. 2c moves the existing `encryptedKey` onto the device
  alongside the token, so one copied profile carries both. The guessing
  surface is the sealed key that already existed; what changes is where
  it sits and that a local copy can never be recalled.
- **Why that is still the chosen trade:** the record holds no plaintext
  and no unwrapped key; the alternatives are "do not remember" (one
  click, on the login form) and "wrap the key under a device secret"
  (WebAuthn PRF, a separate milestone). Offline guessing is bounded by
  the password's entropy and the account's Argon2id params — the same
  bound that already applies to the sealed key — and what phase 2c
  adds is that that ciphertext now sits on a device that may be lost or
  copied.

Acceptance: sign in, browse all albums, attach a photo, and prove the
server never receives the password, the KEK, the master key, or a
decrypted byte — same grep-the-proxy-logs proof as phase 1, plus the
SRP handshake messages only ever carry `srpA`/`srpM1`/`srpB`/`srpM2`.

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
3. ~~"Remember on this device" for the key: IndexedDB or re-paste per
   session.~~ **Resolved by phase 2c: neither.** The key is never written at
   rest — the token is, and the password re-derives the key into the tab.
   Album-link keys stay `sessionStorage` (phase 1 policy) because a public
   link has no password to re-derive from, so remembering one would mean
   persisting the key itself.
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

## Addendum 2026-12-20 — server-side exports skip Ente media, with a visible marker

**Decision (made ahead of the beta.31 sync):** every server-side export —
PDF export, Markdown vault export (Obsidian), and Markdown Sync — **skips
Ente media rows and leaves a visible marker in their place.** Silent
omission is not acceptable: a reader of the export must be able to see that
media is missing and why.

**Why this is architectural, not a bug to fix.** Upstream beta.31's export
media resolution (`app/services/pdf_media.py`,
`app/services/markdown_vault/media.py`) knows two kinds of media: local
files and Immich assets (`external_provider == "immich"`). Ente rows are a
third kind the server fundamentally cannot serve: the collection and file
keys never leave the browser (the custody decision above), the proxy moves
ciphertext only, and ente rows carry no signed URLs (`attach_signed_urls`
nulls them). A server-side renderer therefore cannot produce the bytes, and
any export path keyed on signed URLs would emit broken images. The marker
is the honest output.

**Marker requirements** (exact wording settled at implementation time;
these are the constraints):

- Names Ente and states the reason: end-to-end encrypted, decrypts in the
  journiv app only.
- Rendered wherever the media would have appeared: a placeholder tile with
  text in the PDF, a blockquote/callout line in Markdown vault and Sync
  notes.
- One marker per skipped row, so the count of missing media is visible.

Suggested default wording: *"Ente photo — end-to-end encrypted; view in the
journiv app."*

**Implementation during the beta.31 sync:** detect
`external_provider == "ente"` (and `MediaOrigin.source == "ente"` rows) in
the export media resolution — the PDF fetcher's placeholder path and the
vault/sync media resolution — and emit the marker instead of attempting a
fetch. Verify with a test: a journal containing an ente row exports with
the marker present and no fetch attempted for that row.
