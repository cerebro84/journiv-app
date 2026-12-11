"""
Unit tests for the Ente integration's custody guards and credential matrix.

Phase 1 (public album links) rule under test: the collection key is the link's
`#fragment` and must NEVER reach the server. These tests pin:

- extract_album_token: ?t= and path-token forms, fragment rejection,
  scheme rejection, missing token.
- ente.connect credential matrix: share_link only / access_token only /
  both matching / both mismatching / fragment-bearing link — and that the
  validated token (not some other field) is what flows onward.
- service.connect_integration for ENTE: a stray `api_key` must never be
  persisted in place of the album token.
- The collection id is read from {"collection": {"id": …}} (museum's shape).
"""
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from app.integrations import ente
from app.integrations.ente import EnteUpstreamError, extract_album_token
from app.models.enums import UserRole
from app.models.integration import IntegrationProvider

LINK = "https://albums.ente.io/?t=tok123"
PATH_LINK = "https://albums.ente.io/tok999"


def _mock_user():
    user = MagicMock()
    user.id = "user-123"
    user.role = UserRole.ADMIN  # base_url override is admin-only
    return user


def _mock_session():
    session = MagicMock()
    session.exec.return_value.first.return_value = None
    return session


def _info_response(collection_id=42):
    request = httpx.Request("GET", "https://ente.example/public-collection/info")
    return httpx.Response(
        200,
        json={"collection": {"id": collection_id, "name": "Album"}, "referralCode": "x"},
        request=request,
    )


class TestExtractAlbumToken:
    def test_query_token(self):
        assert extract_album_token(LINK) == "tok123"

    def test_path_token(self):
        # Ente also emits https://host/<token>; the backend must accept it,
        # matching the browser parser (frontend/src/lib/ente/link.ts).
        assert extract_album_token(PATH_LINK) == "tok999"

    def test_fragment_rejected(self):
        with pytest.raises(ValueError, match="fragment"):
            extract_album_token(LINK + "#abcdef")

    def test_non_http_scheme_rejected(self):
        with pytest.raises(ValueError, match="http"):
            extract_album_token("ftp://albums.ente.io/?t=tok123")

    def test_missing_token_rejected(self):
        with pytest.raises(ValueError, match="token"):
            extract_album_token("https://albums.ente.io/")


class TestEnteConnectCredentialMatrix:
    @pytest.mark.asyncio
    async def test_share_link_only(self):
        with patch.object(
            ente, "_museum_request", new_callable=AsyncMock, return_value=_info_response()
        ) as req:
            result = await ente.connect(
                session=_mock_session(),
                user=_mock_user(),
                base_url="https://ente.example",
                credentials={"share_link": LINK},
            )
        assert result == "42"  # collection id from {"collection": {"id": …}}
        assert req.call_args[0][1] == "tok123"

    @pytest.mark.asyncio
    async def test_access_token_only(self):
        with patch.object(
            ente, "_museum_request", new_callable=AsyncMock, return_value=_info_response()
        ) as req:
            await ente.connect(
                session=_mock_session(),
                user=_mock_user(),
                base_url="https://ente.example",
                credentials={"access_token": "tok123"},
            )
        assert req.call_args[0][1] == "tok123"

    @pytest.mark.asyncio
    async def test_both_matching(self):
        with patch.object(
            ente, "_museum_request", new_callable=AsyncMock, return_value=_info_response()
        ):
            await ente.connect(
                session=_mock_session(),
                user=_mock_user(),
                base_url="https://ente.example",
                credentials={"access_token": "tok123", "share_link": LINK},
            )

    @pytest.mark.asyncio
    async def test_both_mismatching_rejected(self):
        with pytest.raises(ValueError, match="does not match"):
            await ente.connect(
                session=_mock_session(),
                user=_mock_user(),
                base_url="https://ente.example",
                credentials={"access_token": "other", "share_link": LINK},
            )

    @pytest.mark.asyncio
    async def test_fragment_link_rejected_even_with_token(self):
        # The custody guard is unconditional: a fragment-bearing link is
        # rejected even when a valid access_token rides along.
        with pytest.raises(ValueError, match="fragment"):
            await ente.connect(
                session=_mock_session(),
                user=_mock_user(),
                base_url="https://ente.example",
                credentials={
                    "access_token": "tok123",
                    "share_link": LINK + "#somekeyfragment",
                },
            )

    @pytest.mark.asyncio
    async def test_path_link_works(self):
        with patch.object(
            ente, "_museum_request", new_callable=AsyncMock, return_value=_info_response()
        ) as req:
            await ente.connect(
                session=_mock_session(),
                user=_mock_user(),
                base_url="https://ente.example",
                credentials={"share_link": PATH_LINK},
            )
        assert req.call_args[0][1] == "tok999"

    @pytest.mark.asyncio
    async def test_upstream_401_is_a_value_error(self):
        request = httpx.Request("GET", "https://ente.example/public-collection/info")
        response = httpx.Response(401, request=request)
        with patch.object(ente, "_museum_request", new_callable=AsyncMock, return_value=response):
            with pytest.raises(ValueError, match="rejected"):
                await ente.connect(
                    session=_mock_session(),
                    user=_mock_user(),
                    base_url="https://ente.example",
                    credentials={"access_token": "bad"},
                )

    @pytest.mark.asyncio
    async def test_upstream_500_is_ente_upstream_error(self):
        request = httpx.Request("GET", "https://ente.example/public-collection/info")
        response = httpx.Response(500, request=request)
        with patch.object(ente, "_museum_request", new_callable=AsyncMock, return_value=response):
            with pytest.raises(EnteUpstreamError):
                await ente.connect(
                    session=_mock_session(),
                    user=_mock_user(),
                    base_url="https://ente.example",
                    credentials={"access_token": "tok123"},
                )


class TestServicePersistsValidatedToken:
    """service.connect_integration must persist the validated album token —
    never a stray api_key sent alongside the share link."""

    @pytest.mark.asyncio
    async def test_api_key_is_not_persisted_for_ente(self):
        from app.integrations.service import connect_integration

        with (
            patch("app.integrations.ente.connect", new_callable=AsyncMock, return_value="42"),
            patch(
                "app.integrations.service.encrypt_token", return_value="enc"
            ) as mock_encrypt,
        ):
            await connect_integration(
                session=_mock_session(),
                user=_mock_user(),
                provider=IntegrationProvider.ENTE,
                credentials={
                    "api_key": "stray-key",
                    "access_token": "tok123",
                    "share_link": LINK,
                },
                base_url="https://ente.example",
            )
        # encrypt_token received the validated album token, not the api_key.
        assert mock_encrypt.call_args[0][0] == "tok123"

    @pytest.mark.asyncio
    async def test_share_link_only_connect_persists_link_token(self):
        from app.integrations.service import connect_integration

        with (
            patch("app.integrations.ente.connect", new_callable=AsyncMock, return_value="42"),
            patch(
                "app.integrations.service.encrypt_token", return_value="enc"
            ) as mock_encrypt,
        ):
            await connect_integration(
                session=_mock_session(),
                user=_mock_user(),
                provider=IntegrationProvider.ENTE,
                credentials={"share_link": PATH_LINK},
                base_url="https://ente.example",
            )
        assert mock_encrypt.call_args[0][0] == "tok999"
