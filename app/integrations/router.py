"""
FastAPI router for integration endpoints.

This module provides REST API endpoints for managing integrations with external
self-hosted services (Immich, Jellyfin, Audiobookshelf).

Endpoints:
- POST /integrations/connect: Connect a new integration
- GET /integrations/{provider}/status: Check connection status
- DELETE /integrations/{provider}/disconnect: Disconnect an integration
- GET /integrations/{provider}/assets: List assets from provider
- POST /integrations/{provider}/sync: Manually trigger sync

Authentication:
- All endpoints require valid JWT access token
- Users can only access their own integrations
"""
import uuid
from datetime import datetime, timezone
from typing import Annotated, Optional

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Query, status
from sqlmodel import select
from starlette.background import BackgroundTask

from app.api.dependencies import get_current_user_detached
from app.core.celery_app import (
    BACKGROUND_WORKER_NOT_CONFIGURED_DETAIL,
    BACKGROUND_WORKER_UNREACHABLE_DETAIL,
    BROKER_UNAVAILABLE_ERRORS,
    celery_app,
    is_celery_broker_configured,
)
from app.core.config import settings
from app.core.database import get_session_context
from app.core.logging_config import log_error, log_info, log_warning
from app.core.media_signing import is_signature_expired
from app.core.signing import verify_media_signature
from app.integrations import ente
from app.integrations.ente import EnteUpstreamError
from app.integrations.immich import ImmichAssetNotFoundError
from app.integrations.schemas import (
    ImmichAssetFacesResponse,
    ImmichBatchFacesRequest,
    ImmichBatchFacesResponse,
    ImmichPeopleImportRequest,
    ImmichPeopleImportResponse,
    ImmichPeopleListResponse,
    IntegrationAssetsListResponse,
    IntegrationConnectRequest,
    IntegrationConnectResponse,
    IntegrationSettingsUpdateRequest,
    IntegrationStatusResponse,
)
from app.integrations.service import (
    connect_integration,
    disconnect_integration,
    fetch_ente_diff,
    fetch_ente_file,
    fetch_proxy_asset,
    get_integration_status,
    list_integration_assets,
    update_integration_settings,
)
from app.models.integration import (  # Needed for proxy queries below.
    Integration,
    IntegrationProvider,
)
from app.models.user import User
from app.services.immich_face_service import (
    ImmichFaceService,
    fetch_immich_person_thumbnail,
)

router = APIRouter(prefix="/integrations", tags=["integrations"])



async def _close_httpx_stream(response: httpx.Response) -> None:
    """Ensure streamed HTTP responses release network resources."""
    await response.aclose()


async def _update_integration_error_state(
    user_id: uuid.UUID,
    provider: IntegrationProvider,
    error_message: str
) -> None:
    """
    Update integration error state in a new database session.

    Used when proxy requests fail due to authentication errors.
    Creates a short-lived session to record the error without blocking.
    """
    try:
        with get_session_context() as session:
            integration_update = session.exec(
                select(Integration)
                .where(Integration.user_id == user_id)
                .where(Integration.provider == provider)
            ).first()
            if integration_update:
                integration_update.last_error = error_message
                integration_update.last_error_at = datetime.now(timezone.utc)
                session.add(integration_update)
                session.commit()
    except Exception as e:  # noqa: BLE001 - Broad except intentional to ensure best-effort error reporting
        log_error(e, message="Failed to update integration error state")


@router.post(
    "/connect",
    response_model=IntegrationConnectResponse,
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid provider or credentials"},
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to connect to provider"},
    }
)
async def connect(
    request: IntegrationConnectRequest,
    current_user: Annotated[User, Depends(get_current_user_detached)],
) -> IntegrationConnectResponse:
    """
    Connect or update an integration.

    Connect or update an integration with an external provider (e.g., Immich).
    Credentials are encrypted before storage.
    """
    try:
        with get_session_context() as session:
            response = await connect_integration(
                session=session,
                user=current_user,
                provider=request.provider,
                credentials=request.credentials,
                base_url=request.base_url,
                import_mode=request.import_mode
            )
        return response
    except ValueError as e:
        log_warning(f"Invalid integration connection request: {e}")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e)
        ) from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to connect to {request.provider}. Please check your credentials and try again."
        ) from None


@router.get(
    "/{provider}/status",
    response_model=IntegrationStatusResponse,
    status_code=status.HTTP_200_OK,
    responses={
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to retrieve status"},
    }
)
async def get_status(
    provider: IntegrationProvider,
    current_user: Annotated[User, Depends(get_current_user_detached)],
) -> IntegrationStatusResponse:
    """
    Get the status of an integration.

    Returns the current connection status, sync history, and activity state.
    """
    try:
        with get_session_context() as session:
            status_response = await get_integration_status(
                session=session,
                user=current_user,
                provider=provider
            )
        return status_response
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve integration status"
        ) from None


