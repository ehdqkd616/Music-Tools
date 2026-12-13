import pytest
from pydantic import ValidationError

from common.edit_spec import EditRequest


def body(**overrides):
    base = {"media_id": "med_x", "segments": [{"type": "source", "start": 0, "end": 10}]}
    base.update(overrides)
    return base


def test_accepts_full_request():
    req = EditRequest(**body(
        segments=[{"type": "source", "start": 0, "end": 5}, {"type": "silence", "duration": 2}],
        pad_start=1, pad_end=60, fade_in=30, fade_out=2, gain_db=-20, normalize=True, speed=2.0, format="flac",
    ))
    assert req.result_duration() == pytest.approx(34.0)  # (5+2+1+60) / 2배속
    assert req.to_spec()["segments"][1] == {"type": "silence", "duration": 2.0}


def test_rejects_empty():
    with pytest.raises(ValidationError):
        EditRequest(**body(segments=[]))


def test_rejects_only_silence():
    with pytest.raises(ValidationError):
        EditRequest(**body(segments=[{"type": "silence", "duration": 3}]))


def test_rejects_too_many_segments():
    with pytest.raises(ValidationError):
        EditRequest(**body(segments=[{"type": "source", "start": i, "end": i + 0.5} for i in range(501)]))


@pytest.mark.parametrize("field, value", [
    ("speed", 2.5), ("speed", 0.4), ("gain_db", 21), ("fade_in", 31), ("pad_end", 61), ("format", "aac"),
])
def test_rejects_out_of_range(field, value):
    with pytest.raises(ValidationError):
        EditRequest(**body(**{field: value}))


def test_rejects_long_silence():
    with pytest.raises(ValidationError):
        EditRequest(**body(segments=[{"type": "source", "start": 0, "end": 1}, {"type": "silence", "duration": 61}]))


def test_rejects_reversed_range():
    with pytest.raises(ValidationError):
        EditRequest(**body(segments=[{"type": "source", "start": 5, "end": 5}]))


def test_rejects_result_longer_than_30_minutes():
    with pytest.raises(ValidationError):
        EditRequest(**body(segments=[{"type": "source", "start": 0, "end": 1801}]))


def test_slow_speed_counts_toward_result_length():
    with pytest.raises(ValidationError):
        EditRequest(**body(segments=[{"type": "source", "start": 0, "end": 1000}], speed=0.5))
