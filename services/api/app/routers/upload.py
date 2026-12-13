import os
import tempfile

import magic
from fastapi import APIRouter, Depends, UploadFile

from common.audio_formats import SUPPORTED_LABEL, detect_format, may_probe
from common.cache import content_hash
from common.config import get_settings
from common.db.models import User
from common.ffprobe import ProbeError, probe_upload
from common.media_registry import register_media
from common.storage import object_exists, upload_file

from ..deps import require_user
from ..errors import ApiError
from ..schemas.media import UploadResponse

router = APIRouter()



@router.post("", response_model=UploadResponse)
async def upload(file: UploadFile, current_user: User = Depends(require_user)) -> UploadResponse:
    settings = get_settings()
    max_bytes = settings.max_upload_mb * 1024 * 1024

    fd, tmp_path = tempfile.mkstemp(prefix="up_")
    size = 0
    try:
        with os.fdopen(fd, "wb") as tmp:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > max_bytes:
                    raise ApiError(
                        "FILE_TOO_LARGE",
                        f"파일이 {settings.max_upload_mb}MB 제한을 초과했습니다.",
                        {"max_mb": settings.max_upload_mb},
                    )
                tmp.write(chunk)

        # Magic-byte sniffing + ffprobe container name, not the client-supplied extension/Content-Type (§14.2).
        detected_mime = magic.from_file(tmp_path, mime=True)
        if not may_probe(detected_mime):
            raise ApiError(
                "UNSUPPORTED_FORMAT",
                f"지원하지 않는 오디오 형식입니다. 지원 형식: {SUPPORTED_LABEL}",
                {"detected_mime": detected_mime},
            )
        try:
            meta = probe_upload(tmp_path, settings.max_upload_duration_sec)
        except ProbeError as exc:
            raise ApiError(
                "UNSUPPORTED_FORMAT",
                f"파일을 읽을 수 없습니다. 지원 형식: {SUPPORTED_LABEL}",
                {"reason": str(exc), "detected_mime": detected_mime},
            )

        detected = detect_format(detected_mime, meta.get("format_name"), meta["has_audio"])
        if not detected:
            raise ApiError(
                "UNSUPPORTED_FORMAT",
                f"지원하지 않는 오디오 형식입니다. 지원 형식: {SUPPORTED_LABEL}",
                {"detected_mime": detected_mime, "format_name": meta.get("format_name")},
            )
        ext, detected_mime = detected

        if meta["duration_sec"] > settings.max_upload_duration_sec:
            raise ApiError(
                "FILE_TOO_LARGE",
                f"{settings.max_upload_duration_sec // 60}분을 초과하는 파일은 업로드할 수 없습니다.",
                {"duration_sec": meta["duration_sec"], "max_sec": settings.max_upload_duration_sec},
            )

        file_hash = content_hash(tmp_path)
        storage_key = f"uploads/{file_hash}.{ext}"
        if not object_exists(storage_key):
            upload_file(tmp_path, storage_key, detected_mime)

        title = os.path.splitext(file.filename or "")[0] or None
        media_id = register_media(
            kind="source",
            source_type="upload",
            parent_id=None,
            content_hash=file_hash,
            storage_key=storage_key,
            mime_type=detected_mime,
            size_bytes=size,
            duration_sec=meta["duration_sec"],
            sample_rate=meta["sample_rate"],
            channels=meta["channels"],
            title=title,
            lineage={"op": "upload"},
            user_id=current_user.id,
        )

        return UploadResponse(
            media_id=media_id, title=title, duration_sec=meta["duration_sec"], content_hash=file_hash
        )
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
