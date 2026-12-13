import subprocess

import numpy as np
import pyloudnorm as pyln
import pytest
import soundfile as sf

from workers.dsp.edit import build_content, frames_needed, measure_loudness, normalize_gain, output_codec, write_output

SR = 8000


def tone(seconds=1.0, channels=2, sr=SR, amp=0.5):
    t = np.arange(int(seconds * sr)) / sr
    mono = (amp * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    return np.stack([mono] * channels, axis=1)


def spec(**overrides):
    base = {
        "segments": [{"type": "source", "start": 0.0, "end": 1.0}],
        "pad_start": 0.0, "pad_end": 0.0, "fade_in": 0.0, "fade_out": 0.0,
        "gain_db": 0.0, "normalize": False, "speed": 1.0,
    }
    base.update(overrides)
    return base


def render(audio, sr, sp, tmp_path, gain=1.0):
    path = tmp_path / "out.wav"
    write_output(str(path), build_content(audio, sr, sp), sr, sp, gain)
    data, file_sr = sf.read(str(path), dtype="float32", always_2d=True)
    assert file_sr == sr
    return data


def test_segments_are_concatenated_sample_exact():
    audio = tone()
    out = build_content(audio, SR, spec(segments=[
        {"type": "source", "start": 0.2, "end": 0.5},
        {"type": "source", "start": 0.7, "end": 1.0},
    ]))
    assert out.shape == (4800, 2)
    np.testing.assert_array_equal(out[:2400], audio[1600:4000])
    np.testing.assert_array_equal(out[2400:], audio[5600:8000])


def test_silence_segment_inserts_zeros():
    out = build_content(tone(), SR, spec(segments=[
        {"type": "source", "start": 0.0, "end": 0.5},
        {"type": "silence", "duration": 0.25},
        {"type": "source", "start": 0.5, "end": 1.0},
    ]))
    assert out.shape[0] == 10000
    assert not out[4000:6000].any()


def test_build_content_does_not_modify_source():
    audio = tone()
    before = audio.copy()
    build_content(audio, SR, spec(fade_in=0.5, fade_out=0.5))
    np.testing.assert_array_equal(audio, before)


def test_padding_adds_silence_both_ends(tmp_path):
    audio = tone()
    out = render(audio, SR, spec(pad_start=0.5, pad_end=0.5), tmp_path)
    assert out.shape[0] == 16000
    assert not out[:4000].any() and not out[-4000:].any()
    np.testing.assert_array_equal(out[4000:12000], audio)


def test_fade_in_ramps_from_zero():
    audio = tone()
    out = build_content(audio, SR, spec(fade_in=0.1))
    assert out[0].tolist() == [0.0, 0.0]
    assert np.all(np.abs(out[:800]) <= np.abs(audio[:800]) + 1e-7)
    np.testing.assert_array_equal(out[800:], audio[800:])


def test_fade_out_ends_at_zero():
    out = build_content(tone(), SR, spec(fade_out=0.2))
    assert np.allclose(out[-1], 0.0, atol=1e-3)


def test_fade_longer_than_content():
    out = build_content(tone(0.1), SR, spec(segments=[{"type": "source", "start": 0, "end": 0.1}], fade_in=5, fade_out=5))
    assert out.shape[0] == 800


def test_gain_scales_peak(tmp_path):
    audio = tone()
    out = render(audio, SR, spec(), tmp_path, gain=10 ** (-6 / 20))
    assert np.max(np.abs(out)) == pytest.approx(np.max(np.abs(audio)) * 10 ** (-6 / 20), rel=1e-4)


def test_mono_low_rate_kept(tmp_path):
    out = render(tone(channels=1), SR, spec(pad_end=0.5), tmp_path)
    assert out.shape == (12000, 1)


def test_source_end_beyond_audio_is_clamped():
    out = build_content(tone(), SR, spec(segments=[{"type": "source", "start": 0.5, "end": 1.03}]))
    assert out.shape[0] == 4000


def test_frames_needed_covers_last_source_end():
    sp = spec(segments=[{"type": "source", "start": 3, "end": 4.5}, {"type": "silence", "duration": 9},
                        {"type": "source", "start": 0, "end": 1}])
    assert frames_needed(sp, 1000) == 4500


def test_measure_loudness_matches_pyloudnorm(tmp_path):
    sr = 44100
    audio = tone(5.0, sr=sr, amp=0.1)
    path = tmp_path / "m.wav"
    sf.write(str(path), audio, sr, subtype="FLOAT")
    lufs, peak_db = measure_loudness(str(path))
    assert lufs == pytest.approx(pyln.Meter(sr).integrated_loudness(audio), abs=0.5)
    assert peak_db == pytest.approx(20 * np.log10(0.1), abs=0.6)


def test_measure_loudness_of_silence_is_none(tmp_path):
    path = tmp_path / "s.wav"
    sf.write(str(path), np.zeros((44100, 2), dtype=np.float32), 44100)
    assert measure_loudness(str(path)) == (None, None)


def test_normalize_gain_targets_minus_14():
    assert normalize_gain(-30.0, -20.0) == pytest.approx(10 ** (16 / 20))


def test_normalize_gain_respects_peak_ceiling():
    assert normalize_gain(-20.0, -3.0) == pytest.approx(10 ** (2 / 20))


def test_normalize_gain_without_measurement_is_unity():
    assert normalize_gain(None, None) == 1.0


@pytest.mark.parametrize("fmt, source_ext, ext", [
    ("original", "amr", "m4a"),
    ("original", "wma", "m4a"),
    ("original", "ogg", "ogg"),
    ("original", "mp3", "mp3"),
    ("original", "aiff", "aiff"),
    ("flac", "mp3", "flac"),
    ("mp3", "wav", "mp3"),
    ("wav", "m4a", "wav"),
    ("m4a", "flac", "m4a"),
])
def test_output_codec_picks_extension(fmt, source_ext, ext):
    out_ext, args, mime = output_codec(fmt, source_ext)
    assert out_ext == ext
    assert mime.startswith("audio/")


def _encode(tmp_path, sr, out_ext, args, name="out"):
    src = tmp_path / f"stage_{name}.wav"
    t = np.arange(int(0.2 * sr)) / sr
    sf.write(str(src), (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32), sr, subtype="FLOAT")
    out = tmp_path / f"{name}.{out_ext}"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(src), "-vn", *args, str(out)], check=True)
    return out


