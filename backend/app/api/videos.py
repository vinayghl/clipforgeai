import os
import tempfile
import uuid
from pathlib import Path
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from firebase_admin import auth as firebase_auth

from app.services.ffprobe import probe_video_file
from app.services.storage import assert_safe_id, get_storage_provider, sanitize_filename

router = APIRouter(prefix="/api/videos", tags=["videos"])
bearer_scheme = HTTPBearer()
ALLOWED_EXTENSIONS = {".mp4", ".mov", ".mkv", ".webm", ".m4v"}
MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_SIZE_MB", "2048")) * 1024 * 1024


def get_current_uid(credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme)) -> str:
    try:
        decoded = firebase_auth.verify_id_token(credentials.credentials)
        return assert_safe_id(str(decoded["uid"]), "uid")
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Invalid or expired Firebase ID token.") from exc


@router.post("/upload")
async def upload_video(
    video: UploadFile = File(...),
    videoId: str | None = Form(default=None),
    autoStart: bool = Form(default=True),
    uid: str = Depends(get_current_uid),
):
    ext = Path(video.filename or "").suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=400, detail=f"Unsupported format: {ext}")

    resolved_video_id = assert_safe_id(videoId, "videoId") if videoId else f"vid_{uuid.uuid4().hex}"
    storage = get_storage_provider()

    total_bytes = 0
    with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tmp:
        tmp_path = Path(tmp.name)
        while chunk := await video.read(1024 * 1024):
            total_bytes += len(chunk)
            if total_bytes > MAX_UPLOAD_BYTES:
                tmp_path.unlink(missing_ok=True)
                raise HTTPException(status_code=413, detail="Uploaded video exceeds maximum file size.")
            tmp.write(chunk)

    safe_name = sanitize_filename(video.filename or "video.mp4")
    file_path = storage.save_video_from_temp(tmp_path, uid, resolved_video_id, safe_name)

    celery_task_id = None
    if autoStart:
        try:
            from worker.celery_worker import run_autonomous_video_pipeline_task

            disk_file = storage.find_user_video_file(uid, resolved_video_id)
            if disk_file:
                async_res = run_autonomous_video_pipeline_task.delay(uid, resolved_video_id, str(disk_file))
                celery_task_id = async_res.id
        except Exception:
            celery_task_id = None

    return {
        "videoId": resolved_video_id,
        "filename": safe_name,
        "originalName": video.filename,
        "mimeType": video.content_type or "video/mp4",
        "fileSize": total_bytes,
        "filePath": file_path,
        "storageProvider": storage.kind,
        "autoPipelineJobId": celery_task_id,
    }


@router.post("/{video_id}/inspect")
def inspect_video(video_id: str, uid: str = Depends(get_current_uid)):
    assert_safe_id(video_id, "video_id")
    storage = get_storage_provider()
    disk_path = storage.find_user_video_file(uid, video_id)
    if not disk_path:
        raise HTTPException(status_code=404, detail="Uploaded video not found on storage.")
    return probe_video_file(disk_path)


@router.delete("/{video_id}")
def delete_video(video_id: str, uid: str = Depends(get_current_uid)):
    assert_safe_id(video_id, "video_id")
    storage = get_storage_provider()
    storage.delete_video_artifacts(uid, video_id)
    return {"deleted": True, "videoId": video_id}
