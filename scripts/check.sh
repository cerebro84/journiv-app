#!/usr/bin/env bash
# One-command local gate for the fork (CI on the fork is not a reliable gate:
# docker-release-main needs registry secrets, and these checks were missed
# once already — see tests/unit/test_openapi_snapshot.py failing on main).
#
# Usage:
#   scripts/check.sh              backend integrations + OpenAPI snapshot, then
#                                 frontend typecheck/lint/format/api:check
#   CHECK_VITEST=1 scripts/check.sh   also run the Ente vitest surface
#
# Backend deps come from a lockfile uv venv in a throwaway python:3.12
# container (the host has no uv/pip). Override the venv location with FORK_VENV.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV="${FORK_VENV:-/tmp/opencode/jv-venv-b30}"
cd "$ROOT"

echo "== backend: integrations + OpenAPI snapshot =="
if [[ ! -x "$VENV/bin/pytest" ]]; then
  echo "Creating lockfile venv at $VENV (one-off per lockfile change)"
  docker run --rm -v "$ROOT":/src -v "$VENV":/venv -w /src python:3.12 \
    sh -c 'pip install --quiet uv && UV_PROJECT_ENVIRONMENT=/venv uv sync --locked --no-editable --no-install-project'
fi
# -o addopts='' skips coverage; that also drops --asyncio-mode=auto from
# pytest.ini, so it must be spelled out or every async test errors.
docker run --rm -v "$ROOT":/src -v "$VENV":/venv -w /src python:3.12 \
  /venv/bin/pytest tests/unit/integrations tests/unit/test_openapi_snapshot.py \
  -q --no-header -o addopts='' --asyncio-mode=auto

echo "== frontend: typecheck, lint, format, api:check =="
# check-generated.mjs spawns `npm run api:generate`; on this host only
# `corepack npm` exists, so expose a tiny npm shim for the nested call.
SHIM_DIR="$(mktemp -d)"
trap 'rm -rf "$SHIM_DIR"' EXIT
printf '#!/bin/sh\nexec corepack npm "$@"\n' > "$SHIM_DIR/npm"
chmod +x "$SHIM_DIR/npm"
export PATH="$SHIM_DIR:$PATH"
(cd frontend && corepack npm run typecheck && corepack npm run lint && corepack npm run format:check && corepack npm run api:check)

if [[ "${CHECK_VITEST:-0}" == "1" ]]; then
  echo "== frontend: Ente vitest surface =="
  (cd frontend && corepack npm exec -- vitest run \
    src/lib/ente src/features/editor/ente src/features/editor/immich \
    src/features/settings/integrations --maxWorkers=1 --testTimeout=90000)
fi

echo "check.sh: OK"