def _stream(path):
    from common.ffprobe import probe
    return probe(str(path))


@pytest.mark.parametrize("fmt, source_ext, codec, bits, subtype", [
    ("original", "wav", "pcm_s24le", 24, "PCM_24"),
    ("original", "wav", "pcm_f32le", 32, "FLOAT"),
    ("original", "wav", "pcm_s16le", 16, "PCM_16"),
    ("original", "aiff", "pcm_s24be", 24, "PCM_24"),
    ("original", "flac", "flac", 24, "PCM_24"),
    ("original", "flac", "flac", 16, "PCM_16"),
    ("wav", "flac", "flac", 24, "PCM_24"),
    ("flac", "wav", "pcm_s24le", 24, "PCM_24"),
    ("wav", "mp3", "mp3", 0, "PCM_16"),
])
def test_lossless_output_keeps_source_bit_depth(tmp_path, fmt, source_ext, codec, bits, subtype):
    ext, args, _ = output_codec(fmt, source_ext, codec=codec, bits=bits, sample_rate=48000)
    out = _encode(tmp_path, 48000, ext, args)
    assert sf.info(str(out)).subtype == subtype


def test_original_alac_stays_lossless_24_bit(tmp_path):
    ext, args, mime = output_codec("original", "m4a", codec="alac", bits=24, sample_rate=48000)
    assert (ext, mime) == ("m4a", "audio/mp4")
    meta = _stream(_encode(tmp_path, 48000, ext, args))
    assert meta["codec"] == "alac" and meta["bits"] == 24


def test_original_opus_stays_opus(tmp_path):
    ext, args, _ = output_codec("original", "ogg", codec="opus", sample_rate=48000)
    assert _stream(_encode(tmp_path, 48000, ext, args))["codec"] == "opus"


@pytest.mark.parametrize("fmt, codec, rate_in, rate_out", [
    ("m4a", "pcm_s24le", 192000, 48000),
    ("original", "aac", 96000, 48000),
    ("mp3", "pcm_s24le", 96000, 48000),
    ("mp3", "pcm_s16le", 11000, 44100),
    ("m4a", "pcm_s16le", 44100, 44100),
])
def test_lossy_output_uses_a_standard_rate(tmp_path, fmt, codec, rate_in, rate_out):
    ext, args, _ = output_codec(fmt, "m4a" if fmt == "original" else "wav", codec=codec, bits=24, sample_rate=rate_in)
    assert _stream(_encode(tmp_path, rate_in, ext, args))["sample_rate"] == rate_out


def test_probe_reports_bit_depth(tmp_path):
    path = tmp_path / "deep.wav"
    sf.write(str(path), np.zeros(800, dtype=np.float32), 8000, subtype="PCM_24")
    assert _stream(path)["bits"] == 24


def test_preview_keeps_the_source_timeline_sample_exact(tmp_path):
    """미리듣기에서 고른 위치 = 서버가 원본에서 자르는 위치 (MP3는 인코더 지연만큼 밀렸다)."""
    from common.audio_convert import ensure_wav
    from workers.dsp.edit import make_preview

    sr = 44100
    clicks = np.zeros(sr * 2, dtype=np.float32)
    clicks[[11025, 50000]] = 0.9
    wav = tmp_path / "clicks.wav"
    sf.write(str(wav), clicks, sr)
    src = tmp_path / "source.wma"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(wav), "-c:a", "wmav2", "-b:a", "192k", str(src)], check=True)

    preview = tmp_path / "preview.flac"
    mime = make_preview(str(src), str(preview))
    original, _ = sf.read(ensure_wav(str(src), float32=True), dtype="float32", always_2d=True)
    shown, shown_sr = sf.read(str(preview), dtype="float32", always_2d=True)
    assert mime == "audio/flac" and shown_sr == sr
    assert int(np.argmax(np.abs(shown[:, 0]))) == int(np.argmax(np.abs(original[:, 0])))
    assert abs(len(shown) - len(original)) <= 1
