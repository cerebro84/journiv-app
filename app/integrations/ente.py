"""
Ente integration provider — public album links only (phase 1).

Custody rule (docs/ente-integration.md): the album's collection key lives in
the browser and NEVER reaches this server — not in a URL, body, log line or
DB column. What this module handles is the album *token* (the `?t=` of a
share link): a bearer credential for ciphertext only.

Why a proxy at all: museum's CollectionLinkMiddleware only admits Ente's own
app origins, loopback, or the album owner's configured custom domain, so a
browser on a journiv origin can never call museum directly. These endpoints
proxy museum's public-collection routes server-side; every byte that crosses
this proxy is ciphertext, so custody is unchanged.

Museum mounts the public-collection routes at the ROOT, not under /api/v1:
  GET /public-collection/info
  GET /public-collection/diff?sinceTime=<int>
  GET /public-collection/files/preview/:fileID   (307 to a CDN; the SSRF
      transport re-validates each hop and strips the token cross-host)
  GET /public-collection/files/download/:fileID
Auth is the header `X-Auth-Access-Token: <album token>`.

Wire format reference: ente-io/ente (AGPL-3.0) — read only, never copied.
"""
from __future__ import annotations

import threading
from typing import Any, Dict, Optional
from urllib.parse import parse_qs, urlparse

import httpx
from sqlmodel import Session
from sqlmodel.ext.asyncio.session import AsyncSession

from app.core.http_client import LoopClients, aclose_loop_client, loop_scoped_client
from app.core.logging_config import log_error
from app.core.ssrf_guard import (
    ALLOWED_HOST_EXTENSION,
    ALLOWED_SCHEME_EXTENSION,
    SSRFProtectedTransport,
)
from app.models.user import User

MUSEUM_INFO = "/public-collection/info"
MUSEUM_DIFF = "/public-collection/diff"
MUSEUM_PREVIEW = "/public-collection/files/preview/{file_id}"
MUSEUM_DOWNLOAD = "/public-collection/files/download/{file_id}"

# Account mode (phase 2a): museum mounts authenticated routes at the root and
# authorizes them with `X-Auth-Token` — a bearer credential the BROWSER holds
# and supplies per request; this server forwards it and stores nothing
# (docs/ente-integration.md § custody model). The SRP/2FA routes carry no
# token at all: their payloads are handshake math, never a password.
MUSEUM_SRP_ATTRIBUTES = "/users/srp/attributes"
MUSEUM_SRP_CREATE_SESSION = "/users/srp/create-session"
MUSEUM_SRP_VERIFY_SESSION = "/users/srp/verify-session"
MUSEUM_TWO_FACTOR_VERIFY = "/users/two-factor/verify"
# Sign out: terminates exactly the presented session token (museum's
# UserController.Logout -> TerminateSession(userID, token)), not the account's
# other sessions. The browser calls it best-effort before dropping its copy.
MUSEUM_LOGOUT = "/users/logout"
MUSEUM_COLLECTIONS = "/collections/v2"
MUSEUM_COLLECTION_DIFF = "/collections/v2/diff"
MUSEUM_ACCOUNT_PREVIEW = "/files/preview/{file_id}"
MUSEUM_ACCOUNT_DOWNLOAD = "/files/download/{file_id}"

_clients: LoopClients = {}
_clients_guard = threading.Lock()


class EnteUpstreamError(ValueError):
    """Museum answered with an error; carries the upstream status code.

    `payload` is the parsed JSON body when museum sent one (its errors are
    `{"error": "..."}`), and None when the body was absent or not JSON. Keep
    it: a status code alone cannot tell museum's own "invalid token" apart
    from a reverse proxy's 401, and one caller must.
    """

    def __init__(self, status_code: int, message: str, payload: Any = None):
        super().__init__(message)
        self.status_code = status_code
        self.payload = payload


def _create_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        verify=True,
        follow_redirects=True,
        timeout=httpx.Timeout(connect=5.0, read=60.0, write=10.0, pool=5.0),
        limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        transport=SSRFProtectedTransport(retries=2),
    )


