"""ffprobe-based media inspection (§14.2 upload validation, §5.1 download post-processing)."""

import json
import subprocess


class ProbeError(Exception):
    pass


def probe(path: str, extra_args: list[str] | None = None) -> dict:
    """Runs ffprobe and returns {duration_sec, sample_rate, channels, codec}.

    Deliberately invoked with a list (never shell=True) — never build this
    command from string concatenation (§14.2 command-injection defense).
    """
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v", "quiet",
                *(extra_args or []),
                "-print_format", "json",
                "-show_format",
                "-show_streams",
                path,
            ],
            check=True,
            capture_output=True,
            timeout=30,
        )
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        raise ProbeError(str(exc)) from exc

    data = json.loads(proc.stdout)
    fmt = data.get("format", {})
    audio_stream = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), {})

    return {
        "duration_sec": float(fmt.get("duration", 0.0)),
        "sample_rate": int(audio_stream["sample_rate"]) if audio_stream.get("sample_rate") else None,
        "channels": audio_stream.get("channels"),
        "codec": audio_stream.get("codec_name"),
        # 무손실 원본의 비트 깊이 (편집본을 같은 깊이로 저장할 때 쓴다). 모르면 0
        "bits": int(audio_stream.get("bits_per_raw_sample") or audio_stream.get("bits_per_sample") or 0),
        "has_audio": bool(audio_stream),
        "format_name": fmt.get("format_name"),
    }


# 업로드 검사용 — 파일 시스템 밖(URL·플레이리스트)은 열지 않고, 허용한 오디오 demuxer만 쓴다.
UPLOAD_DEMUXERS = "mp3,wav,flac,mov,ogg,aac,aiff,caf,matroska,asf,amr,ac3,wv,ape"
UPLOAD_GUARD = ["-protocol_whitelist", "file", "-format_whitelist", UPLOAD_DEMUXERS]
# 헤더에 길이가 없거나 비트레이트로 추정하는 형식 — 실제로 끝까지 읽어 길이를 잰다
MEASURE_FORMATS = {"mp3", "aac", "matroska", "amr", "ogg", "asf", "ac3"}


def measure_duration(path: str, limit_sec: float) -> float:
    """디코딩해서 실제 길이를 잰다. limit_sec을 조금 넘으면 멈춘다(그 이상은 어차피 거부)."""
    try:
        proc = subprocess.run(
            [
                "ffmpeg", "-nostdin", "-v", "error", *UPLOAD_GUARD,
                "-i", path, "-vn", "-t", str(limit_sec + 1),
                "-f", "null", "-progress", "pipe:1", "-nostats", "-",
            ],
            check=True,
            capture_output=True,
            timeout=300,
        )
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        raise ProbeError(str(exc)) from exc
    times = [line.split("=", 1)[1] for line in proc.stdout.decode().splitlines() if line.startswith("out_time_us=")]
    values = [int(t) for t in times if t.strip().lstrip("-").isdigit()]
    return max(values, default=0) / 1_000_000


def probe_upload(path: str, limit_sec: float) -> dict:
    """업로드 파일 검사: 허용 demuxer로만 열고, 길이를 믿을 수 없는 형식은 실제로 잰다."""
    meta = probe(path, UPLOAD_GUARD)
    first = (meta.get("format_name") or "").split(",")[0]
    if meta["has_audio"] and (first in MEASURE_FORMATS or meta["duration_sec"] <= 0):
        meta["duration_sec"] = measure_duration(path, limit_sec)
    return meta
