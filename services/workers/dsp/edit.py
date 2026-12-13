"""음원 편집기 렌더 코어.

브라우저가 만든 편집 문서(세그먼트 목록 + 전역 설정)를 원본 샘플 단위로 적용한다.
속도 변경(rubberband)과 인코딩(ffmpeg)은 파일 단위라 작업(tasks.edit_audio) 쪽에서 한다.
처리 순서: 세그먼트 이어붙이기 → 페이드 → 음량 맞추기 → 볼륨 → 앞뒤 공백.
"""

import numpy as np
import pyloudnorm as pyln

TARGET_LUFS = -14.0
PEAK_CEILING = 10 ** (-1 / 20)  # −1 dBFS
MIN_LOUDNESS_SEC = 0.4  # pyloudnorm 측정 블록 길이보다 짧으면 측정 불가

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


def _concat(audio: np.ndarray, sr: int, segments: list[dict]) -> np.ndarray:
    total = audio.shape[0]
    parts = []
    for seg in segments:
        if seg["type"] == "silence":
            parts.append(np.zeros((_frames(seg["duration"], sr), audio.shape[1]), dtype=audio.dtype))
            continue
        start = min(_frames(seg["start"], sr), total)
        end = min(_frames(seg["end"], sr), total)
        if end > start:
            parts.append(audio[start:end])
    if not parts:
        return np.zeros((0, audio.shape[1]), dtype=audio.dtype)
    return np.concatenate(parts, axis=0)


def _apply_fades(out: np.ndarray, sr: int, fade_in: float, fade_out: float) -> None:
    n = out.shape[0]
    fi = min(_frames(fade_in, sr), n)
    if fi > 0:
        out[:fi] *= np.linspace(0.0, 1.0, fi, dtype=out.dtype)[:, None]
    fo = min(_frames(fade_out, sr), n)
    if fo > 0:
        out[n - fo:] *= np.linspace(1.0, 0.0, fo, dtype=out.dtype)[:, None]


def _normalize(out: np.ndarray, sr: int) -> np.ndarray:
    if out.shape[0] < MIN_LOUDNESS_SEC * sr or not out.any():
        return out
    loudness = pyln.Meter(sr).integrated_loudness(out)
    if not np.isfinite(loudness):
        return out
    out = out * np.float32(10 ** ((TARGET_LUFS - loudness) / 20))
    peak = float(np.max(np.abs(out)))
    if peak > PEAK_CEILING:
        out = out * np.float32(PEAK_CEILING / peak)
    return out


def assemble(audio: np.ndarray, sr: int, spec: dict) -> np.ndarray:
    """audio: (frames, channels) float32. 속도 변경을 뺀 모든 편집을 적용한 새 배열."""
    out = _concat(audio, sr, spec["segments"]).astype(np.float32, copy=True)
    _apply_fades(out, sr, spec.get("fade_in", 0.0), spec.get("fade_out", 0.0))
    if spec.get("normalize"):
        out = _normalize(out, sr)
    gain_db = spec.get("gain_db", 0.0)
    if gain_db:
        out = out * np.float32(10 ** (gain_db / 20))
    channels = audio.shape[1]
    pad_start = np.zeros((_frames(spec.get("pad_start", 0.0), sr), channels), dtype=np.float32)
    pad_end = np.zeros((_frames(spec.get("pad_end", 0.0), sr), channels), dtype=np.float32)
    return np.concatenate([pad_start, out, pad_end], axis=0)
