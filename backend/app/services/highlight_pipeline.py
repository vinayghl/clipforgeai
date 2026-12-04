import json
import os
import subprocess
from pathlib import Path
from typing import Any


def extract_audio_mp3(video_path: Path, output_audio_path: Path) -> Path:
    output_audio_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(video_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "48k",
        str(output_audio_path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"FFmpeg audio extraction failed: {result.stderr[-300:]}")
    return output_audio_path


def cut_highlight_clip(
    video_path: Path,
    output_clip_path: Path,
    start_time: float,
    duration: float,
    has_audio: bool = True,
) -> Path:
    output_clip_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-y",
        "-ss",
        f"{max(0.0, start_time):.2f}",
        "-i",
        str(video_path),
        "-t",
        f"{max(1.0, duration):.2f}",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
    ]
    if has_audio:
        cmd.extend(["-c:a", "aac", "-b:a", "128k"])
    else:
        cmd.append("-an")
    cmd.extend(["-movflags", "+faststart", str(output_clip_path)])

    result = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"FFmpeg highlight clip rendering failed: {result.stderr[-300:]}")
    return output_clip_path


def validate_highlight_intervals(raw_highlights: list[dict[str, Any]], video_duration: float, max_clips: int = 5) -> list[dict[str, Any]]:
    is_short = video_duration < 30.0
    min_dur = max(5.0, float(int(video_duration * 0.6))) if is_short else 30.0
    accepted: list[dict[str, Any]] = []

    for item in raw_highlights:
        start = max(0.0, float(item.get("startTime", 0)))
        end = min(video_duration, float(item.get("endTime", start + min_dur)))
        if end <= start:
            continue
        dur = end - start
        if not is_short:
            if dur < 30.0:
                end = min(video_duration, start + 30.0)
                dur = end - start
                if dur < 30.0:
                    start = max(0.0, end - 30.0)
                    dur = end - start
            elif dur > 60.0:
                end = start + 60.0
                dur = 60.0
        if dur < 4.0:
            continue

        overlaps = any(
            (min(ex["endTime"], end) - max(ex["startTime"], start)) > dur * 0.4
            for ex in accepted
        )
        if overlaps:
            continue

        accepted.append(
            {
                "startTime": round(start, 1),
                "endTime": round(end, 1),
                "duration": round(end - start, 1),
                "title": str(item.get("title", "Highlight Clip")).strip()[:140],
                "description": str(item.get("description", "")).strip()[:900],
                "highlightScore": max(1, min(100, int(round(float(item.get("highlightScore", 75)))))),
                "reason": str(item.get("reason", "Strong conversational highlight")).strip()[:480],
            }
        )
        if len(accepted) >= max_clips:
            break

    return sorted(accepted, key=lambda h: h["highlightScore"], reverse=True)


def gemini_api_configured() -> bool:
    return bool(os.getenv("GEMINI_API_KEY", "").strip())


def parse_json_payload(raw_text: str) -> list[dict[str, Any]]:
    data = json.loads(raw_text or "[]")
    if isinstance(data, list):
        return [item for item in data if isinstance(item, dict)]
    return []