def _get_client() -> httpx.AsyncClient:
    """One client per running event loop (see loop_scoped_client)."""
    return loop_scoped_client(_clients, _clients_guard, _create_client)


async def close_client() -> None:
    await aclose_loop_client(_clients, _clients_guard)


def extract_album_token(share_link: str) -> str:
    """
    Pull the album token (`?t=`) out of a share link.

    Custody defense: a link that still carries its `#fragment` must be
    rejected here — the fragment is the collection key, and if it reaches
    this function a client sent it to the server by mistake.
    """
    parsed = urlparse(share_link)
    if parsed.fragment:
        raise ValueError(
            "share link still contains its #fragment (the collection key); "
            "the key must never leave the browser — send the fragment-free link"
        )
    if parsed.scheme not in ("http", "https"):
        raise ValueError("share link must be an http(s) URL")
    # `?t=` is the current form; some links put the token in the path instead
    # (same fallback as the browser parser in frontend/src/lib/ente/link.ts).
    token = parse_qs(parsed.query).get("t", [""])[0]
    if not token:
        token = next((s for s in parsed.path.split("/") if s), "")
    if not token:
        raise ValueError("share link has no album token (?t=…)")
    return token


async def _museum_request(
    base_url: str,
    token: str,
    path: str,
    *,
    params: Optional[Dict[str, Any]] = None,
    stream: bool = False,
) -> httpx.Response:
    allowed_url = httpx.URL(base_url)
    client = _get_client()
    request = client.build_request(
        "GET",
        f"{base_url}{path}",
        params=params,
        headers={"X-Auth-Access-Token": token},
        extensions={
            ALLOWED_HOST_EXTENSION: allowed_url.host,
            ALLOWED_SCHEME_EXTENSION: allowed_url.scheme,
        },
    )
    return await client.send(request, stream=stream)


async def connect(
    session: Session | AsyncSession,
    user: User,
    base_url: str,
    credentials: Dict[str, Any],
) -> str:
    """
    Connect a public Ente album and validate the album token.

    `base_url` is the museum API origin (instance config ENTE_BASE_URL or an
    admin-supplied override — the share link's own origin is the albums web
    app, not the API). Credentials carry `share_link` (fragment-free) and/or
    `access_token`; the token is validated against /public-collection/info.
    """
    if not base_url.startswith(("http://", "https://")):
        raise ValueError("Base URL must start with http:// or https://")

    share_link = credentials.get("share_link")
    token = credentials.get("access_token")
    if share_link:
        # Always parse the share link, even when a token was also supplied:
        # this is the custody guard that rejects a fragment-bearing link, and
        # it lets a share-link-only request work without a separate token.
        link_token = extract_album_token(share_link)
        if token and token != link_token:
            raise ValueError("access_token does not match the share link's ?t= token")
        token = token or link_token
    if not token:
        raise ValueError("Missing required credential: share_link or access_token")

    try:
        response = await _museum_request(base_url, token, MUSEUM_INFO)
    except httpx.HTTPError as e:
        log_error(e, user_id=user.id)
        raise ValueError(f"Could not reach the Ente server at {base_url}") from e

    try:
        if response.status_code in (401, 403):
            raise ValueError("the Ente server rejected the album link token")
        if response.status_code != 200:
            raise EnteUpstreamError(
                response.status_code, f"Ente server answered {response.status_code}"
            )
        try:
            info = response.json()
        except ValueError as e:
            raise ValueError("Ente server returned a non-JSON collection summary") from e
    finally:
        await response.aclose()

    # Museum answers {"collection": {"id": …, …}, "referralCode": …}.
    collection = info.get("collection")
    collection_id = collection.get("id") if isinstance(collection, dict) else None
    return str(collection_id) if collection_id is not None else "public-album"


async def fetch_diff(base_url: str, token: str, since_time: int) -> Dict[str, Any]:
    """One page of the public collection diff (JSON passthrough)."""
    response = await _museum_request(
        base_url, token, MUSEUM_DIFF, params={"sinceTime": since_time}
    )
    try:
        if response.status_code != 200:
            raise EnteUpstreamError(
                response.status_code, f"Ente diff answered {response.status_code}"
            )
        return response.json()
    finally:
        await response.aclose()


