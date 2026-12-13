"""ffmpeg-based format conversion.

Rubber Band CLI reads/writes via libsndfile (WAV/AIFF/FLAC) — it can't touch
MP3/M4A directly, so anything that isn't already one of those gets converted
to WAV first. FFmpeg here is the LGPL build (§6.2): codec conversion only,
never the GPL --enable-gpl rubberband filter.
"""

import subprocess
from pathlib import Path

LIBSNDFILE_EXTS = {"wav", "aiff", "aif", "flac"}

ENCODE_OPTS = {
    "mp3-320": (["-codec:a", "libmp3lame", "-b:a", "320k"], "mp3"),
    "mp3-192": (["-codec:a", "libmp3lame", "-b:a", "192k"], "mp3"),
    "wav": ([], "wav"),
}


def ensure_wav(src: str, float32: bool = False) -> str:
    """Returns a path guaranteed to be WAV — converts via ffmpeg if `src` isn't already.
    float32=True면 32비트 float WAV로 풀어 24비트 원본(ALAC 등)의 정밀도를 잃지 않는다."""
    ext = Path(src).suffix.lstrip(".").lower()
    if ext in LIBSNDFILE_EXTS:
        return src
    dst = str(Path(src).with_suffix(".wav"))
    codec = ["-c:a", "pcm_f32le"] if float32 else []
    subprocess.run(
        ["ffmpeg", "-y", "-i", src, "-vn", *codec, dst],
        check=True, capture_output=True, shell=False,
    )
    return dst


# libsndfile(1.1+)이 직접 읽는 형식. m4a(AAC·ALAC)는 못 읽는다.
COMMON_EXTS = LIBSNDFILE_EXTS | {"mp3"}


def ensure_common(src: str) -> str:
    """mp3/wav/flac/aiff는 그대로, 그 밖의 형식(m4a·wma·amr·caf·ogg 등)은 WAV로 바꾼 경로.
    분리(torchaudio)는 libsndfile 백엔드만 있어 libsndfile이 못 읽는 형식은 모두 WAV로 넘긴다."""
    if Path(src).suffix.lstrip(".").lower() in COMMON_EXTS:
        return src
    return ensure_wav(src)


def encode(src_wav: str, dst: str, output_format: str) -> str:
    args, _ = ENCODE_OPTS.get(output_format, ENCODE_OPTS["mp3-320"])
    subprocess.run(
        ["ffmpeg", "-y", "-i", src_wav, *args, dst],
        check=True, capture_output=True, shell=False,
    )
    return dst