@router.delete(
    "/{provider}/disconnect",
    status_code=status.HTTP_204_NO_CONTENT,
    responses={
        401: {"description": "Not authenticated"},
        404: {"description": "Integration not found"},
        500: {"description": "Failed to disconnect"},
    }
)
async def disconnect(
    provider: IntegrationProvider,
    current_user: Annotated[User, Depends(get_current_user_detached)],
) -> None:
    """
    Disconnect an integration.

    Deactivates the integration. Connection history and cached data are preserved.
    """
    try:
        with get_session_context() as session:
            await disconnect_integration(
                session=session,
                user=current_user,
                provider=provider
            )
        # Cache invalidation is handled in the service
    except ValueError as e:
        log_warning(f"Integration not found for disconnect: {e}")
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e)
        ) from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to disconnect integration"
        ) from None


@router.put(
    "/{provider}/settings",
    response_model=IntegrationStatusResponse,
    status_code=status.HTTP_200_OK,
    responses={
        401: {"description": "Not authenticated"},
        404: {"description": "Integration not found"},
        500: {"description": "Failed to update settings"},
    }
)
async def update_settings(
    provider: IntegrationProvider,
    request: IntegrationSettingsUpdateRequest,
    current_user: Annotated[User, Depends(get_current_user_detached)],
) -> IntegrationStatusResponse:
    """
    Update integration settings.

    Updates settings like import mode without requiring reconnection.
    """
    try:
        with get_session_context() as session:
            status_response = await update_integration_settings(
                session=session,
                user=current_user,
                provider=provider,
                settings_update=request
            )
        return status_response
    except ValueError as e:
        log_warning(f"Integration not found for settings update: {e}")
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e)
        ) from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to update integration settings"
        ) from None


@router.get(
    "/{provider}/assets",
    response_model=IntegrationAssetsListResponse,
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid request parameters"},
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to retrieve assets"},
    }
)
async def list_assets(
    provider: IntegrationProvider,
    current_user: Annotated[User, Depends(get_current_user_detached)],
    page: Annotated[int, Query(ge=1)] = 1,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    force_refresh: Annotated[bool, Query()] = False,
    taken_after: Annotated[Optional[datetime], Query()] = None,
    taken_before: Annotated[Optional[datetime], Query()] = None,
) -> IntegrationAssetsListResponse:
    """
    List assets from a provider.

    Returns a paginated list of assets, using cached data when available.
    Optional `taken_after` and `taken_before` UTC timestamps filter live by
    capture time and bypass the unfiltered asset cache.
    """
    try:
        with get_session_context() as session:
            assets, total_count = await list_integration_assets(
                session=session,
                user=current_user,
                provider=provider,
                page=page,
                limit=limit,
                force_refresh=force_refresh,
                taken_after=taken_after,
                taken_before=taken_before,
            )

        # When total is unknown (-1), assume more if we got a full page
        if total_count == -1:
            has_more = len(assets) == limit
        else:
            has_more = len(assets) == limit and (total_count > (page * limit))

        return IntegrationAssetsListResponse(
            assets=assets,
            page=page,
            limit=limit,
            total=total_count,
            has_more=has_more
        )
    except ValueError as e:
        log_warning(f"Invalid asset list request: {e}")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e)
        ) from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to retrieve assets from {provider}"
        ) from None


@router.post(
    "/{provider}/sync",
    status_code=status.HTTP_202_ACCEPTED,
    responses={
        400: {"description": "Integration not connected or disabled"},
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to start sync"},
    }
)
async def trigger_sync(
    provider: IntegrationProvider,
    current_user: Annotated[User, Depends(get_current_user_detached)],
) -> dict:
    """
    Manually trigger a sync for an integration.

    Starts a background task to sync data from the provider.
    """
    try:
        # Verify integration exists and is active (quick check)
        with get_session_context() as session:
            status_response = await get_integration_status(
                session=session,
                user=current_user,
                provider=provider
            )

        if status_response.status == "disconnected":
            raise ValueError(f"{provider} is not connected")

        if status_response.status == "error":
            raise ValueError(f"{provider} integration in error state")

        if not status_response.is_active:
            raise ValueError(f"{provider} integration is disabled")

        # Schedule background task via Celery
        if not is_celery_broker_configured():
            log_warning(f"Integration sync rejected for {provider}: Celery broker is not configured")
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=BACKGROUND_WORKER_NOT_CONFIGURED_DETAIL,
            )

        try:
            celery_app.send_task(
                "app.integrations.tasks.sync_provider_task",
                args=[str(current_user.id), provider.value]
            )
        except BROKER_UNAVAILABLE_ERRORS as e:
            log_warning(
                f"Celery broker unavailable while starting sync for {provider}: {type(e).__name__}: {e}"
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=BACKGROUND_WORKER_UNREACHABLE_DETAIL,
            ) from None
        except Exception as e:
            log_error(e, provider=provider, user_id=current_user.id)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to start sync"
            ) from None

        log_info(f"Scheduled sync for {provider} (user {current_user.id})")

        return {
            "status": "accepted",
            "message": f"Sync started for {provider}. Check status endpoint for results."
        }
    except HTTPException:
        raise
    except ValueError as e:
        log_warning(f"Invalid sync request: {e}")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e)
        ) from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to start sync"
        ) from None


