"""
Unit tests for the attach-ente gate (app/api/v1/endpoints/media.py).

Custody modes: share-link mode needs an active server-side connection row;
account sign-in is browser-side only and can never create one, so the
instance-level ENTE_BASE_URL gates that mode instead. The endpoint is
called directly with mock sessions; the moment lookup finding nothing
(404) proves the gate let the request through, because the gate runs
before the moment is loaded.
"""

import uuid
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints import media
from app.schemas.media import EnteAttachAsset, EnteAttachRequest


def _request() -> EnteAttachRequest:
    return EnteAttachRequest(
        moment_id=uuid.uuid4(),
        assets=[EnteAttachAsset(asset_id="12345", file_type=0)],
    )


def _session(integration):
    """exec() yields the integration row first, then no moment."""
    session = MagicMock()
    integration_result = MagicMock()
    integration_result.first.return_value = integration
    moment_result = MagicMock()
    moment_result.first.return_value = None
    session.exec.side_effect = [integration_result, moment_result]
    return session


def _user() -> SimpleNamespace:
    return SimpleNamespace(id=uuid.uuid4())


def _settings(ente_base_url):
    return SimpleNamespace(ente_base_url=ente_base_url)


@pytest.mark.asyncio
async def test_refuses_when_unconfigured_and_no_row():
    with patch.object(media, "settings", _settings(None)):
        with pytest.raises(HTTPException) as exc:
            await media.attach_ente(_request(), _user(), _session(None))
    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_refuses_when_unconfigured_and_row_inactive():
    row = SimpleNamespace(is_active=False, external_user_id="42")
    with patch.object(media, "settings", _settings(None)):
        with pytest.raises(HTTPException) as exc:
            await media.attach_ente(_request(), _user(), _session(row))
    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_allows_account_mode_when_instance_configured():
    # No row (browser-side sign-in created none), ENTE_BASE_URL set: the
    # gate passes and the missing moment answers 404.
    with patch.object(media, "settings", _settings("https://ente.example")):
        with pytest.raises(HTTPException) as exc:
            await media.attach_ente(_request(), _user(), _session(None))
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_allows_active_row_without_instance_base_url():
    row = SimpleNamespace(is_active=True, external_user_id="42")
    with patch.object(media, "settings", _settings(None)):
        with pytest.raises(HTTPException) as exc:
            await media.attach_ente(_request(), _user(), _session(row))
    assert exc.value.status_code == 404
