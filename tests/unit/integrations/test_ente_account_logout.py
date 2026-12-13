"""
Unit test for the Ente account Sign-out proxy route (phase 2c).

Sign out has to revoke the museum session, not just delete the browser's copy:
a token copied off the device keeps working until museum is told. Museum's
`POST /users/logout` terminates exactly the presented session
(ente-src `UserController.Logout` -> `TerminateSession(userID, token)`), so the
route's whole job is to forward POST + `X-Auth-Token` to that path — and to
refuse to run without a token.
"""
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from app.integrations import ente
from app.integrations import router as ente_router


def _mock_user():
    user = MagicMock()
    user.id = "user-123"
    return user


class TestEnteAccountLogout:
    def test_museum_path_is_users_logout(self):
        assert ente.MUSEUM_LOGOUT == "/users/logout"

    async def test_forwards_post_with_the_presented_token(self, monkeypatch):
        calls = {}

        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            calls.update(
                base_url=base_url, token=token, method=method, path=path
            )
            return {}

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        result = await ente_router.ente_account_logout(
            current_user=_mock_user(), x_auth_token="museum-token"
        )

        assert calls == {
            "base_url": "https://museum.example",
            "token": "museum-token",
            "method": "POST",
            "path": "/users/logout",
        }
        assert result == {}

    async def test_an_already_dead_token_is_a_success(self, monkeypatch):
        """Museum 401s a token it no longer knows; logout is idempotent.

        The authenticated route group rejects an unknown/deleted token before
        the controller runs, so the zero-row UPDATE is unreachable. Treating
        that 401 as a failure would leave the browser retrying a token that is
        already gone, forever.
        """

        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise ente.EnteUpstreamError(401, "invalid token")

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        result = await ente_router.ente_account_logout(
            current_user=_mock_user(), x_auth_token="already-revoked"
        )

        assert result == {"status": "ok", "already_revoked": True}

    async def test_a_museum_failure_is_still_an_error(self, monkeypatch):
        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise ente.EnteUpstreamError(500, "boom")

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        with pytest.raises(HTTPException) as exc:
            await ente_router.ente_account_logout(
                current_user=_mock_user(), x_auth_token="museum-token"
            )
        assert exc.value.status_code == 502

    async def test_refuses_without_a_token(self):
        with pytest.raises(HTTPException) as exc:
            await ente_router.ente_account_logout(
                current_user=_mock_user(), x_auth_token=None
            )
        assert exc.value.status_code == 401
