"""업로드 검사: 길이를 실제로 재고, 오디오가 아닌 파일은 ffprobe에 넣지 않는다."""

import subprocess

import pytest

from common.audio_formats import may_probe
from common.ffprobe import ProbeError, probe_upload


def _ffmpeg(*args):
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *args], check=True)


def test_adts_aac_duration_is_measured_not_estimated(tmp_path):
    # 20초 소리 + 100초 무음 → 비트레이트 추정으로는 20초대로 나온다
    path = tmp_path / "t.aac"
    _ffmpeg("-f", "lavfi", "-i", "sine=f=440:d=20", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=100",
            "-filter_complex", "[0][1]concat=n=2:v=0:a=1", "-c:a", "aac", "-f", "adts", str(path))
    assert probe_upload(str(path), limit_sec=900)["duration_sec"] == pytest.approx(120, abs=0.5)


def test_streamed_webm_without_duration_is_measured(tmp_path):
    path = tmp_path / "t.webm"
    with open(path, "wb") as out:
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=30",
                        "-c:a", "libopus", "-f", "webm", "pipe:1"], check=True, stdout=out)
    assert probe_upload(str(path), limit_sec=900)["duration_sec"] == pytest.approx(30, abs=0.5)


def test_measurement_stops_past_limit(tmp_path):
    path = tmp_path / "long.aac"
    _ffmpeg("-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=40", "-c:a", "aac", "-b:a", "8k", "-f", "adts", str(path))
    assert probe_upload(str(path), limit_sec=10)["duration_sec"] > 10


def test_non_audio_demuxers_are_refused(tmp_path):
    path = tmp_path / "x.png"
    _ffmpeg("-f", "lavfi", "-i", "color=c=red:s=16x16:d=1", "-frames:v", "1", str(path))
    with pytest.raises(ProbeError):
        probe_upload(str(path), limit_sec=900)


def test_playlist_is_refused(tmp_path):
    path = tmp_path / "p.m3u8"
    path.write_text("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1:9/x.ts\n#EXT-X-ENDLIST\n")
    with pytest.raises(ProbeError):
        probe_upload(str(path), limit_sec=900)


@pytest.mark.parametrize("mime, ok", [
    ("audio/mpeg", True), ("video/mp4", True), ("application/octet-stream", True), ("application/ogg", True),
    ("text/plain", False), ("image/png", False), ("application/pdf", False), ("application/zip", False),
])
def test_may_probe_only_media_like_mimes(mime, ok):
    assert may_probe(mime) is ok
