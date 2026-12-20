# AGENTS.md

Personal fork of [`journiv/journiv-app`](https://github.com/journiv/journiv-app) — a FastAPI backend + React PWA. Not a community fork; no contributions. PolyForm Noncommercial, keep `LICENSE.md` intact. Host config lives in the user's global `~/.config/opencode/AGENTS.md`; this file is only repo-specific navigation and commands.

## Read these first

- `PATCHES.md` — the delta ledger: base tag, carried patches, upstream-sync recipe, **OpenAPI merge rule** (fork has no Plus `.so`, so never `api:pull` against it; merge the fork dump + upstream's Plus-only additions).
- `docs/ente-integration.md` — Ente milestones (1 public-album links, 2a SRP account sign-in, 2b shared-worker decrypt, 2c "remember this device"), custody boundary and acceptance criteria.
- `docs/ente-custody-state-machine.md` — custody/revocation rules: only a response that names the credential as dead may destroy local handles; anything else parks and warns.
- Live stack: `/home/cerebro84/journiv` (host-managed compose, NOT the journoid Android client at `/home/cerebro84/dev/journiv`). Ops facts and stale-stack gotchas: skill `journiv-ops` in the global config.

## Verify before pushing

Run `scripts/check.sh` (backend integrations + the OpenAPI snapshot test, then frontend `typecheck`, `lint`, `format:check`, `api:check`). Add `CHECK_VITEST=1` for the Ente vitest surface. `FORK_VENV` overrides the backend venv path (default `/tmp/opencode/jv-venv-b30`). Backend deps always come from a throwaway `python:3.12` container with `uv sync --locked`; the host has no `uv`/`pip`.

Traps this file exists to prevent (all hit on this repo):

- Backend pytest needs **`-o addopts='' --asyncio-mode=auto`**: dropping `addopts` skips coverage but also drops `--asyncio-mode=auto` from `pytest.ini`, so every async test errors.
- **npm on PATH** (since node 26, which dropped bundled corepack; `~/.local/bin/npm`).
  `scripts/check.sh` uses corepack where it exists, plain npm otherwise. Still use
  **`npm run typecheck`**, not `npm exec -- tsc`: the latter fetched a placeholder
  package that prints "This is not the tsc command you are looking for".
- Vitest Ente surface is load-sensitive: `--maxWorkers=1 --testTimeout=90000`. A red `src/features/settings` run on a loaded host is not a regression until a clean control run agrees (see PATCHES.md).
- **Any route change must update `frontend/openapi/openapi.json` + `npm run api:generate`** — `tests/unit/test_openapi_snapshot.py` fails otherwise (this happened on main, 2026-12-16). Merge the backend-generated path into the committed spec **without dropping Plus routes/schemas** (see PATCHES.md § OpenAPI regeneration). `api:check` only compares client ↔ committed spec; the snapshot test compares spec ↔ backend.
- Do not `grep`/`sed` `frontend/openapi/openapi.json` — it is one minified ~300 KB line. Inspect it with `python3 -c`/`jq` or the merge snippet in PATCHES.md.
- `scripts/docker-entrypoint.sh`: custom commands run `"$PYTHON" -m celery`, never bare `celery` — on the trixie runtime image `/opt/venv/bin/celery`'s shebang targets a system python that is not installed (`exec: celery: Permission denied`). Verify entrypoint changes **in the built image** (`docker build -t journiv-fork:beta30-ente .`, then run the command), not only with a PATH stub.
- Endpoints using `get_session_context()` must **materialise their response inside the block**; reading an ORM row after it exits raises `DetachedInstanceError` (500 on live, 2026-12-16). `Depends(database_module.get_session)` handlers can read rows for their whole call. Test with a stub whose rows raise after the context exits.

## Ente specifics

- `ENTE_BASE_URL` is the museum's **tailnet origin** (`https://ente.gazella-solfege.ts.net:8443`), pinned by IP in the live compose (`extra_hosts`, 100.64.185.74) because host MagicDNS is off. Never derive it from a pasted link.
- The browser never calls museum directly; journiv's same-origin proxy handles bytes and forwards the browser token only. Hidden collections (visibility 2) are excluded in `loadAccountAlbums` (decrypted magic metadata, owner/shared branch) — the picker and gallery index must not show them.
- The Android client (journoid, separate repo) uses `/api/v1/media/attach-ente` and `/api/v1/integrations/ente/media`; its old `/api/v1/ente/*` overlay routes were retired on purpose.
