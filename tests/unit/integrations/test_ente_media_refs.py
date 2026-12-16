"""
Unit tests for GET /integrations/ente/media (journoid #150).

The endpoint is called directly with a mocked session: rows are the
caller's own Ente pointer rows; the response must keep the retired host
overlay's wire shape ({items: [{media_id, moment_id, asset_id,
media_type, mime_type}]}) so the Android client's mapping is unchanged.

The session stub closes on context exit and its rows raise on any column
read after that — the real ORM's DetachedInstanceError, which shipped as
a live 500 on 2026-12-16 because the response was built outside the
`with`. The mapping must happen inside the session.
"""
import uuid
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from app.integrations import router
from app.models.enums import MediaType


class _DetachedAfterClose:
    """A row whose columns are unreadable once the session exits."""

    _FIELDS = ("id", "moment_id", "external_asset_id", "media_type", "mime_type")

    def __init__(self, asset_id="111", media_type=MediaType.IMAGE, mime="image/jpeg"):
        self.closed = False
        self._values = {
            "id": uuid.uuid4(),
            "moment_id": uuid.uuid4(),
            "external_asset_id": asset_id,
            "media_type": media_type,
            "mime_type": mime,
        }

    def __getattribute__(self, name):
        if name in type(self)._FIELDS:
            if object.__getattribute__(self, "closed"):
                raise RuntimeError("DetachedInstanceError: session is closed")
            return object.__getattribute__(self, "_values")[name]
        return object.__getattribute__(self, name)


def _session_factory(rows):
    session = MagicMock()
    session.exec.return_value.all.return_value = rows

    @contextmanager
    def _context():
        yield session
        for row in rows:
            if hasattr(row, "closed"):
                row.closed = True

    return _context


@pytest.mark.asyncio
async def test_maps_rows_inside_the_session():
    row = _DetachedAfterClose()
    user = SimpleNamespace(id=uuid.uuid4())

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(router, "get_session_context", _session_factory([row]))
        result = await router.list_ente_media_refs([uuid.uuid4()], user)

    assert len(result.items) == 1
    first = result.items[0]
    assert first.media_id == row._values["id"]
    assert first.moment_id == row._values["moment_id"]
    assert first.asset_id == "111"
    assert first.media_type == "image"
    assert first.mime_type == "image/jpeg"


@pytest.mark.asyncio
async def test_maps_video_rows():
    video = _DetachedAfterClose(
        asset_id="222", media_type=MediaType.VIDEO, mime="video/mp4"
    )
    user = SimpleNamespace(id=uuid.uuid4())

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(router, "get_session_context", _session_factory([video]))
        result = await router.list_ente_media_refs([uuid.uuid4()], user)

    assert result.items[0].asset_id == "222"
    assert result.items[0].media_type == "video"
    assert result.items[0].mime_type == "video/mp4"


@pytest.mark.asyncio
async def test_empty_result_keeps_the_items_envelope():
    user = SimpleNamespace(id=uuid.uuid4())

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(router, "get_session_context", _session_factory([]))
        result = await router.list_ente_media_refs([uuid.uuid4()], user)

    assert result.items == []
