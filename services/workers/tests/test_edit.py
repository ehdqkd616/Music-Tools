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
