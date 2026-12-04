import uuid
from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.api.videos import get_current_uid
from app.services.highlight_pipeline import (
    cut_highlight_clip,
    extract_audio_mp3,
    gemini_api_configured,
)
from app.services.storage import assert_safe_id, get_storage_provider

router = APIRouter(tags=["highlights"])


class ProcessHighlightsBody(BaseModel):
    maxClips: int = 5
    regenerate: bool = False


@router.post("/api/videos/{video_id}/process-highlights")
def enqueue_highlight_processing(
    video_id: str,
    body: ProcessHighlightsBody,
    uid: str = Depends(get_current_uid),
):
    assert_safe_id(video_id, "video_id")
    storage = get_storage_provider()
    video_path = storage.find_user_video_file(uid, video_id)
    if not video_path:
        raise HTTPException(status_code=404, detail="Source video not found on storage.")
    if not gemini_api_configured():
        raise HTTPException(status_code=503, detail="GEMINI_API_KEY is not configured.")

    job_id = f"job_{uuid.uuid4().hex}"
    return {
        "jobId": job_id,
        "uid": uid,
        "sourceVideoId": video_id,
        "stage": "audio_extraction",
        "status": "queued",
        "progress": 10,
        "maxClips": max(1, min(8, body.maxClips)),
        "regenerate": body.regenerate,
        "helpers": {
            "audioExtractor": extract_audio_mp3.__name__,
            "clipRenderer": cut_highlight_clip.__name__,
        },
    }


@router.get("/api/clips/{clip_id}/stream")
def stream_generated_clip(
    clip_id: str,
    download: int = Query(default=0),
    uid: str = Depends(get_current_uid),
):
    assert_safe_id(clip_id, "clip_id")
    processed_path = Path("./processed") / uid / f"{clip_id}.mp4"
    if not processed_path.exists():
        raise HTTPException(status_code=404, detail="Clip file not found.")
    headers = {}
    if download == 1:
        headers["Content-Disposition"] = f'attachment; filename="{clip_id}.mp4"'
    return FileResponse(path=processed_path, media_type="video/mp4", headers=headers)


@router.delete("/api/clips/{clip_id}")
def delete_generated_clip(clip_id: str, uid: str = Depends(get_current_uid)):
    assert_safe_id(clip_id, "clip_id")
    processed_path = Path("./processed") / uid / f"{clip_id}.mp4"
    thumb_path = Path("./thumbnails") / uid / f"{clip_id}.jpg"
    processed_path.unlink(missing_ok=True)
    thumb_path.unlink(missing_ok=True)
    return {"deleted": True, "clipId": clip_id}