@router.get(
    "/immich/people",
    response_model=ImmichPeopleListResponse,
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Immich integration not connected or invalid request"},
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to retrieve Immich people"},
    },
)
async def list_immich_people(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    page: Annotated[int, Query(ge=1)] = 1,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
    search: Annotated[Optional[str], Query()] = None,
    include_hidden: Annotated[bool, Query()] = False,
    mapped: Annotated[str, Query(pattern="^(all|mapped|unmapped)$")] = "all",
) -> ImmichPeopleListResponse:
    """List Immich people with Journiv mapping status."""
    try:
        with get_session_context() as session:
            return await ImmichFaceService(session).list_immich_people(
                current_user.id,
                page=page,
                limit=limit,
                search=search,
                include_hidden=include_hidden,
                mapped_filter=mapped,
            )
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None
    except httpx.HTTPStatusError as e:
        raise HTTPException(status_code=e.response.status_code, detail="Immich people request failed") from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve Immich people",
        ) from None


@router.post(
    "/immich/people/import",
    response_model=ImmichPeopleImportResponse,
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Immich integration not connected or invalid request"},
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to import Immich people"},
    },
)
async def import_immich_people(
    request: ImmichPeopleImportRequest,
    current_user: Annotated[User, Depends(get_current_user_detached)],
) -> ImmichPeopleImportResponse:
    """Create/link Journiv people from selected Immich people."""
    try:
        with get_session_context() as session:
            return await ImmichFaceService(session).import_people(current_user.id, request.people)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to import Immich people",
        ) from None


@router.get(
    "/immich/assets/{asset_id}/faces",
    response_model=ImmichAssetFacesResponse,
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Immich integration not connected or invalid request"},
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to retrieve Immich faces"},
    },
)
async def get_immich_asset_faces(
    asset_id: str,
    current_user: Annotated[User, Depends(get_current_user_detached)],
    refresh: Annotated[bool, Query()] = False,
) -> dict:
    """Fetch or read cached Immich face detections for one asset."""
    try:
        with get_session_context() as session:
            faces = await ImmichFaceService(session).get_asset_faces(
                current_user.id,
                asset_id,
                refresh=refresh,
            )
        return {"asset_id": asset_id, "faces": faces}
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None
    except httpx.HTTPStatusError as e:
        raise HTTPException(status_code=e.response.status_code, detail="Immich faces request failed") from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve Immich faces",
        ) from None


@router.post(
    "/immich/assets/faces:batch",
    response_model=ImmichBatchFacesResponse,
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Immich integration not connected or invalid request"},
        401: {"description": "Not authenticated"},
        500: {"description": "Failed to retrieve Immich faces"},
    },
)
async def get_immich_asset_faces_batch(
    request: ImmichBatchFacesRequest,
    current_user: Annotated[User, Depends(get_current_user_detached)],
) -> ImmichBatchFacesResponse:
    """Fetch or read cached Immich face detections for several assets."""
    try:
        with get_session_context() as session:
            return await ImmichFaceService(session).get_batch_faces(
                current_user.id,
                request.asset_ids,
                refresh=request.refresh,
            )
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None
    except Exception as e:
        log_error(e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve Immich faces",
        ) from None


# ================================================================================
# PROXY ENDPOINTS
# ================================================================================

