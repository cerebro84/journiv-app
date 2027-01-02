# Patches carried by this fork

This is a **personal fork** of [`journiv/journiv-app`](https://github.com/journiv/journiv-app).
It is not a community fork and does not accept contributions.

Upstream's last tagged release is `v0.1.0-beta.33` (`624b0c9`, 2026-12-23);
`main` carries 19 untagged mobile-app commits after it (2026-12-24 →
2027-01-01, see the seam map below). A number of PRs and issues sit
unanswered. This file records what we carry, so the delta is legible instead
of being buried in branches.

## Base

| | |
|---|---|
| base tag | `v0.1.0-beta.33` (since 2026-12-27; before that `v0.1.0-beta.31`) |
| base commit | `624b0c9` — 2026-12-23 (previous base `a45cced` — 2026-12-19) |
| `main` | upstream beta.33 + `feat/ente` + the entrypoint hybrid (merge `d1d1660`, verified: `CHECK_VITEST=1 scripts/check.sh` green, full backend unit suite 1847 passed/69 skipped before the access-layer fix and focused integrations + access guards + snapshot 262 passed after it, Ente vitest surface 202 passed); upstream syncs land here first, carried patches re-applied on top |

## Carried patches

| branch | what | upstream |
|---|---|---|
| `fix/entrypoint-honour-compose-command` | `docker-entrypoint.sh` discards the compose `command` for `celery-worker` / `celery-beat`, so the worker boots with the entrypoint's defaults | issue #693, PR #694 — closed upstream unmerged 2026-12-13 (contributor assignment terms; superseded by #743 in beta.28). Fork `main` carries #743's worker logic (options after `worker` appended to env-bounded defaults) plus the PR's beat guard since 2026-12-16; branch deleted as superseded |
| `feat/ente` | Ente integration, client-side key custody — see [`docs/ente-integration.md`](docs/ente-integration.md). Phase 1: public-album links; phase 2a: SRP account sign-in; phase 2b: decrypt in one shared worker; phase 2c: opt-in "remember this device" (token + ciphertext-only keyAttributes on disk, password to unlock) with server-side revocation on sign out — the browser holds the key, the server proxies ciphertext only (`/api/v1/integrations/ente/*`) | none; not proposed upstream |

## Updating from upstream

```sh
git remote add upstream https://github.com/journiv/journiv-app.git  # once
git fetch upstream --tags

git checkout feat/ente
git rebase v0.1.0-beta.XX      # the new tag, not main
```

Rebase each patch branch onto the tag it was written for. Do not merge `main`
into a patch branch: a tag is a fixed point, `main` is not.

**beta.31 sync notes (2026-12-20, merge `d4f3039`):** upstream beta.31 added
Lingui i18n (German locale) — most user-facing strings moved into
`t`/`msg`/`<Trans>` macros and some components were refactored (shared
`StatusPill`/`StatusView`). Resolving meant keeping upstream's i18n-ified
structure and re-applying the fork's Ente delta in the same macro style, then
running `npm run i18n:extract` so the new Ente message ids reach the catalogs.
Fork-only Ente files (`useEnteAttachments.ts`, `EntePickerDialog.tsx` and
friends) merged cleanly but still carry plain-English strings — they render
untranslated; give them a lingui pass if German matters. The entrypoint hybrid
survived; upstream's `JOURNIV_SYNC_ROOT` mkdir merged in additively. The sync
also implemented the export marker decision (see `feat/ente` specifics):
server-side exports render a visible marker for Ente rows.

**beta.33 sync notes (2026-12-27, merge `d1d1660`):** upstream beta.32/33
added shared journals and the `app/core/access` layer (two migrations; the
database will not start on beta.31 afterwards), server support for the mobile
app (refresh-token versioning, mobile CORS/OIDC, idempotency keys, instance
capabilities), entry favorites, clip deletion, reorderable activities, EXIF
suggestions, PDF date ranges, HEIC WebP vault copies and seven migrations in
all. Resolution kept the upstream refactors and re-applied the Ente delta:
`PDFMediaSources` keeps its owner-aware `_files`/`_immich_assets` sets plus
the `_markers` registry and `add_ente_marker`; `get_media_signed` keeps the
Ente 404 beside the per-author Immich lookup; the Immich picker combines the
Ente tab/album controls with the new date filter (tab switches still clear the
selection); `MomentMediaGallery` follows upstream's removed `moment` prop
(fork Ente test updated). Locale catalogs auto-merged cleanly; `i18n:check`
is green. The new access guards are a gate trap: `attach-ente` now checks the
moment with `get_editable_moment`, `/integrations/ente/media` uses
`media_authored_by`, and `POST /api/v1/media/attach-ente` is classified
`moment:author` in `tests/unit/core/access/access_content_routes.py` — without
those, `test_access_guards.py` fails. Upstream added Plus-only sharing routes
(`/api/v1/plus/sharing/journals/{journal_id}/members|activity`) to the spec;
the OpenAPI merge took the merged backend dump (179 paths, 226 schemas) plus
14 missing upstream paths and 21 schemas.

**OpenAPI regeneration after a sync (2026-12-16, beta.30):** do NOT run
`api:pull` against a fork server — the fork has no `plus_features.so`, so
its own `/openapi.json` omits every Plus route (Atlas, publish, plus
analytics) and the generated client would silently lose them. Instead:

1. Dump the merged backend's spec: `python -c "import json; from app.main
   import app; print(json.dumps(app.openapi()))"` in the lockfile venv.
2. Merge in the upstream tag's `frontend/openapi/openapi.json` **only the
   paths/schemas the fork dump lacks** (base = fork dump, so fork-modified
   shared schemas — `InstanceConfigResponse.ente_base_url`,
   `IntegrationProvider='ente'`, `MediaLibraryItem.origin` — survive).
3. `npm run api:generate`.

The beta.30 merge commit `2775a02` did exactly this; `api:check` stays
green because it regenerates from the committed spec, not from a pull.
Note the `libsodium-wrappers-sumo` 0.7.15 pin is wrapper-only (0.7.16's
ESM entry was broken); `libsodium-sumo` itself floats within `^0.7.15`
(currently 0.7.16) exactly as in the tested baseline.

## Seam map — fork hunks in upstream files (beta.33 base)

At base `624b0c9` the delta is 44 fork-only files — upstream has no such
files, so they never conflict — plus **50 upstream files carrying fork
hunks**, the only real conflict surface: 17 backend, 26 frontend, 6 backend
test files, 1 entrypoint. The untagged upstream mobile wave (19 commits,
2026-12-24 → 2027-01-01) touched **zero** backend files and no
`openapi.json`, so backend conflict cost this round would have been nil; the
pain concentrates in the frontend provider seams. This is the per-file
checklist for the next rebase: what each hunk does, and what a resolution
must preserve. Re-verify the counts after every sync. `git rerere` +
`rerere.autoUpdate` are enabled (2027-01-02); keeping hunks
one-seam-per-commit lets learned resolutions replay.

### Mechanical — resolve by regeneration, never hand-merge (9 files)

| file | fork content | resolution |
|---|---|---|
| `frontend/openapi/openapi.json` | ente paths/schemas merged into the spec | the merge recipe above, then `npm run api:generate` |
| `frontend/src/api/generated/*` (3 files) | regenerated client | regenerate from the merged spec |
| `frontend/package.json` + `package-lock.json` | `bs58`; `libsodium-wrappers-sumo` pinned `0.7.15` | keep the pin (0.7.16's ESM entry is broken); take upstream's other dep changes; rebuild the lock |
| `frontend/src/locales/{de,en,pseudo}.po` | Ente message ids | `npm run i18n:extract`; German pass for new ids if it matters |

### Semi-mechanical — generated surface plus hand-written wrappers (2 files)

| file | fork content | a resolution must preserve |
|---|---|---|
| `frontend/src/api/client/api.ts` | regenerated client **plus** four hand-written `api`-object wrappers (`enteStatus`, `connectEnte`, `disconnectEnte`, `attachEnte`) | regenerate from the merged spec, then re-add the wrappers — the underlying generated functions come back on their own, the `api` object methods do not |
| `frontend/src/api/query/options.ts` | `enteStatusQuery` | `retry: false`; shares the `integrationStatus("ente")` query key |

### Backend — 17 files (upstream-stable as of the mobile wave)

| file | hunk | a resolution must preserve |
|---|---|---|
| `app/core/config.py` | `ente_base_url` setting | the field name is wired to env + instance config |
| `app/models/integration.py` | `ENTE = "ente"` in `IntegrationProvider` | column is `String(50)` — no migration |
| `app/schemas/entry.py` | `MediaOrigin.source` Literal gains `"ente"` | fork-only value; upstream cannot collide |
| `app/schemas/instance.py` | `InstanceConfigResponse.ente_base_url` | — |
| `app/schemas/media.py` | `EnteAttach*`, `EnteMediaRef*`/List appended after `ImmichImportRequest` | no key material in any field (custody boundary) |
| `app/schemas/media_library.py` | `MediaLibraryItem.origin: Optional[MediaOrigin]` | the frontend dispatches every ente tile on it |
| `app/api/v1/endpoints/instance_config.py` | expose `ente_base_url` | — |
| `app/api/v1/endpoints/media.py` | (a) ente 404 in `get_media_signed`; (b) `POST /attach-ente` appended at end of file | (a) stays **before** the Immich per-author lookup; (b) gate = active row **or** `ENTE_BASE_URL`, `get_editable_moment` check, `external_metadata=None`, `upload_status=COMPLETED` |
| `app/core/media_signing.py` | ente branch in `attach_signed_urls`; fallback guard in `attach_signed_urls_with_original_fallback` | ente rows never get signed URLs; early return before the `file_path` branch |
| `app/core/ssrf_guard.py` | `x-auth-access-token`, `x-auth-token` join `_CROSS_HOST_STRIPPED_HEADERS` | both headers — the album token *and* the account bearer must not follow a redirect off-museum |
| `app/integrations/router.py` | `from app.integrations import ente` import; ~558-line append-only block after `proxy_original` (proxy + account/login/logout routes, museum-dead-token logic) | the import is the `NameError` fix — never drop it; the block is append-only, so on conflict re-append |
| `app/integrations/service.py` | `PROVIDER_REGISTRY` entry; default base url; ente credential branch in `connect_integration`; `fetch_ente_diff`/`fetch_ente_file` appended | `api_key` is never valid for ente; the `#key`-fragment rejection itself lives in fork-only `ente.py` (`extract_album_token`) — `service.py` only calls it |
| `app/services/pdf_media.py` | marker SVG + `ENTE_MARKER_URL`; `_markers` registry + `add_ente_marker()`; resolver branch | the `_files`/`_immich_assets` sets stay intact |
| `app/services/pdf_service.py` | ente check → `sources.add_ente_marker()` | visible marker, not silent omission (addendum 2026-12-20) |
| `app/services/markdown_vault/builder.py` | `is_ente_media` filter + marker `TrailingMediaEntry` + warning | same |
| `app/services/markdown_vault/media.py` | `is_ente_media()` helper | — |
| `app/services/media_service.py` | `origin=signed.origin` passthrough in the library listing | — |

### Frontend provider seams — the hand-woven pain (15 files)

| file | hunk | a resolution must preserve |
|---|---|---|
| `features/editor/EntryEditorPage.tsx` | 6 hunks: imports; availability gate (status query + live browser account); picker-open dispatch; `attachFromEnte`; `ente` prop into the Immich picker | availability = server row **or** (instance-configured **and** live browser account); attach errors via `mapEnteAttachError` |
| `components/journiv/MomentMediaGallery.tsx` | 5 hunks: `origin` dispatch in `MediaItem` → `EnteMediaItem` (+183, incl. the self-contained overlay viewer), in `TrayTile` → `EnteTrayTile` (+61) | dispatch keyed on `item.origin?.source === "ente"` — a fork-only field upstream cannot refactor away; locked tile, never broken-image |
| `features/media/MediaPane.tsx` | 4 hunks: imports; `origin` dispatch in `MediaTile` **before** the audio branch; `EnteTileContent` (+50) appended | same dispatch key; the grid must not read an ente row as a broken signed URL |
| `editor/immich/ImmichPickerDialog.tsx` | `ente?: { onPick }` prop; `"ente"` tab; `useEnteAssetSource`; `confirmEnte` | every tab switch clears `selectedIds` (beta.33 date-filter interplay) |
| `integrations/providers.ts` | `IntegrationProviderId` gains `"ente"`; catalogue entry | this **is** upstream's provider registry — the best seam in the set |
| `integrations/IntegrationsPage.tsx` | detail swap: immich / ente (`EnteConnectForm`, `EnteAccountForm` — fork-only files) / catalogue fallback | unknown providers still redirect to the catalogue |
| `integrations/IntegrationsCatalogue.tsx` | per-provider `configuredFor`/`statusFor`; `signedIn` passthrough | account sign-in is browser-side only — the catalogue must not report "Not connected" |
| `integrations/IntegrationStatusPill.tsx` | `signedIn` prop | — |
| `settings/SettingsModal.tsx` | detail title from `INTEGRATION_PROVIDERS` via `useParams` | `matchRoute` carries no params at runtime — keep `useParams` |
| `app/router/index.tsx` | provider sub-route validation accepts `"ente"` | unknown providers still redirect |
| `features/media/assetGrid.css` | picker album-row + sort-select classes | — |
| `EntryEditorPage.immich.test.tsx` | api-mock gains `enteStatus` | wiring — stays (the editor now calls it) |
| `integrations/IntegrationsPage.test.tsx` | api-mock keys + `enteDisconnected` fixture + 25 s timeout | wiring — stays |
| `editor/immich/ImmichPickerDialog.test.tsx` | +100 lines: ente-tab behaviour | move candidate — render the same component from a fork-only test file |
| `features/media/MediaPane.test.tsx` | +23 lines: ente tile behaviour | move candidate |

### Backend tests — 6 files

| file | hunk | note |
|---|---|---|
| `tests/unit/core/access/access_content_routes.py` | 1 line: `attach-ente` → `moment:author` in `CONTENT_ROUTES` | **stays** — the classification must live in upstream's table or `test_access_guards.py` fails (gate trap) |
| `tests/unit/core/test_media_signing.py`; `tests/unit/services/{test_markdown_vault_builder,test_markdown_vault_media,test_pdf_media,test_pdf_service_media_resolution}.py` | fork assertions appended (+~190 lines in all) | move candidates: same fixtures, fork-only files (e.g. `tests/unit/fork/`), zero future conflict |

### Entrypoint

| file | hunk | note |
|---|---|---|
| `scripts/docker-entrypoint.sh` | worker guard (#694) + beat guard; custom `celery` commands run via `"$PYTHON" -m celery` | verify in the built image, not a PATH stub (AGENTS.md trap) |

### Re-seam target for the beta.34 sync

Do it on re-apply day, when the files are open anyway: introduce a fork-owned
registry (`src/fork/mediaProviders.ts` — availability, picker tab, tile
renderer behind one interface) and reduce the editor/gallery/pane hunks to
one-line dispatch lookups; move behaviour tests to fork-only files. Upstream's
own precedents for the shape: `providers.ts` (the registry they document) and
the new `src/platform/` capability layer. Target: host files carrying fork
hunks 50 → ~35, the residue mostly mechanical.

## Rules

1. **Keep `LICENSE.md` intact.** PolyForm Noncommercial 1.0.0 — personal and
   noncommercial use. Commercial use needs a licence from the copyright holder.
2. **No code from journoid** (the Android client). That repo is GPLv3; its
   copyleft cannot be combined with this licence, in either direction. The HTTP
   API is the interface between them, and that is the whole interface.
3. **No code from Ente.** Ente is AGPL-3.0; see the licence section of
   `docs/ente-integration.md`. The format may be followed, the source may not be
   copied.
4. **Incoming code is read before it is merged.** If a patch is lifted from an
   upstream PR, review it as if it were a stranger's commit to a service holding
   the journal — because it is.
5. Every patch branch states its own verify command in its PR description or
   commit message. `pytest` is the floor, not the whole gate.

## Deploying this fork

The compose file is already fork-ready: `image: ${JOURNIV_APP_IMAGE:-...}`, so
set `JOURNIV_APP_IMAGE` to the built image.

- **Migrations run on start.** `scripts/docker-entrypoint.sh` runs
  `alembic upgrade head` for the `app` role before Gunicorn. Take a `pg_dump`
  before the first fork deploy and before any release that carries a migration.
- **Build the image elsewhere.** The Dockerfile builds the frontend on
  `node:24` and the backend with `uv` plus `ffmpeg`/`libheif` build deps; build
  in CI and pull on the host.
- **Roll back by pinning.** `JOURNIV_APP_IMAGE` back to the upstream digest is
  the rollback, as long as the schema change is additive.

### `feat/ente` specifics

- Frontend: `frontend/src/lib/ente/` (link parsing, libsodium crypto, proxy
  client, album loading). Deps `bs58`, `libsodium-wrappers-sumo` pinned
  `0.7.15` (0.7.16's ESM entry imports a missing wasm module). 93 vitest
  tests in `src/lib/ente` (125 across the ente surface); `tsc`, biome and the
  design-system check clean.
- Backend: `ENTE = "ente"` in `IntegrationProvider` (the column is free-form
  `String(50)`, no migration), `ENTE_BASE_URL` in settings (museum origin;
  admin-only override as for Immich), `app/integrations/ente.py` plus
  `/ente/{diff,preview/{id},download/{id}}` in the integrations router.
  `X-Auth-Access-Token` added to the SSRF guard's cross-host stripped
  headers so the album token never follows a preview 307 to the CDN.
- **No schema migration** — the album token is stored encrypted in the
  existing `Integration.access_token_encrypted`.
- Picker + attach (phase 1 complete): the editor's media picker gains an
  "Ente" tab (thumbnails decrypted in a Web Worker from proxy ciphertext),
  and `POST /api/v1/media/attach-ente` stores `external_provider="ente"`
  reference rows — the request carries only museum file ids + browser-
  decrypted metadata, never the key. `MediaOrigin.source` gains `"ente"`;
  ente rows get no signed URLs (`attach_signed_urls` nulls them).
- Attach gate + editor availability (2026-12-15, live-museum test): account
  sign-in is browser-side only, so it can never create the server
  `Integration` row the phase‑1 gate required — the Ente tab stayed hidden
  and attach refused with 400 for every account-mode user. The editor now
  also counts a live browser account session as Ente-available, and
  `attach-ente` accepts either an active row **or** an instance-level
  `ENTE_BASE_URL` (it stores ids only; rendering still needs the browser's
  Ente session). The proxy client also surfaces the backend's error detail
  now, so a wrong Ente password reads as such instead of `answered 401`.
  Hidden collections (`visibility: 2`, incl. the default `.hidden` album)
  are excluded in `loadAccountAlbums` — picker and gallery index alike —
  and albums sort newest‑updation first so the picker's default is the
  active camera album, not the oldest collection.
- Rendering: the moment gallery and the workspace Media grid both render
  ente rows via `useEnteMediaPreview` (decrypted thumbnail from proxy
  ciphertext on the shared worker; locked tile when the album is not
  linked in that tab). `MediaLibraryItem.origin` carries the marker so
  the grid does not mistake an ente row for a broken signed URL. No
  full-screen lightbox for ente rows — the viewer is keyed on signed
  URLs and ente rows have none.
- Account login (phase 2a) landed: SRP-6a over BigInt (4096-bit group,
  the three Ente wire quirks encoded and pinned by an independent
  fake-museum test), KEK via Argon2id on a worker with the server's own
  params, master key + owned-collection keys unwrapped client-side,
  TOTP second factor via the sealed-token path. The browser holds the
  museum token and sends it as `X-Auth-Token` per request; the proxy
  forwards and stores nothing (`/integrations/ente/account/*`), and the
  header joins the SSRF guard's cross-host stripped set. srpM2 is
  verified client-side (mutual auth). Phase 2b (full-file decrypt +
  self-contained overlay viewer, decrypt-on-demand, session-scoped
  caches) landed and reviewed. Phase 2c landed as the documented custody
  decision (reviewed SOUND over four revisions — see
  `docs/ente-integration.md` for what the reviews changed):
  "remember this device" (opt-in) persists the museum token and
  the ciphertext-only keyAttributes in `localStorage`; the master key,
  KEK and password never reach durable storage, and reopening asks for
  the password once to re-derive the KEK and unwrap the key into that
  tab. Sign out calls museum's `/users/logout` (best-effort) so the
  session token is revoked server-side before both stores are cleared;
  forgetting a locked device revokes its recorded token too: the token is
  parked in the tab before the request and dropped only once museum
  confirms, so an unreachable server or a failed call leaves a warning with a
  retry. The record itself is dropped once the park is **durable** (not only
  once the revocation is confirmed): the retry then lives in the parked list,
  which is `sessionStorage`, so closing the tab loses it and the honest advice
  is "revoke that session in Ente". A failed Sign out parks its own token the
  same way, and a retry answered by museum's own "invalid token"/"token
  expired" 401 means the token is already dead — the proxy reports that as
  success, because it is the state the caller wanted. A bare 401 is not
  enough: museum also says "missing token" when the header was stripped, and a
  proxy in front of it emits 401s of its own, so only an error body museum
  itself wrote counts; everything else stays unconfirmed and retryable. A
  container run of `tests/unit/integrations` then caught a phase-2a bug
  no test had touched: `app/integrations/router.py` used `ente.*` in
  every account route without importing the module (`NameError` on the
  first request). Fixed, with the logout route exercised for real.
- **Server-side exports skip Ente media with a visible marker** (decision
  2026-12-20, ahead of the beta.31 sync — see the addendum in
  `docs/ente-integration.md`): PDF export, Markdown vault export and
  Markdown Sync emit a marker naming Ente and the browser-side custody
  reason instead of the media bytes, which the server cannot hold. Silent
  omission is not acceptable; implement and test during the sync.
- Backend changes are verified in CI only; the host has no `uv`/`pip`.
  Frontend suites are load-sensitive: a run of `src/features/settings` on a
  loaded host (load avg ~16) failed 23 tests across UsersPage, ProfilePage,
  SecurityPage, AppearancePage, HelpPage and ExportPage, and the same single
  file failed again on a **stashed clean HEAD** — so a red settings run is not
  a regression until a control run says it is. The ente surface is run with
  `--maxWorkers=1` and a 90 s timeout for the same reason.
  Running backend tests locally needs `--asyncio-mode=auto` spelled out when
  `-o addopts=''` is used to skip coverage: that flag lives in `addopts`, and
  dropping `addopts` silently turns every `async def` test into "async
  functions are not natively supported".
  Import-time bugs an ephemeral run catches are worth its cost: the
  phase-2a account routes referenced `ente` in `app/integrations/router.py`
  without importing it, and only a throwaway `python:3.12` container run
  showed it (`NameError` on the first account request no test made).
