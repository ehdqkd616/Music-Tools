"""음원 편집기 렌더 코어.

브라우저가 만든 편집 문서(세그먼트 목록 + 전역 설정)를 원본 샘플 단위로 적용한다.
처리 순서: 세그먼트 이어붙이기 → 페이드 → (음량 맞추기 + 볼륨: 배율 하나로) → 앞뒤 공백 → 속도 → 인코딩.
15분 스테레오도 메모리를 적게 쓰도록 원본은 필요한 데까지만 읽고, 공백·배율은 파일에 쓰면서 적용하고,
음량 측정은 ffmpeg ebur128(스트리밍)으로 한다.
"""

import math
import re
import subprocess

import numpy as np
import soundfile as sf

TARGET_LUFS = -14.0
PEAK_CEILING_DB = -1.0
SILENCE_LUFS = -70.0  # ebur128 절대 게이트 — 이보다 작으면 사실상 무음
WRITE_BLOCK = 1 << 18  # 파일에 쓸 때 한 번에 처리할 프레임 수

# 저장 형식 → (확장자, ffmpeg 인코딩 옵션, MIME)
CODECS = {
    "mp3": ("mp3", ["-c:a", "libmp3lame", "-b:a", "320k"], "audio/mpeg"),
    "wav": ("wav", ["-c:a", "pcm_s16le"], "audio/wav"),
    "flac": ("flac", ["-c:a", "flac"], "audio/flac"),
    "m4a": ("m4a", ["-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"], "audio/mp4"),
    "ogg": ("ogg", ["-c:a", "libvorbis", "-q:a", "6"], "audio/ogg"),
    "aiff": ("aiff", ["-c:a", "pcm_s16be"], "audio/aiff"),
}
# "원본과 같게"를 그대로 지킬 수 있는 원본 확장자. 나머지(amr·wma·caf·webm 등)는 M4A로 저장.
ORIGINAL_KEEPABLE = {"mp3", "wav", "flac", "m4a", "ogg", "aiff"}


def output_codec(fmt: str, source_ext: str) -> tuple[str, list[str], str]:
    if fmt == "original":
        fmt = source_ext if source_ext in ORIGINAL_KEEPABLE else "m4a"
    ext, args, mime = CODECS[fmt]
    return ext, list(args), mime


def _frames(seconds: float, sr: int) -> int:
    return int(round(seconds * sr))


def frames_needed(spec: dict, sr: int) -> int:
    """원본을 어디까지 읽으면 되는지 (마지막으로 쓰는 원본 시각)."""
    ends = [seg["end"] for seg in spec["segments"] if seg["type"] == "source"]
    return int(math.ceil(max(ends, default=0.0) * sr))


def build_content(audio: np.ndarray, sr: int, spec: dict) -> np.ndarray:
    """세그먼트를 이어붙이고 페이드를 건 새 배열 (원본 배열은 건드리지 않는다)."""
    total = audio.shape[0]
    channels = audio.shape[1]
    parts = []
    for seg in spec["segments"]:
        if seg["type"] == "silence":
            parts.append(np.zeros((_frames(seg["duration"], sr), channels), dtype=np.float32))
            continue
        start = min(_frames(seg["start"], sr), total)
        end = min(_frames(seg["end"], sr), total)
        if end > start:
            parts.append(audio[start:end])
    out = np.concatenate(parts, axis=0).astype(np.float32, copy=False) if parts else np.zeros((0, channels), np.float32)
    if len(parts) == 1 and np.shares_memory(out, audio):
        out = out.copy()

    n = out.shape[0]
    fi = min(_frames(spec.get("fade_in", 0.0), sr), n)
    if fi > 0:
        out[:fi] *= np.linspace(0.0, 1.0, fi, dtype=np.float32)[:, None]
    fo = min(_frames(spec.get("fade_out", 0.0), sr), n)
    if fo > 0:
        out[n - fo:] *= np.linspace(1.0, 0.0, fo, dtype=np.float32)[:, None]
    return out


def write_output(path: str, content: np.ndarray, sr: int, spec: dict, gain: float) -> None:
    """앞 공백 + 콘텐츠×배율 + 뒤 공백을 32비트 float WAV로 나눠 쓴다 (큰 사본을 만들지 않음)."""
    channels = content.shape[1]
    with sf.SoundFile(path, "w", samplerate=sr, channels=channels, subtype="FLOAT") as out:
        def silence(frames: int) -> None:
            block = np.zeros((min(frames, WRITE_BLOCK), channels), dtype=np.float32)
            while frames > 0:
                out.write(block[: min(frames, WRITE_BLOCK)])
                frames -= WRITE_BLOCK

        silence(_frames(spec.get("pad_start", 0.0), sr))
        for i in range(0, content.shape[0], WRITE_BLOCK):
            chunk = content[i : i + WRITE_BLOCK]
            out.write(chunk * np.float32(gain) if gain != 1.0 else chunk)
        silence(_frames(spec.get("pad_end", 0.0), sr))


def measure_loudness(path: str) -> tuple[float | None, float | None]:
    """(통합 라우드니스 LUFS, 트루 피크 dBTP). 무음이면 (None, None)."""
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-i", path, "-af", "ebur128=peak=true", "-f", "null", "-"],
        check=True, capture_output=True, shell=False,
    )
    summary = proc.stderr.decode(errors="replace").rsplit("Summary:", 1)[-1]
    lufs = re.search(r"I:\s*(-?[\d.]+|-inf)\s*LUFS", summary)
    peak = re.search(r"Peak:\s*(-?[\d.]+|-inf)\s*dBFS", summary)
    if not lufs or not peak or "inf" in lufs.group(1) or "inf" in peak.group(1):
        return None, None
    value = float(lufs.group(1))
    if value <= SILENCE_LUFS:
        return None, None
    return value, float(peak.group(1))


def normalize_gain(lufs: float | None, peak_db: float | None) -> float:
    """−14 LUFS로 맞추는 배율. 피크가 −1 dBTP를 넘지 않게 줄인다."""
    if lufs is None or peak_db is None:
        return 1.0
    gain_db = min(TARGET_LUFS - lufs, PEAK_CEILING_DB - peak_db)
    return 10 ** (gain_db / 20)
