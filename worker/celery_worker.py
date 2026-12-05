import os
import tempfile
import uuid
from pathlib import Path
from celery import Celery

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")

celery_app = Celery("clipforge_worker", broker=REDIS_URL, backend=REDIS_URL)
celery_app.conf.update(
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    timezone="Asia/Kolkata",
    enable_utc=True,
    task_acks_late=True,
    worker_prefetch_multiplier=1,
    broker_connection_retry_on_startup=True,
)


def _resolve_processed_dir() -> Path:
    explicit = os.getenv("PROCESSED_DIR", "").strip()
    if explicit:
        return Path(explicit)
    base = (os.getenv("RENDER_DISK_PATH", "") or os.getenv("DATA_DIR", "")).strip()
    if base:
        return Path(base) / "processed"
    return Path("./processed")


@celery_app.task(bind=True, max_retries=3, default_retry_delay=15)
def inspect_uploaded_video_task(self, file_path: str) -> dict:
    from backend.app.services.ffprobe import probe_video_file

    target = Path(file_path)
    if not target.exists():
        raise FileNotFoundError(f"Video file missing: {file_path}")
    return dict(probe_video_file(target))


@celery_app.task(bind=True, max_retries=3, default_retry_delay=30)
def edit_and_publish_clip_task(
    self,
    uid: str,
    video_path: str,
    clip_spec: dict,
    cues: list[dict],
    has_audio: bool,
    auto_publish: bool = True,
) -> dict:
    from backend.app.services.highlight_pipeline import (
        cut_highlight_clip,
        generate_word_highlighted_ass,
    )

    clip_id = clip_spec.get("clipId") or f"clip_{uuid.uuid4().hex}"
    out_dir = _resolve_processed_dir() / uid
    out_dir.mkdir(parents=True, exist_ok=True)
    out_mp4 = out_dir / f"{clip_id}.mp4"
    out_ass = out_dir / f"{clip_id}.ass"

    if cues:
        generate_word_highlighted_ass(out_ass, cues)

    cut_highlight_clip(
        video_path=Path(video_path),
        output_clip_path=out_mp4,
        start_time=float(clip_spec["startTime"]),
        duration=float(clip_spec["duration"]),
        has_audio=has_audio,
        ass_path=out_ass if cues else None,
    )

    return {
        "clipId": clip_id,
        "status": "PUBLISHED_READY" if auto_publish else "EDITING AND RENDERING",
        "filePath": f"/processed/{uid}/{clip_id}.mp4",
    }


@celery_app.task(bind=True, max_retries=2, default_retry_delay=30)
def run_autonomous_video_pipeline_task(
    self,
    uid: str,
    video_id: str,
    file_path: str,
    max_clips: int = 5,
    auto_publish: bool = True,
) -> dict:
    from backend.app.services.ffprobe import probe_video_file
    from backend.app.services.highlight_pipeline import (
        extract_audio_mp3,
        transcribe_with_whisper,
    )

    target = Path(file_path)
    if not target.exists():
        raise FileNotFoundError(f"Video file missing: {file_path}")

    meta = probe_video_file(target)
    with tempfile.TemporaryDirectory() as tmpdir:
        audio_path = Path(tmpdir) / f"{video_id}.mp3"
        extract_audio_mp3(target, audio_path)
        segments = transcribe_with_whisper(audio_path)

    return {
        "videoId": video_id,
        "duration": meta.get("duration", 0),
        "transcriptSegments": len(segments),
        "maxClips": max_clips,
        "autoPublish": auto_publish,
        "stage": "FINDING HIGHLIGHTS",
    }
