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


def test_source_check_accepts_ranges_inside_source():
    from common.edit_spec import source_problem
    req = EditRequest(**body(segments=[{"type": "source", "start": 0, "end": 10.3}]))
    assert source_problem(req, 10.0) is None


def test_source_check_rejects_range_starting_after_end():
    from common.edit_spec import source_problem
    req = EditRequest(**body(segments=[{"type": "source", "start": 0, "end": 5}, {"type": "source", "start": 11, "end": 12}]))
    assert source_problem(req, 10.0)


def test_source_check_rejects_reusing_more_audio_than_source():
    from common.edit_spec import source_problem
    segs = [{"type": "source", "start": 0, "end": 10}] * 3
    assert source_problem(EditRequest(**body(segments=segs)), 10.0)


def test_source_check_rejects_when_only_the_slack_after_the_end_is_used():
    """원본 끝 뒤 여유(0.5초) 안에서만 고른 요청은 결과에 원본 소리가 하나도 없다."""
    from common.edit_spec import source_problem
    segs = [{"type": "silence", "duration": 2}, {"type": "source", "start": 10.1, "end": 10.4}]
    assert source_problem(EditRequest(**body(segments=segs)), 10.0)


def test_source_check_allows_a_tail_segment_when_other_audio_remains():
    from common.edit_spec import source_problem
    segs = [{"type": "source", "start": 0, "end": 3}, {"type": "source", "start": 10.1, "end": 10.4}]
    assert source_problem(EditRequest(**body(segments=segs)), 10.0) is None
