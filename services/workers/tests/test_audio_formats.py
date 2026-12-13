import pytest

from common.audio_formats import detect_format

MP4_FAMILY = "mov,mp4,m4a,3gp,3g2,mj2"


@pytest.mark.parametrize(
    "magic_mime, format_name, expected",
    [
        ("audio/mpeg", "mp3", ("mp3", "audio/mpeg")),
        ("audio/x-wav", "wav", ("wav", "audio/x-wav")),
        ("audio/x-m4a", MP4_FAMILY, ("m4a", "audio/x-m4a")),
        ("audio/flac", "flac", ("flac", "audio/flac")),
        # 아래는 기존 MIME 표에 없어 ffprobe 형식 이름으로 판정해야 하는 것들
        ("application/octet-stream", "caf", ("caf", "audio/x-caf")),
        ("video/x-ms-asf", "asf", ("wma", "audio/x-ms-wma")),
        ("audio/AMR", "amr", ("amr", "audio/amr")),
        ("video/mp4", MP4_FAMILY, ("m4a", "audio/mp4")),
        ("video/3gpp", MP4_FAMILY, ("m4a", "audio/mp4")),
        ("audio/ogg", "ogg", ("ogg", "audio/ogg")),
        ("audio/x-hx-aac-adts", "aac", ("aac", "audio/aac")),
        ("audio/x-aiff", "aiff", ("aiff", "audio/aiff")),
        ("video/webm", "matroska,webm", ("webm", "audio/webm")),
        ("application/octet-stream", "wv", ("wv", "audio/x-wavpack")),
        ("application/octet-stream", "mp3", ("mp3", "audio/mpeg")),
    ],
)
def test_detects_audio_formats(magic_mime, format_name, expected):
    assert detect_format(magic_mime, format_name, True) == expected


def test_rejects_non_audio():
    assert detect_format("text/plain", None, False) is None


def test_rejects_video_without_audio_track():
    assert detect_format("video/mp4", MP4_FAMILY, False) is None


def test_rejects_unknown_container():
    assert detect_format("application/octet-stream", "image2", True) is None