@router.get(
    "/immich/proxy/people/{external_person_id}/thumbnail",
    status_code=status.HTTP_200_OK,
    responses={
        401: {"description": "Invalid signature or provider authentication failed"},
        404: {"description": "Person thumbnail not found"},
        500: {"description": "Failed to fetch person thumbnail"},
    },
)
async def proxy_immich_person_thumbnail(
    external_person_id: str,
    uid: Annotated[str, Query(alias="uid")],
    exp: Annotated[int, Query(alias="exp")],
    sig: Annotated[str, Query(alias="sig")],
):
    """Proxy an Immich person thumbnail through Journiv."""
    from fastapi.responses import StreamingResponse

    try:
        user_id = uuid.UUID(uid)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid signature") from None
    if is_signature_expired(exp, settings.media_signed_url_grace_seconds):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Signed URL expired")
    if not verify_media_signature(
        IntegrationProvider.IMMICH.value,
        "person-thumbnail",
        external_person_id,
        str(user_id),
        exp,
        sig,
        settings.secret_key,
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid signature")

    try:
        response = await fetch_immich_person_thumbnail(user_id, external_person_id)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None
    except Exception as e:
        log_error(f"Immich person thumbnail proxy failed: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to fetch person thumbnail",
        ) from None

    if response.status_code in (401, 403):
        await _close_httpx_stream(response)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Immich authentication failed. Please reconnect your integration.",
        )
    if response.status_code == 404:
        await _close_httpx_stream(response)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Person thumbnail not found")
    try:
        response.raise_for_status()
    except httpx.HTTPStatusError as e:
        await _close_httpx_stream(response)
        raise HTTPException(status_code=e.response.status_code, detail="Immich provider error") from None

    return StreamingResponse(
        response.aiter_bytes(),
        media_type=response.headers.get("content-type", "image/jpeg"),
        headers={
            "Cache-Control": "private, max-age=86400",
            "X-Provider": IntegrationProvider.IMMICH.value,
        },
        background=BackgroundTask(_close_httpx_stream, response),
    )

@router.get(
    "/{provider}/proxy/{asset_id}/thumbnail",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Integration not found or inactive"},
        401: {"description": "Not authenticated or provider authentication failed"},
        404: {"description": "Asset not found"},
        500: {"description": "Failed to fetch thumbnail"},
    }
)
async def proxy_thumbnail(
    provider: IntegrationProvider,
    asset_id: str,
    uid: Annotated[str, Query(alias="uid")],
    exp: Annotated[int, Query(alias="exp")],
    sig: Annotated[str, Query(alias="sig")],
):
    """
    Proxy an asset's thumbnail from the provider.

    Proxies the thumbnail to the browser while handling authentication
    and caching.
    """
    from fastapi.responses import StreamingResponse

    try:
        user_id = uuid.UUID(uid)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid signature") from None
    if is_signature_expired(exp, settings.media_signed_url_grace_seconds):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Signed URL expired")
    if not verify_media_signature(
        provider.value,
        "thumbnail",
        asset_id,
        str(user_id),
        exp,
        sig,
        settings.secret_key,
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid signature")

    # 1. Fetch asset stream using service
    # Database session is managed internally by fetch_proxy_asset during credential retrieval
    # and closed before the HTTP streaming begins to prevent connection leaks
    try:
        response = await fetch_proxy_asset(
            user_id=user_id,
            provider=provider,
            asset_id=asset_id,
            variant="thumbnail",
        )
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None
    except Exception as e:
        log_error(f"Proxy thumbnail failed: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Failed to fetch thumbnail") from None

    # Handle provider errors
    if response.status_code in (401, 403):
        log_warning(f"Invalid {provider} token for user {user_id}")
        await _update_integration_error_state(user_id, provider, "Authentication failed")
        await _close_httpx_stream(response)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"{provider} authentication failed. Please reconnect your integration."
        )

    if response.status_code == 404:
        await _close_httpx_stream(response)
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Asset {asset_id} not found in {provider}"
        )

    try:
        response.raise_for_status()
    except httpx.HTTPStatusError as e:
        await _close_httpx_stream(response)
        detail = f"{provider} provider error"
        raise HTTPException(
            status_code=e.response.status_code,
            detail=detail
        ) from None

    # Stream the thumbnail to the client without buffering entire file in memory
    return StreamingResponse(
        response.aiter_bytes(),
        media_type=response.headers.get("content-type", "image/jpeg"),
        headers={
            "Cache-Control": "private, max-age=3600",
            "X-Provider": provider.value
        },
        background=BackgroundTask(_close_httpx_stream, response)
    )


