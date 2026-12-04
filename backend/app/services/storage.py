import os
import re
import shutil
from abc import ABC, abstractmethod
from pathlib import Path

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,128}$")


def assert_safe_id(value: str, label: str) -> str:
    if not SAFE_ID_RE.match(value):
        raise ValueError(f"Invalid {label} identifier.")
    return value


def sanitize_filename(raw_name: str) -> str:
    base = Path(raw_name).name
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "_", base)[:180]
    return cleaned or "video.mp4"


class StorageProvider(ABC):
    kind: str

    @abstractmethod
    def save_video_from_temp(self, temp_path: Path, uid: str, video_id: str, filename: str) -> str:
        ...

    @abstractmethod
    def find_user_video_file(self, uid: str, video_id: str) -> Path | None:
        ...

    @abstractmethod
    def delete_video_artifacts(self, uid: str, video_id: str) -> None:
        ...


class LocalDiskStorage(StorageProvider):
    kind = "local"

    def __init__(self) -> None:
        self.uploads_root = Path(os.getenv("UPLOAD_DIR", "./uploads")).resolve()
        self.thumbnails_root = Path(os.getenv("THUMBNAILS_DIR", "./thumbnails")).resolve()
        self.uploads_root.mkdir(parents=True, exist_ok=True)
        self.thumbnails_root.mkdir(parents=True, exist_ok=True)

    def _confine(self, base: Path, target: Path) -> Path:
        resolved = target.resolve()
        if base not in resolved.parents and resolved != base:
            raise ValueError("Path traversal rejected.")
        return resolved

    def save_video_from_temp(self, temp_path: Path, uid: str, video_id: str, filename: str) -> str:
        assert_safe_id(uid, "uid")
        assert_safe_id(video_id, "video_id")
        safe_name = sanitize_filename(filename)
        target_dir = self._confine(self.uploads_root, self.uploads_root / uid / video_id)
        target_dir.mkdir(parents=True, exist_ok=True)
        target_file = self._confine(target_dir, target_dir / safe_name)
        shutil.move(str(temp_path), str(target_file))
        return f"/uploads/{uid}/{video_id}/{safe_name}"

    def find_user_video_file(self, uid: str, video_id: str) -> Path | None:
        assert_safe_id(uid, "uid")
        assert_safe_id(video_id, "video_id")
        target_dir = self._confine(self.uploads_root, self.uploads_root / uid / video_id)
        if not target_dir.exists():
            return None
        for entry in target_dir.iterdir():
            if entry.is_file() and not entry.name.startswith("."):
                return self._confine(target_dir, entry)
        return None

    def delete_video_artifacts(self, uid: str, video_id: str) -> None:
        assert_safe_id(uid, "uid")
        assert_safe_id(video_id, "video_id")
        target_dir = self._confine(self.uploads_root, self.uploads_root / uid / video_id)
        thumb_file = self._confine(self.thumbnails_root, self.thumbnails_root / uid / f"{video_id}.jpg")
        if target_dir.exists():
            shutil.rmtree(target_dir, ignore_errors=True)
        if thumb_file.exists():
            thumb_file.unlink(missing_ok=True)


def get_storage_provider() -> StorageProvider:
    return LocalDiskStorage()
