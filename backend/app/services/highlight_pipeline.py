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


def transcribe_with_whisper(audio_path: Path, model_size: str = "base") -> list[dict[str, Any]]:
    """Transcribe speech timestamps using faster-whisper when available in worker container."""
    from faster_whisper import WhisperModel

    model = WhisperModel(model_size, device="cpu", compute_type="int8")
    segments, _ = model.transcribe(str(audio_path), word_timestamps=True)
    results: list[dict[str, Any]] = []
    for seg in segments:
        text = (seg.text or "").strip()
        if text:
            results.append(
                {
                    "startTime": round(float(seg.start), 2),
                    "endTime": round(float(seg.end), 2),
                    "text": text,
                }
            )
    return results


def generate_word_highlighted_ass(
    output_ass_path: Path,
    cues: list[dict[str, Any]],
) -> Path:
    output_ass_path.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        "PlayResX: 1080",
        "PlayResY: 1920",
        "WrapStyle: 0",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        "Style: Default,DejaVu Sans,68,&H0000E5FF,&H00FFFFFF,&H00080A0D,&H80000000,1,0,0,0,100,100,0,0,1,4,2,2,70,70,320,1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for cue in cues:
        s = max(0.0, float(cue.get("startTime", 0.0)))
        e = max(s + 0.4, float(cue.get("endTime", s + 2.0)))
        txt = str(cue.get("text", "")).strip()
        if not txt:
            continue
        words = txt.split()
        cs = max(12, int(((e - s) * 100) / max(1, len(words))))
        formatted = " ".join(f"{{\\kf{cs}}}{w}" for w in words)
        lines.append(f"Dialogue: 0,{_fmt_ass(s)},{_fmt_ass(e)},Default,,0,0,0,,{formatted}")

    output_ass_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return output_ass_path


def _fmt_ass(sec: float) -> str:
    hrs = int(sec // 3600)
    mins = int((sec % 3600) // 60)
    secs = int(sec % 60)
    cs = int((sec - int(sec)) * 100)
    return f"{hrs}:{mins:02d}:{secs:02d}.{cs:02d}"


def cut_highlight_clip(
    video_path: Path,
    output_clip_path: Path,
    start_time: float,
    duration: float,
    has_audio: bool = True,
    ass_path: Path | None = None,
) -> Path:
    from backend.app.services.ffprobe import probe_video_file

    output_clip_path.parent.mkdir(parents=True, exist_ok=True)
    is_widescreen = False
    try:
        meta = probe_video_file(video_path)
        w = float(meta.get("width") or 0)
        h = float(meta.get("height") or 0)
        is_widescreen = w > 0 and h > 0 and (w / h) >= 1.35
    except Exception:
        is_widescreen = False

    if is_widescreen:
        filter_parts = [
            "[0:v]split=2[bg][fg]",
            "[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=28[bg_blur]",
            "[fg]scale=1080:-2:force_original_aspect_ratio=decrease[fg_scaled]",
            "[bg_blur][fg_scaled]overlay=(W-w)/2:(H-h)/2,setsar=1[v_framed]",
        ]
    else:
        filter_parts = [
            "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[v_framed]"
        ]

    if ass_path and ass_path.exists():
        escaped = str(ass_path).replace("\\", "/").replace(":", "\\:")
        filter_parts.append(f"[v_framed]ass='{escaped}'[v_out]")
    else:
        filter_parts.append("[v_framed]null[v_out]")

    cmd = [
        "ffmpeg",
        "-y",
        "-ss",
        f"{max(0.0, start_time):.2f}",
        "-t",
        f"{max(1.0, duration):.2f}",
        "-i",
        str(video_path),
        "-filter_complex",
        ";".join(filter_parts),
        "-map",
        "[v_out]",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "22",
        "-r",
        "30",
    ]
    if has_audio:
        cmd.extend([
            "-map",
            "0:a?",
            "-af",
            "aresample=48000:async=1,highpass=f=80,afftdn=nf=-22,loudnorm=I=-14:TP=-1.5:LRA=11",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
        ])
    else:
        cmd.append("-an")
    cmd.extend(["-shortest", "-movflags", "+faststart", str(output_clip_path)])

    result = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"FFmpeg highlight clip rendering failed: {result.stderr[-300:]}")
    return output_clip_path


def validate_highlight_intervals(
    raw_highlights: list[dict[str, Any]],
    video_duration: float,
    max_clips: int = 5,
    min_duration: float = 30.0,
    max_duration: float = 60.0,
    min_quality_score: int = 60,
) -> list[dict[str, Any]]:
    is_short = video_duration < min_duration
    min_dur = max(5.0, float(int(video_duration * 0.6))) if is_short else min_duration
    max_dur = max(min_dur + 1.0, video_duration) if is_short else max_duration
    accepted: list[dict[str, Any]] = []

    for item in raw_highlights:
        start = max(0.0, float(item.get("startTime", 0)))
        end = min(video_duration, float(item.get("endTime", start + min_dur)))
        if end <= start:
            continue
        dur = end - start
        if not is_short:
            if dur < min_dur:
                end = min(video_duration, start + min_dur)
                dur = end - start
                if dur < min_dur:
                    start = max(0.0, end - min_dur)
                    dur = end - start
            elif dur > max_dur:
                end = start + max_dur
                dur = max_dur
        if dur < 4.0:
            continue

        score = max(1, min(100, int(round(float(item.get("highlightScore", 75))))))
        if score < min_quality_score:
            continue

        overlaps = any(
            (min(ex["endTime"], end) - max(ex["startTime"], start)) > dur * 0.35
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
                "highlightScore": score,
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