@router.get(
    "/{provider}/proxy/{asset_id}/original",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Integration not found or inactive"},
        401: {"description": "Not authenticated or provider authentication failed"},
        404: {"description": "Asset not found"},
        416: {"description": "Range not satisfiable"},
        500: {"description": "Failed to fetch original file"},
    }
)
async def proxy_original(
    provider: IntegrationProvider,
    asset_id: str,
    uid: Annotated[str, Query(alias="uid")],
    exp: Annotated[int, Query(alias="exp")],
    sig: Annotated[str, Query(alias="sig")],
    range_header: Annotated[Optional[str], Header(alias="Range")] = None
):
    """
    Proxy an asset's original file from the provider.

    Supports Range requests for video streaming and seeking.
    """
    from fastapi.responses import StreamingResponse

    try:
        user_id = uuid.UUID(uid)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid signature") from None
    if is_signature_expired(exp, settings.media_signed_url_grace_seconds):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Signed URL expired")
    if not verify_media_signature(
        provider.value,
        "original",
        asset_id,
        str(user_id),
        exp,
        sig,
        settings.secret_key,
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid signature")

    # 1. Fetch asset stream using service
    # Database session is managed internally by fetch_proxy_asset during credential retrieval
    # and closed before the HTTP streaming begins to prevent connection leaks
    try:
        response = await fetch_proxy_asset(
            user_id=user_id,
            provider=provider,
            asset_id=asset_id,
            variant="original",
            range_header=range_header,
        )
    except ImmichAssetNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Asset {asset_id} not found in {provider}",
        ) from None
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from None
    except Exception as e:
        log_error(f"Proxy original failed: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to fetch original file",
        ) from None

    # Handle provider errors
    if response.status_code in (401, 403):
        log_warning(f"Invalid {provider} token for user {user_id}")
        await _update_integration_error_state(user_id, provider, "Authentication failed")
        await _close_httpx_stream(response)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"{provider} authentication failed. Please reconnect your integration."
        )

    if response.status_code == 404:
        await _close_httpx_stream(response)
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Asset {asset_id} not found in {provider}"
        )

    if response.status_code == 416:
        await _close_httpx_stream(response)
        raise HTTPException(
            status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
            detail="Range Not Satisfiable"
        )

    try:
        response.raise_for_status()
    except httpx.HTTPStatusError as e:
        await _close_httpx_stream(response)
        raise HTTPException(
            status_code=e.response.status_code,
            detail=f"{provider} provider error"
        ) from None

    response_headers = {
        "Cache-Control": "private, max-age=3600",
        "X-Provider": provider.value,
    }

    if "content-range" in response.headers:
        response_headers["Content-Range"] = response.headers["content-range"]
    if "accept-ranges" in response.headers:
        response_headers["Accept-Ranges"] = response.headers["accept-ranges"]
    if "content-length" in response.headers:
        response_headers["Content-Length"] = response.headers["content-length"]

    status_code = (
        status.HTTP_206_PARTIAL_CONTENT
        if response.status_code == 206
        else status.HTTP_200_OK
    )

    return StreamingResponse(
        response.aiter_bytes(),
        status_code=status_code,
        media_type=response.headers.get("content-type", "application/octet-stream"),
        headers=response_headers,
        background=BackgroundTask(_close_httpx_stream, response)
    )


def _ente_error_response(e: EnteUpstreamError) -> HTTPException:
    """Map a museum error to a client response; 401/403 mean reconnect."""
    if e.status_code in (401, 403):
        return HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Ente rejected the album token. Re-paste the album link to reconnect.",
        )
    if e.status_code == 404:
        return HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Asset not found in the Ente album"
        )
    return HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY, detail=f"Ente server error ({e.status_code})"
    )


@router.get(
    "/ente/diff",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Ente integration not connected or invalid request"},
        401: {"description": "Not authenticated or Ente token rejected"},
        404: {"description": "Album not found"},
        502: {"description": "Ente server error"},
    },
)
async def ente_diff(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    sinceTime: Annotated[int, Query(ge=0)] = 0,
):
    """
    Proxy one page of the linked public Ente album's diff.

    Returns museum's `{diff: [...], hasMore}` verbatim. Every row is
    ciphertext: file keys stay wrapped with the collection key, which only
    the browser holds — the server cannot open anything it returns here.
    """
    try:
        return await fetch_ente_diff(current_user.id, sinceTime)
    except EnteUpstreamError as e:
        raise _ente_error_response(e) from None
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)
        ) from None


async def _ente_file_stream(kind: str, file_id: int, current_user: User):
    from fastapi.responses import StreamingResponse

    try:
        response = await fetch_ente_file(current_user.id, kind, file_id)
    except EnteUpstreamError as e:
        raise _ente_error_response(e) from None
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)
        ) from None
    return StreamingResponse(
        response.aiter_bytes(),
        media_type=response.headers.get("content-type", "application/octet-stream"),
        headers={"Cache-Control": "private, no-store", "X-Provider": "ente"},
        background=BackgroundTask(_close_httpx_stream, response),
    )


