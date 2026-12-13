"""음원 편집 요청 스키마 — API 검증과 워커가 같은 정의를 쓴다."""

from typing import Annotated, Literal, Union

from pydantic import BaseModel, Field, model_validator

MAX_SEGMENTS = 500
MAX_RESULT_SEC = 1800.0


class SourceSegment(BaseModel):
    type: Literal["source"]
    start: float = Field(ge=0)
    end: float = Field(gt=0)

    @model_validator(mode="after")
    def _ordered(self):
        if self.end <= self.start:
            raise ValueError("구간 끝이 시작보다 뒤여야 합니다.")
        return self


class SilenceSegment(BaseModel):
    type: Literal["silence"]
    duration: float = Field(gt=0, le=60)


Segment = Annotated[Union[SourceSegment, SilenceSegment], Field(discriminator="type")]


class EditRequest(BaseModel):
    media_id: str
    segments: list[Segment] = Field(min_length=1, max_length=MAX_SEGMENTS)
    pad_start: float = Field(0.0, ge=0, le=60)
    pad_end: float = Field(0.0, ge=0, le=60)
    fade_in: float = Field(0.0, ge=0, le=30)
    fade_out: float = Field(0.0, ge=0, le=30)
    gain_db: float = Field(0.0, ge=-20, le=20)
    normalize: bool = False
    speed: float = Field(1.0, ge=0.5, le=2.0)
    format: Literal["original", "mp3", "wav", "m4a", "flac"] = "original"

    def content_duration(self) -> float:
        return sum(s.end - s.start if s.type == "source" else s.duration for s in self.segments)

    def result_duration(self) -> float:
        return (self.content_duration() + self.pad_start + self.pad_end) / self.speed

    @model_validator(mode="after")
    def _limits(self):
        if not any(s.type == "source" for s in self.segments):
            raise ValueError("남길 음원 구간이 없습니다.")
        if self.result_duration() > MAX_RESULT_SEC:
            raise ValueError("편집 결과는 30분을 넘을 수 없습니다.")
        return self

    def to_spec(self) -> dict:
        """워커(tasks.edit_audio)가 job.params에서 읽는 형태."""
        return self.model_dump(mode="json")


# 브라우저 디코더와 ffprobe가 재는 길이 차이를 봐준다
SOURCE_SLACK_SEC = 0.5
# 결과에 실제 원본 소리가 이만큼은 있어야 한다 (여유 구간만 고르면 공백만 나온다)
MIN_AUDIO_SEC = 0.01


def source_problem(req: EditRequest, source_duration: float) -> str | None:
    """원본 길이와 맞지 않는 요청이면 사용자에게 보여줄 이유, 괜찮으면 None.
    화면의 편집은 원본 소리를 늘리지 않으므로, 원본보다 많은 소리를 쓰는 요청은 비정상이다."""
    limit = source_duration + SOURCE_SLACK_SEC
    sources = [s for s in req.segments if s.type == "source"]
    if any(s.start >= limit for s in sources):
        return "편집 구간이 원본 길이를 넘었어요."
    used = [max(0.0, min(s.end, source_duration) - s.start) for s in sources]
    if sum(used) > limit:
        return "원본보다 긴 구간은 쓸 수 없어요."
    if sum(used) < MIN_AUDIO_SEC:
        return "남길 음원 구간이 원본 범위 밖이에요."
    return None
