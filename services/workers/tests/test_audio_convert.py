import subprocess

import soundfile as sf

from common.audio_convert import ensure_common


def _make(path, *codec):
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=1", *codec, str(path)],
        check=True,
    )


def test_uncommon_format_becomes_readable_wav(tmp_path):
    src = tmp_path / "source.x-ms-wma"
    _make(src, "-c:a", "wmav2", "-f", "asf")
    out = ensure_common(str(src))
    assert out.endswith(".wav")
    data, sr = sf.read(out)
    assert sr == 44100 and abs(len(data) - 44100) < 2048


def test_every_upload_format_becomes_readable_by_soundfile(tmp_path):
    """분리(torchaudio)는 libsndfile 백엔드만 있어 m4a(AAC)를 못 읽는다 — 결과는 항상 soundfile로 열려야 한다."""
    for ext in ("mp3", "m4a", "wav", "flac"):
        src = tmp_path / f"source.{ext}"
        _make(src)
        data, sr = sf.read(ensure_common(str(src)))
        assert sr == 44100 and len(data) > 40000


def test_formats_soundfile_reads_are_left_alone(tmp_path):
    for ext in ("mp3", "wav", "flac"):
        src = tmp_path / f"source.{ext}"
        _make(src)
        assert ensure_common(str(src)) == str(src)

def test_ensure_wav_can_keep_full_precision(tmp_path):
    from common.audio_convert import ensure_wav

    src = tmp_path / "source.m4a"
    _make(src, "-c:a", "alac", "-sample_fmt", "s32p")
    out = ensure_wav(str(src), float32=True)
    assert sf.info(out).subtype == "FLOAT"
