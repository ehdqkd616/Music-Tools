from typing import Annotated

from pydantic import BaseModel, Field

from common.edit_spec import EditRequest  # noqa: F401 — API와 워커가 같은 정의를 쓴다


class SeparateRequest(BaseModel):
    media_id: str
    stems: int = 2  # 2=보컬/반주, 4=보컬·드럼·베이스·나머지, 6=+기타·피아노 (common/stems.py)
    quality: str = "fast"  # "fast"=htdemucs | "high"=htdemucs_ft (6스템은 항상 htdemucs_6s)


class SplitVocalsRequest(BaseModel):
    media_id: str  # 분리 작업이 만든 보컬 스템


class TranscribeRequest(BaseModel):
    media_id: str  # 독주 음원
    instrument: str = "piano"  # common/transcription.py의 INSTRUMENTS


class PitchRequest(BaseModel):
    media_id: str
    semitones: float = Field(ge=-12, le=12)
    stem_type: str = "other"  # vocals | drums | bass | other — selects Rubber Band mode
    preview: bool = False  # True = R2/fast engine for a quick listen; False = R3/fine for export


class TempoRequest(BaseModel):
    media_id: str
    ratio: float = Field(ge=0.5, le=2.0)


class MixRequest(BaseModel):
    media_ids: list[str] = Field(min_length=1)
    # media_ids와 같은 순서의 선형 볼륨 배율 (스튜디오 볼륨 슬라이더 값, 1.0 = 원래 크기).
    gains: list[Annotated[float, Field(ge=0, le=2)]] | None = None
    output_format: str = "mp3-320"
    semitones: float | None = None  # 표시용 — 실제 믹스에 반영되진 않고 다운로드 파일명에만 쓰임


class EditPreviewRequest(BaseModel):
    media_id: str


class AnalyzeResponse(BaseModel):
    content_hash: str
    key: str | None = None
    key_tonic: str | None = None
    key_mode: str | None = None
    key_confidence: float | None = None
    bpm: float | None = None
    lufs_integrated: float | None = None
    true_peak_db: float | None = None
    cached: bool