async def fetch_file_bytes(
    base_url: str, token: str, kind: str, file_id: int
) -> httpx.Response:
    """
    Stream an encrypted file payload (preview = thumbnail, download = original).

    The caller MUST close the returned response. The bytes are ciphertext;
    only the browser holds the key that opens them.
    """
    if kind not in ("preview", "download"):
        raise ValueError(f"unknown ente file kind: {kind}")
    if not isinstance(file_id, int) or file_id <= 0:
        raise ValueError("invalid file id")
    path = (MUSEUM_PREVIEW if kind == "preview" else MUSEUM_DOWNLOAD).format(
        file_id=file_id
    )
    response = await _museum_request(base_url, token, path, stream=True)
    if response.status_code != 200:
        status = response.status_code
        await response.aclose()
        raise EnteUpstreamError(status, f"Ente {kind} answered {status}")
    return response


# --- Account mode (phase 2a) -----------------------------------------------


async def _museum_account_request(
    base_url: str,
    token: Optional[str],
    method: str,
    path: str,
    *,
    params: Optional[Dict[str, Any]] = None,
    json_body: Optional[Dict[str, Any]] = None,
    stream: bool = False,
) -> httpx.Response:
    """
    One museum request in account mode. `token` (the browser's X-Auth-Token)
    is None only for the login handshake routes, whose payloads are pure
    SRP math — museum itself treats them as unauthenticated.
    """
    if not base_url.startswith(("http://", "https://")):
        raise ValueError("Base URL must start with http:// or https://")
    headers: Dict[str, str] = {}
    if token:
        headers["X-Auth-Token"] = token
    allowed_url = httpx.URL(base_url)
    client = _get_client()
    request = client.build_request(
        method,
        f"{base_url}{path}",
        params=params,
        json=json_body,
        headers=headers,
        extensions={
            ALLOWED_HOST_EXTENSION: allowed_url.host,
            ALLOWED_SCHEME_EXTENSION: allowed_url.scheme,
        },
    )
    return await client.send(request, stream=stream)


def _error_payload(response: httpx.Response) -> Any:
    """Museum's error body, if it sent a JSON one. Never raises."""
    try:
        return response.json()
    except ValueError:
        return None


async def account_json(
    base_url: str,
    token: Optional[str],
    method: str,
    path: str,
    *,
    params: Optional[Dict[str, Any]] = None,
    json_body: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """One account-mode JSON passthrough (login handshake or collection list)."""
    response = await _museum_account_request(
        base_url, token, method, path, params=params, json_body=json_body
    )
    try:
        if response.status_code != 200:
            raise EnteUpstreamError(
                response.status_code,
                f"Ente answered {response.status_code}",
                payload=_error_payload(response),
            )
        return response.json()
    finally:
        await response.aclose()


def account_file_bytes(
    base_url: str, token: str, kind: str, file_id: int
) -> Any:
    """
    Coroutine returning a streamed account-mode file payload
    (preview = thumbnail, download = original). Same contract as
    fetch_file_bytes: the caller MUST close the response, the bytes are
    ciphertext, and the browser decrypts with the per-file key it derived
    from the collection key it unwrapped under its master key.
    """
    if kind not in ("preview", "download"):
        raise ValueError(f"unknown ente file kind: {kind}")
    if not isinstance(file_id, int) or file_id <= 0:
        raise ValueError("invalid file id")
    path = (
        MUSEUM_ACCOUNT_PREVIEW if kind == "preview" else MUSEUM_ACCOUNT_DOWNLOAD
    ).format(file_id=file_id)

    async def _stream() -> httpx.Response:
        response = await _museum_account_request(
            base_url, token, "GET", path, stream=True
        )
        if response.status_code != 200:
            status = response.status_code
            await response.aclose()
            raise EnteUpstreamError(status, f"Ente {kind} answered {status}")
        return response

    return _stream()
