"""
Media and import job schemas.
"""
import uuid
from datetime import datetime
from typing import Any, Dict, Optional

from pydantic import BaseModel, Field, computed_field

from app.models.enums import JobStatus
from app.models.integration import AssetType
from app.schemas.entry import MomentMediaResponse


class ImmichImportJobResponse(BaseModel):
    """Response schema for import job status mapping to unified ImportJob."""
    job_id: uuid.UUID = Field(..., alias="id")
    moment_id: Optional[uuid.UUID] = None
    status: JobStatus
    total_items: int
    processed_items: int
    failed_items: int
    result_data: Optional[Dict[str, Any]] = None
    errors: Optional[list[str]] = None
    warnings: Optional[list[str]] = None
    created_at: datetime
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None

    @computed_field
    def progress_percent(self) -> float:
        """Calculate progress percentage for backward compatibility or UI."""
        if self.total_items == 0:
            return 0.0
        return ((self.processed_items + self.failed_items) / self.total_items) * 100

    class Config:
        from_attributes = True
        populate_by_name = True


class ImmichImportStartResponse(BaseModel):
    """Response when starting an async import job."""
    job_id: uuid.UUID
    status: str = "accepted"
    message: str
    total_assets: int
    media: list[MomentMediaResponse] = Field(default_factory=list)


class ImmichImportAsset(BaseModel):
    """Optional Immich asset metadata to seed placeholder media."""
    id: str
    type: Optional[AssetType] = None
    title: Optional[str] = None
    taken_at: Optional[datetime] = None
    thumb_url: Optional[str] = None
    original_url: Optional[str] = None
    metadata: Optional[Dict[str, Any]] = None


class MediaSignedUrlResponse(BaseModel):
    """Response schema for short-lived signed media URLs."""
    signed_url: str
    expires_at: int


class MediaBatchSignItem(BaseModel):
    """Single batch signing request item."""
    id: str
    variant: str


class MediaBatchSignRequest(BaseModel):
    """Batch signing request payload."""
    items: list[MediaBatchSignItem] = Field(..., min_length=1, max_length=100)


class MediaBatchSignResult(BaseModel):
    """Batch signing result for a single item."""
    id: str
    variant: str
    signed_url: str
    expires_at: int


class MediaBatchSignError(BaseModel):
    """Batch signing error for a single item."""
    id: str
    variant: str
    error: str


class MediaBatchSignResponse(BaseModel):
    """Batch signing response payload."""
    results: list[MediaBatchSignResult] = Field(default_factory=list)
    errors: list[MediaBatchSignError] = Field(default_factory=list)


class ImmichImportRequest(BaseModel):
    """Request to import assets from Immich."""
    asset_ids: list[str] = Field(..., min_length=1, max_length=100)
    moment_id: uuid.UUID
    assets: Optional[list[ImmichImportAsset]] = None


class EnteAttachAsset(BaseModel):
    """
    One Ente public-album asset to attach, as decrypted in the browser.

    `asset_id` is the museum's numeric file id; `file_type` is Ente's
    FileType (0 image, 1 video, 2 live photo). No key material is ever part
    of this schema — the collection key must not be sent.
    """
    asset_id: str = Field(..., pattern=r"^\d+$", max_length=20)
    title: Optional[str] = Field(default=None, max_length=255)
    file_type: int = Field(default=0, ge=0, le=2)
    file_size: Optional[int] = Field(default=None, gt=0)
    created_at: Optional[datetime] = None


class EnteAttachRequest(BaseModel):
    """Attach Ente album assets to a moment as external references."""
    moment_id: uuid.UUID
    assets: list[EnteAttachAsset] = Field(..., min_length=1, max_length=100)


class EnteAttachResponse(BaseModel):
    media: list[MomentMediaResponse]


class EnteMediaRefResponse(BaseModel):
    """One Ente pointer row, for thin clients resolving attached assets.

    Wire-compatible with the retired host overlay's /ente/media items: the
    Android client maps these fields directly. No key material, ever.
    """
    media_id: uuid.UUID
    moment_id: uuid.UUID
    asset_id: str
    media_type: str
    mime_type: str


class EnteMediaListResponse(BaseModel):
    items: list[EnteMediaRefResponse]
