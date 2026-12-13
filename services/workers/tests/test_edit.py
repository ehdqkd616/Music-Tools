import numpy as np
import pyloudnorm as pyln
import pytest

from workers.dsp.edit import assemble, output_codec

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


def test_segments_are_concatenated_sample_exact():
    audio = tone()
    out = assemble(audio, SR, spec(segments=[
        {"type": "source", "start": 0.2, "end": 0.5},
        {"type": "source", "start": 0.7, "end": 1.0},
    ]))
    assert out.shape == (4800, 2)
    np.testing.assert_array_equal(out[:2400], audio[1600:4000])
    np.testing.assert_array_equal(out[2400:], audio[5600:8000])


def test_silence_segment_inserts_zeros():
    out = assemble(tone(), SR, spec(segments=[
        {"type": "source", "start": 0.0, "end": 0.5},
        {"type": "silence", "duration": 0.25},
        {"type": "source", "start": 0.5, "end": 1.0},
    ]))
    assert out.shape[0] == 10000
    assert not out[4000:6000].any()


def test_padding_adds_silence_both_ends():
    audio = tone()
    out = assemble(audio, SR, spec(pad_start=0.5, pad_end=0.5))
    assert out.shape[0] == 16000
    assert not out[:4000].any() and not out[-4000:].any()
    np.testing.assert_array_equal(out[4000:12000], audio)


def test_fade_in_ramps_from_zero():
    audio = tone()
    out = assemble(audio, SR, spec(fade_in=0.1))
    assert out[0].tolist() == [0.0, 0.0]
    assert np.all(np.abs(out[:800]) <= np.abs(audio[:800]) + 1e-7)
    np.testing.assert_array_equal(out[800:], audio[800:])


def test_fade_out_ends_at_zero_before_padding():
    out = assemble(tone(), SR, spec(fade_out=0.2, pad_end=0.1))
    assert np.allclose(out[8000 - 1], 0.0, atol=1e-3)


def test_fade_longer_than_content():
    out = assemble(tone(0.1), SR, spec(segments=[{"type": "source", "start": 0, "end": 0.1}], fade_in=5, fade_out=5))
    assert out.shape[0] == 800


def test_gain_db_scales_peak():
    audio = tone()
    out = assemble(audio, SR, spec(gain_db=-6.0))
    assert np.max(np.abs(out)) == pytest.approx(np.max(np.abs(audio)) * 10 ** (-6 / 20), rel=1e-4)


def test_normalize_reaches_target_or_peak_ceiling():
    sr = 44100
    audio = tone(3.0, sr=sr, amp=0.05)
    out = assemble(audio, sr, spec(segments=[{"type": "source", "start": 0, "end": 3}], normalize=True))
    loudness = pyln.Meter(sr).integrated_loudness(out)
    peak = np.max(np.abs(out))
    assert peak <= 10 ** (-1 / 20) + 1e-6
    assert loudness == pytest.approx(-14.0, abs=0.5) or peak == pytest.approx(10 ** (-1 / 20), rel=1e-3)


def test_mono_low_rate_kept():
    audio = tone(channels=1)
    out = assemble(audio, SR, spec(pad_end=0.5))
    assert out.shape == (12000, 1)


def test_source_end_beyond_audio_is_clamped():
    out = assemble(tone(), SR, spec(segments=[{"type": "source", "start": 0.5, "end": 1.03}]))
    assert out.shape[0] == 4000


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
