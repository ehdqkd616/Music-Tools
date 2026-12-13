"""업로드 파일 형식 판정 (§14.2) — 클라이언트가 보낸 확장자/Content-Type은 믿지 않는다.

1차: libmagic MIME이 기존 4형식(mp3/wav/m4a/flac)이면 그대로 쓴다.
2차: 그 밖의 녹음·음원 형식은 libmagic이 제대로 못 알아보므로(CAF·WavPack은 octet-stream,
     WMA는 video/x-ms-asf) ffprobe가 실제로 읽어낸 컨테이너 이름으로 판정한다.
둘 다 파일 내용을 보고 정하는 것이라 확장자 위조로는 통과할 수 없다.
"""

CLASSIC_MIME_EXT = {
    "audio/mpeg": "mp3",
    "audio/x-wav": "wav",
    "audio/wav": "wav",
    "audio/vnd.wave": "wav",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
}

# ffprobe format_name의 첫 토큰 → (확장자, 저장용 MIME)
FORMAT_NAME_EXT = {
    "mp3": ("mp3", "audio/mpeg"),
    "wav": ("wav", "audio/wav"),
    "flac": ("flac", "audio/flac"),
    "mov": ("m4a", "audio/mp4"),  # mp4/m4a/3gp/3g2 — 아이폰·안드로이드 녹음
    "ogg": ("ogg", "audio/ogg"),  # vorbis·opus 모두
    "aac": ("aac", "audio/aac"),
    "aiff": ("aiff", "audio/aiff"),
    "caf": ("caf", "audio/x-caf"),
    "matroska": ("webm", "audio/webm"),  # webm·mka — 브라우저 녹음
    "asf": ("wma", "audio/x-ms-wma"),
    "amr": ("amr", "audio/amr"),  # 통화 녹음
    "ac3": ("ac3", "audio/ac3"),
    "wv": ("wv", "audio/x-wavpack"),
    "ape": ("ape", "audio/x-ape"),
}

# 사용자에게 보여줄 지원 형식 목록
SUPPORTED_LABEL = "MP3 · WAV · M4A · FLAC · OGG · OPUS · AAC · AIFF · CAF · WebM · WMA · AMR · 3GP"


def detect_format(magic_mime: str, format_name: str | None, has_audio: bool) -> tuple[str, str] | None:
    """(확장자, MIME)을 돌려준다. 오디오 트랙이 없거나 모르는 형식이면 None."""
    if not has_audio:
        return None
    ext = CLASSIC_MIME_EXT.get(magic_mime)
    if ext:
        return ext, magic_mime
    if not format_name:
        return None
    return FORMAT_NAME_EXT.get(format_name.split(",")[0])


def may_probe(magic_mime: str) -> bool:
    """ffprobe에 넘겨도 되는 파일인지 — 텍스트·이미지·문서 등은 FFmpeg demuxer에 아예 넣지 않는다."""
    return (
        magic_mime.startswith(("audio/", "video/"))
        or magic_mime in {"application/octet-stream", "application/ogg"}
    )
