import os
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
)


@celery_app.task(bind=True, max_retries=3, default_retry_delay=15)
def inspect_uploaded_video_task(self, file_path: str) -> dict:
    from backend.app.services.ffprobe import probe_video_file

    target = Path(file_path)
    if not target.exists():
        raise FileNotFoundError(f"Video file missing: {file_path}")
    return dict(probe_video_file(target))