@router.get(
    "/ente/media",
    status_code=status.HTTP_200_OK,
    responses={
        401: {"description": "Not authenticated"},
        403: {"description": "Account inactive"},
        422: {"description": "Invalid or too many moment_id values"},
        500: {"description": "Failed to list Ente media"},
    },
)
async def list_ente_media_refs(
    moment_id: Annotated[list[uuid.UUID], Query(min_length=1, max_length=200)],
    current_user: Annotated[User, Depends(get_current_user_detached)],
):
    """
    The caller's own Ente reference rows across the given moments.

    Thin clients (the Android app, journoid #150) use this to resolve the
    museum file id behind each attached Ente media row: MomentMediaThumbnail
    carries no external id, so without it an Ente photo is an anonymous row
    whose signed thumbnail is null. Wire-compatible with the retired host
    overlay's `/ente/media` response (`{items: [...]}`), so the client's
    mapping is unchanged. Ids only — no keys, no bytes.
    """
    from sqlmodel import col

    from app.core.access import media_authored_by
    from app.models.integration import IntegrationProvider
    from app.models.moment import MomentMedia
    from app.schemas.media import EnteMediaListResponse, EnteMediaRefResponse

    with get_session_context() as session:
        rows = session.exec(
            select(MomentMedia)
            .where(media_authored_by(current_user.id))
            .where(MomentMedia.external_provider == IntegrationProvider.ENTE.value)
            .where(col(MomentMedia.moment_id).in_(moment_id))
            .where(col(MomentMedia.external_asset_id).is_not(None))
            .order_by(col(MomentMedia.created_at).asc(), col(MomentMedia.id).asc())
        ).all()
        # Materialize the response INSIDE the session: ORM rows are detached
        # once the context exits, and reading a column then raises
        # DetachedInstanceError (500 on live, 2026-12-16 — the phone showed
        # every Ente attachment as "media unavailable").
        response = EnteMediaListResponse(
            items=[
                EnteMediaRefResponse(
                    media_id=row.id,
                    moment_id=row.moment_id,
                    asset_id=row.external_asset_id,
                    media_type=row.media_type.value,
                    mime_type=row.mime_type,
                )
                for row in rows
            ]
        )
    return response


@router.get(
    "/ente/preview/{file_id}",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Ente integration not connected or invalid file id"},
        401: {"description": "Not authenticated or Ente token rejected"},
        404: {"description": "Asset not found"},
        502: {"description": "Ente server error"},
    },
)
async def ente_preview(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    file_id: int,
):
    """Stream an asset's encrypted thumbnail. Ciphertext only — decrypt in the browser."""
    return await _ente_file_stream("preview", file_id, current_user)


@router.get(
    "/ente/download/{file_id}",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Ente integration not connected or invalid file id"},
        401: {"description": "Not authenticated or Ente token rejected"},
        404: {"description": "Asset not found"},
        502: {"description": "Ente server error"},
    },
)
async def ente_download(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    file_id: int,
):
    """Stream an asset's encrypted original. Ciphertext only — decrypt in the browser."""
    return await _ente_file_stream("download", file_id, current_user)


# --- Ente account mode (phase 2a) -------------------------------------------
#
# The browser holds the museum account token it earned at SRP login and sends
# it per request as X-Auth-Token. These endpoints forward it and store
# nothing: the token never becomes a journiv-side credential, and the KEK /
# master key / decrypted bytes never appear anywhere in this code. The SRP
# and 2FA routes need no token at all — their payloads are handshake math.

async def _ente_base_url() -> str:
    """The museum API origin for this instance (admin-configurable)."""
    return settings.ente_base_url


def _ente_account_token(
    x_auth_token: Optional[str],
) -> str:
    if not x_auth_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing X-Auth-Token (sign in to the Ente account first)",
        )
    return x_auth_token


@router.get(
    "/ente/account/srp-attributes",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid email or Ente server error"},
        401: {"description": "Not authenticated"},
        404: {"description": "No Ente account with that email"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_srp_attributes(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    email: Annotated[str, Query()],
) -> dict:
    """
    Fetch the account's SRP attributes for an email. Mirrors museum's own
    `GET /users/srp/attributes?email=` — a public upstream route whose
    payload is salt/params only; no secret crosses either hop.
    """
    if not email.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="email is required"
        )
    try:
        return await ente.account_json(
            await _ente_base_url(),
            None,
            "GET",
            ente.MUSEUM_SRP_ATTRIBUTES,
            params={"email": email.strip()},
        )
    except EnteUpstreamError as e:
        if e.status_code == 404:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="No Ente account exists for that email",
            ) from None
        raise _ente_account_error_response(e) from None
    except httpx.HTTPError as e:
        log_error(e, user_id=current_user.id)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Could not reach the Ente server",
        ) from None


