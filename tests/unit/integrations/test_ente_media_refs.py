"""
Unit tests for GET /integrations/ente/media (journoid #150).

The endpoint is called directly with a mocked session: rows are the
caller's own Ente pointer rows; the response must keep the retired host
overlay's wire shape ({items: [{media_id, moment_id, asset_id,
media_type, mime_type}]}) so the Android client's mapping is unchanged.
"""
import uuid
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from app.integrations import router
from app.models.enums import MediaType


def _row(asset_id, media_type=MediaType.IMAGE):
    return SimpleNamespace(
        id=uuid.uuid4(),
        moment_id=uuid.uuid4(),
        external_asset_id=asset_id,
        media_type=media_type,
        mime_type="image/jpeg" if media_type == MediaType.IMAGE else "video/mp4",
    )


@pytest.mark.asyncio
async def test_maps_rows_to_the_overlay_wire_shape():
    rows = [_row("111"), _row("222", MediaType.VIDEO)]
    session = MagicMock()
    session.exec.return_value.all.return_value = rows
    user = SimpleNamespace(id=uuid.uuid4())

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(
            router,
            "get_session_context",
            lambda: MagicMock(__enter__=MagicMock(return_value=session), __exit__=MagicMock(return_value=False)),
        )
        result = await router.list_ente_media_refs([uuid.uuid4()], user)

    assert len(result.items) == 2
    first, second = result.items
    assert first.media_id == rows[0].id
    assert first.moment_id == rows[0].moment_id
    assert first.asset_id == "111"
    assert first.media_type == "image"
    assert first.mime_type == "image/jpeg"
    assert second.asset_id == "222"
    assert second.media_type == "video"
    assert second.mime_type == "video/mp4"


@pytest.mark.asyncio
async def test_empty_result_keeps_the_items_envelope():
    session = MagicMock()
    session.exec.return_value.all.return_value = []
    user = SimpleNamespace(id=uuid.uuid4())

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(
            router,
            "get_session_context",
            lambda: MagicMock(__enter__=MagicMock(return_value=session), __exit__=MagicMock(return_value=False)),
        )
        result = await router.list_ente_media_refs([uuid.uuid4()], user)

    assert result.items == []
