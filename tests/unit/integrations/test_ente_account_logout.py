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

import httpx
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

    @pytest.mark.parametrize("error", ["invalid token", "token expired"])
    async def test_an_already_dead_token_is_a_success(self, monkeypatch, error):
        """Museum 401s a token it no longer knows; logout is idempotent.

        The authenticated route group rejects an unknown/deleted/expired token
        before the controller runs, so the zero-row UPDATE is unreachable.
        Treating that 401 as a failure would leave the browser retrying a token
        that is already gone, forever. Both of museum's dead-token answers
        count (`ente-src server/pkg/middleware/auth.go`).
        """

        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise ente.EnteUpstreamError(401, "401", payload={"error": error})

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        result = await ente_router.ente_account_logout(
            current_user=_mock_user(), x_auth_token="already-revoked"
        )

        assert result == {"status": "ok", "already_revoked": True}

    @pytest.mark.parametrize(
        "payload",
        [
            # The header was stripped in transit: the session may be live.
            {"error": "missing token"},
            # An intermediary's 401, not museum's.
            {"message": "Unauthorized"},
            {"error": "invalid credentials"},
            None,
            "not a dict",
        ],
    )
    async def test_an_unexplained_401_is_not_treated_as_revoked(
        self, monkeypatch, payload
    ):
        """Only museum saying the token is dead may clear the local handles.

        A bare 401 is not proof: a reverse proxy can produce one, and museum's
        own "missing token" means the header never arrived rather than that the
        credential is gone. Treating those as confirmed would drop every handle
        while the session stayed open.
        """

        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise ente.EnteUpstreamError(401, "401", payload=payload)

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        with pytest.raises(HTTPException) as exc:
            await ente_router.ente_account_logout(
                current_user=_mock_user(), x_auth_token="museum-token"
            )
        assert exc.value.status_code == 401

    async def test_a_403_naming_a_dead_token_is_still_not_revoked(self, monkeypatch):
        """The status check is part of the predicate, not just the body check.

        Museum emits no 403 here; one carrying museum's own dead-token string
        would be an intermediary echoing it, and must not confirm anything.
        """

        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise ente.EnteUpstreamError(
                403, "forbidden", payload={"error": "invalid token"}
            )

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        with pytest.raises(HTTPException) as exc:
            await ente_router.ente_account_logout(
                current_user=_mock_user(), x_auth_token="museum-token"
            )
        assert exc.value.status_code == 401

    async def test_a_403_is_not_treated_as_revoked(self, monkeypatch):
        """Only museum's 401 means "already gone".

        Museum's auth middleware emits 401/500, and its only 403 producer wraps
        the storage group, not this route. A 403 reaching the proxy comes from
        something in front of museum, and reporting it as revoked would drop
        every local handle while the session stayed open.
        """

        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise ente.EnteUpstreamError(
                403, "forbidden by a proxy", payload={"error": "forbidden"}
            )

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        with pytest.raises(HTTPException) as exc:
            await ente_router.ente_account_logout(
                current_user=_mock_user(), x_auth_token="museum-token"
            )
        assert exc.value.status_code == 401

    async def test_an_unreachable_museum_is_a_bad_gateway(self, monkeypatch):
        """The branch a real offline sign-out takes."""
        import httpx

        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise httpx.ConnectError("no route to host")

        monkeypatch.setattr(ente_router, "_ente_base_url", fake_base_url)
        monkeypatch.setattr(ente_router.ente, "account_json", fake_account_json)

        with pytest.raises(HTTPException) as exc:
            await ente_router.ente_account_logout(
                current_user=_mock_user(), x_auth_token="museum-token"
            )
        assert exc.value.status_code == 502

    async def test_a_museum_failure_is_still_an_error(self, monkeypatch):
        async def fake_base_url():
            return "https://museum.example"

        async def fake_account_json(base_url, token, method, path, **kwargs):
            raise ente.EnteUpstreamError(500, "boom", payload={"error": "internal"})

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


class TestErrorPayloadExtraction:
    """`_error_payload` is the boundary the route's verdict rests on.

    The route tests inject `payload=` directly, so replacing it with
    `lambda response: None` would leave them green while every real response
    became unconfirmed. These exercise the extraction itself.
    """

    def test_reads_a_museum_error_object(self):
        response = httpx.Response(401, json={"error": "invalid token"})
        assert ente._error_payload(response) == {"error": "invalid token"}

    def test_malformed_json_is_none(self):
        response = httpx.Response(401, content=b"<html>401 Unauthorized</html>")
        assert ente._error_payload(response) is None

    def test_scalar_json_is_returned_and_then_rejected_by_the_predicate(self):
        response = httpx.Response(401, json="invalid token")
        assert ente._error_payload(response) == "invalid token"
        assert (
            ente_router._museum_says_token_is_dead(
                ente.EnteUpstreamError(401, "401", payload="invalid token")
            )
            is False
        )

    def test_an_unhashable_error_value_does_not_raise(self):
        # Valid JSON, unhashable value: `x in frozenset` would raise TypeError
        # here, turning a safe "unconfirmed" into an unhandled 500.
        for payload in (
            {"error": ["invalid token"]},
            {"error": {"message": "invalid token"}},
            {"error": None},
            {"error": 401},
        ):
            assert (
                ente_router._museum_says_token_is_dead(
                    ente.EnteUpstreamError(401, "401", payload=payload)
                )
                is False
            )