@router.post(
    "/ente/account/create-session",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid SRP payload"},
        401: {"description": "Not authenticated"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_create_session(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    body: dict,
) -> dict:
    """Forward the SRP client ephemeral (srpA). Handshake math only."""
    try:
        return await ente.account_json(
            await _ente_base_url(),
            None,
            "POST",
            ente.MUSEUM_SRP_CREATE_SESSION,
            json_body=body if isinstance(body, dict) else {},
        )
    except EnteUpstreamError as e:
        raise _ente_account_login_error_response(e) from None
    except httpx.HTTPError as e:
        raise _ente_reach_error(e, current_user.id) from None


@router.post(
    "/ente/account/verify-session",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid SRP payload"},
        401: {"description": "Not authenticated (journiv or museum SRP failure)"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_verify_session(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    body: dict,
) -> dict:
    """
    Forward the SRP proof (srpM1). Museum's answer carries the token (or a
    two-factor challenge) and the account's keyAttributes — all consumed
    browser-side; this server stores nothing from it.
    """
    try:
        return await ente.account_json(
            await _ente_base_url(),
            None,
            "POST",
            ente.MUSEUM_SRP_VERIFY_SESSION,
            json_body=body if isinstance(body, dict) else {},
        )
    except EnteUpstreamError as e:
        raise _ente_account_login_error_response(e) from None
    except httpx.HTTPError as e:
        raise _ente_reach_error(e, current_user.id) from None


@router.post(
    "/ente/account/two-factor-verify",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid TOTP code"},
        401: {"description": "Not authenticated"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_two_factor_verify(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    body: dict,
) -> dict:
    """Forward a TOTP code against a pending two-factor session."""
    try:
        return await ente.account_json(
            await _ente_base_url(),
            None,
            "POST",
            ente.MUSEUM_TWO_FACTOR_VERIFY,
            json_body=body if isinstance(body, dict) else {},
        )
    except EnteUpstreamError as e:
        raise _ente_account_login_error_response(e) from None
    except httpx.HTTPError as e:
        raise _ente_reach_error(e, current_user.id) from None


@router.post(
    "/ente/account/logout",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid request"},
        401: {"description": "Not authenticated or museum token rejected"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_logout(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    x_auth_token: Annotated[Optional[str], Header(alias="X-Auth-Token")] = None,
) -> dict:
    """
    Terminate the museum session the presented token belongs to (Sign out).

    Museum revokes exactly that session, so a copied token stops working.
    The browser calls this best-effort: if the server is unreachable it still
    forgets the token locally, and this route is not a login route — it needs
    the token it is retiring.
    """
    token = _ente_account_token(x_auth_token)
    try:
        return await ente.account_json(
            await _ente_base_url(), token, "POST", ente.MUSEUM_LOGOUT
        )
    except EnteUpstreamError as e:
        # Museum answers 401 for a token that no longer authenticates (deleted
        # by another tab, or expired) — the authenticated route group rejects
        # it before the controller's zero-row delete is reachable
        # (ente-src: cmd/museum/main.go privateAPI + middleware/auth.go).
        # Logout is idempotent by intent: the state we want, "this token does
        # not work", already holds. Reporting it as a failure would leave a
        # retry that can never succeed and a warning that can never clear.
        #
        # Provenance matters, though, and a status code alone does not carry
        # it. Museum's middleware answers three different 401s
        # (`middleware/auth.go`): "invalid token" and "token expired" mean the
        # credential is dead, while "missing token" means the header never
        # arrived — an intermediary stripped it, and the session may be live.
        # A reverse proxy or WAF in front of museum also emits 401s, with a
        # body that is not museum's. Only museum's own two dead-token answers
        # are treated as confirmed `already_revoked`; everything else stays
        # unconfirmed, because the alternative is destroying every local
        # handle while the session stays open. 403 is never treated as
        # revoked: museum emits none on this route (the one 403 producer,
        # `RejectAuthApp`, wraps the storage group), so a 403 is an
        # intermediary's and the token is not known to be dead.
        if _museum_says_token_is_dead(e):
            return {"status": "ok", "already_revoked": True}
        raise _ente_account_error_response(e) from None
    except httpx.HTTPError as e:
        raise _ente_reach_error(e, current_user.id) from None


@router.get(
    "/ente/account/collections",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid request"},
        401: {"description": "Not authenticated or museum token rejected"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_collections(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    x_auth_token: Annotated[Optional[str], Header(alias="X-Auth-Token")] = None,
    sinceTime: Annotated[int, Query(ge=0)] = 0,
) -> dict:
    """
    One page of the account's owned collections. Rows are encrypted; their
    keys open only under the master key the browser derived from its KEK.
    """
    token = _ente_account_token(x_auth_token)
    try:
        return await ente.account_json(
            await _ente_base_url(),
            token,
            "GET",
            ente.MUSEUM_COLLECTIONS,
            params={"sinceTime": sinceTime},
        )
    except EnteUpstreamError as e:
        raise _ente_account_error_response(e) from None
    except httpx.HTTPError as e:
        raise _ente_reach_error(e, current_user.id) from None


@router.get(
    "/ente/account/collection-diff",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid request"},
        401: {"description": "Not authenticated or museum token rejected"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_collection_diff(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    collectionID: Annotated[str, Query()],
    x_auth_token: Annotated[Optional[str], Header(alias="X-Auth-Token")] = None,
    sinceTime: Annotated[int, Query(ge=0)] = 0,
) -> dict:
    """
    One page of one owned collection's file diff — the same row shape as the
    share-link diff, with per-file keys wrapped under that collection's key.
    """
    token = _ente_account_token(x_auth_token)
    try:
        return await ente.account_json(
            await _ente_base_url(),
            token,
            "GET",
            ente.MUSEUM_COLLECTION_DIFF,
            params={"collectionID": collectionID, "sinceTime": sinceTime},
        )
    except EnteUpstreamError as e:
        raise _ente_account_error_response(e) from None
    except httpx.HTTPError as e:
        raise _ente_reach_error(e, current_user.id) from None


# Museum's middleware answers exactly these two when a token no longer
# authenticates (`ente-src server/pkg/middleware/auth.go`). "missing token" is
# deliberately absent: it means the header did not arrive, not that the
# credential is dead.
_MUSEUM_DEAD_TOKEN_ERRORS = frozenset({"invalid token", "token expired"})


def _museum_says_token_is_dead(e: EnteUpstreamError) -> bool:
    """True only for museum's own 401 naming a dead token.

    Status alone is not enough: a proxy in front of museum can 401 too, and
    museum itself answers "missing token" when the header was stripped.
    """
    if e.status_code != 401:
        return False
    payload = e.payload
    if not isinstance(payload, dict):
        return False
    error = payload.get("error")
    # A string check, not just membership: a body like {"error": ["invalid
    # token"]} is valid JSON but unhashable, and `x in frozenset` would raise
    # TypeError — an unhandled 500 where the safe answer is "unconfirmed".
    return isinstance(error, str) and error in _MUSEUM_DEAD_TOKEN_ERRORS


def _ente_account_error_response(e: EnteUpstreamError) -> HTTPException:
    """Like _ente_error_response, but 401 means re-login (no stored token)."""
    if e.status_code in (401, 403):
        return HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Ente rejected the account token. Sign in again.",
        )
    return _ente_error_response(e)


def _ente_account_login_error_response(e: EnteUpstreamError) -> HTTPException:
    """Account LOGIN routes: a museum 401 here is a wrong password or an
    expired SRP session — never an album-key problem, so the phase-1 copy
    must not leak into this flow."""
    if e.status_code in (401, 403):
        return HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Ente rejected the sign-in. Check your email and password.",
        )
    return _ente_error_response(e)


def _ente_reach_error(e: httpx.HTTPError, user_id) -> HTTPException:
    log_error(e, user_id=user_id)
    return HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        detail="Could not reach the Ente server",
    )


async def _ente_account_file_stream(
    kind: str, file_id: int, x_auth_token: Optional[str]
):
    from fastapi.responses import StreamingResponse

    token = _ente_account_token(x_auth_token)
    try:
        response = await ente.account_file_bytes(
            await _ente_base_url(), token, kind, file_id
        )
    except EnteUpstreamError as e:
        raise _ente_account_error_response(e) from None
    except httpx.HTTPError as e:
        raise _ente_reach_error(e, None) from None
    return StreamingResponse(
        response.aiter_bytes(),
        media_type=response.headers.get("content-type", "application/octet-stream"),
        headers={"Cache-Control": "private, no-store", "X-Provider": "ente"},
        background=BackgroundTask(_close_httpx_stream, response),
    )


@router.get(
    "/ente/account/preview/{file_id}",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid file id"},
        401: {"description": "Not authenticated or museum token rejected"},
        404: {"description": "File not found"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_preview(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    file_id: int,
    x_auth_token: Annotated[Optional[str], Header(alias="X-Auth-Token")] = None,
):
    """Stream an account file's encrypted thumbnail. Ciphertext only."""
    return await _ente_account_file_stream("preview", file_id, x_auth_token)


@router.get(
    "/ente/account/download/{file_id}",
    status_code=status.HTTP_200_OK,
    responses={
        400: {"description": "Invalid file id"},
        401: {"description": "Not authenticated or museum token rejected"},
        404: {"description": "File not found"},
        502: {"description": "Ente server error"},
    },
)
async def ente_account_download(
    current_user: Annotated[User, Depends(get_current_user_detached)],
    file_id: int,
    x_auth_token: Annotated[Optional[str], Header(alias="X-Auth-Token")] = None,
):
    """
    Stream an account file's encrypted original — the phase-2b surface that
    removes the thumbnail-only limit. Ciphertext only.
    """
    return await _ente_account_file_stream("download", file_id, x_auth_token)


# TODO Future: Add admin endpoint to trigger batch sync
# @router.post("/admin/sync-all")
# async def admin_sync_all(
#     current_user: Annotated[User, Depends(get_current_admin)],  # Requires admin role
#     background_tasks: BackgroundTasks
# ) -> dict:
#     """Trigger sync for all active integrations (admin only)"""
#     pass
