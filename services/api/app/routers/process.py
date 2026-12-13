from fastapi import APIRouter, Depends

from common.cache import cache_get, l2_key, pitch_key, preview_key, tempo_key, transcribe_key
from common.celery_client import send_task
from common.config import get_settings
from common.db.models import Job, User
from common.db.session import SessionLocal
from common.media_registry import clone_media_for_user
from common.stems import STEM_ORDER, cached_output_ids, separation_model
from common.transcription import INSTRUMENTS, pipeline_version

from ..deps import enforce_separate_quota, get_accessible_media, require_user
from ..errors import ApiError
from ..job_utils import ETA_SEC, create_job, queue_position
from ..schemas.jobs import JobCreatedResponse
from ..schemas.process import (
    EditPreviewRequest,
    EditRequest,
    MixRequest,
    PitchRequest,
    SeparateRequest,
    SplitVocalsRequest,
    TempoRequest,
    TranscribeRequest,
)

router = APIRouter()


def _record_cache_hit(db, job_type: str, body, user: User, cached_ids: list[str]) -> Job | None:
    """캐시된 결과물을 요청자 명의로 복제하고 즉시 완료된 작업으로 기록한다.
    캐시가 가리키는 행이 이미 지워졌으면 None — 호출부는 캐시 미스로 처리한다."""
    output_ids = []
    for media_id in cached_ids:
        cloned = clone_media_for_user(db, media_id, user.id, parent_id=body.media_id)
        if cloned is None:
            db.rollback()
            return None
        output_ids.append(cloned)
    db.commit()

    job = create_job(db, job_type, body.media_id, body.model_dump(), user_id=user.id)
    job.status = "succeeded"
    job.output_media = output_ids
    job.cache_hit = True
    job.progress = 100
    db.commit()
    return job


@router.post("/separate", response_model=JobCreatedResponse, dependencies=[Depends(enforce_separate_quota)])
def process_separate(body: SeparateRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    if body.stems not in STEM_ORDER:
        raise ApiError("VALIDATION_ERROR", "2, 4, 6개 분리만 지원합니다.", {"stems": body.stems})

    settings = get_settings()
    db = SessionLocal()
    try:
        media = get_accessible_media(db, body.media_id, current_user)
        model_name = separation_model(settings, body.stems, body.quality)

        cached = cache_get(l2_key(media.content_hash, model_name, body.stems))
        if cached:
            # 순서가 중요하다 — 화면은 outputs를 output_names(stems) 순서로 읽는다.
            cached_ids = cached_output_ids(cached, body.stems)
            if all(cached_ids):
                job = _record_cache_hit(db, "separate", body, current_user, cached_ids)
                if job:
                    return JobCreatedResponse(job_id=job.id, status="succeeded", cached=True)

        job = create_job(db, "separate", body.media_id, body.model_dump(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.separate_stems", args=[job.id], queue="separate")

    eta = ETA_SEC["separate_high"] if body.quality == "high" else ETA_SEC["separate_fast"]
    return JobCreatedResponse(
        job_id=job.id, status="queued", queue_position=queue_position("separate"), eta_sec=eta, cached=False
    )


@router.post(
    "/split-vocals", response_model=JobCreatedResponse, dependencies=[Depends(enforce_separate_quota)]
)
def process_split_vocals(body: SplitVocalsRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    """보컬 스템을 리드/코러스로 나눈다. outputs[0]=리드, [1]=코러스."""
    db = SessionLocal()
    try:
        media = get_accessible_media(db, body.media_id, current_user)
        # 카라오케 모델은 입력에서 리드만 빼므로, 완성곡을 넣으면 "코러스"에 반주가 섞여 나온다.
        if (media.lineage or {}).get("stem") != "vocals":
            raise ApiError("VALIDATION_ERROR", "보컬 스템만 코러스를 분리할 수 있어요.", {"media_id": body.media_id})

        cached = cache_get(l2_key(media.content_hash, get_settings().karaoke_model, 2))
        if cached:
            cached_ids = [cached.get("lead_media_id"), cached.get("backing_media_id")]
            if all(cached_ids):
                job = _record_cache_hit(db, "split_vocals", body, current_user, cached_ids)
                if job:
                    return JobCreatedResponse(job_id=job.id, status="succeeded", cached=True)

        job = create_job(db, "split_vocals", body.media_id, body.model_dump(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.split_vocals", args=[job.id], queue="mdx")
    return JobCreatedResponse(
        job_id=job.id,
        status="queued",
        queue_position=queue_position("split_vocals"),
        eta_sec=ETA_SEC["split_vocals"],
        cached=False,
    )


@router.post("/transcribe", response_model=JobCreatedResponse, dependencies=[Depends(enforce_separate_quota)])
def process_transcribe(body: TranscribeRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    """독주 음원을 채보한다. outputs = [MIDI, MusicXML, PDF]."""
    if body.instrument not in INSTRUMENTS:
        raise ApiError("VALIDATION_ERROR", "지원하지 않는 악기입니다.", {"instrument": body.instrument})

    db = SessionLocal()
    try:
        media = get_accessible_media(db, body.media_id, current_user)
        if not media.mime_type.startswith("audio/"):
            raise ApiError("VALIDATION_ERROR", "오디오 파일만 채보할 수 있어요.", {"media_id": body.media_id})

        cached = cache_get(transcribe_key(media.content_hash, pipeline_version(body.instrument)))
        if cached:
            cached_ids = [cached.get("midi_media_id"), cached.get("musicxml_media_id"), cached.get("pdf_media_id")]
            if all(cached_ids):
                job = _record_cache_hit(db, "transcribe", body, current_user, cached_ids)
                if job:
                    return JobCreatedResponse(job_id=job.id, status="succeeded", cached=True)

        # 피아노는 CPU 추론이 곡 길이의 0.7배 안팎, 다른 악기는 몇 초 + 악보 만들기 몇 초
        duration = float(media.duration_sec or 180)
        eta = int(duration * 0.7) + 20 if body.instrument == "piano" else int(duration * 0.1) + 15
        job = create_job(db, "transcribe", body.media_id, body.model_dump(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.transcribe_piano", args=[job.id], queue="transcribe")
    return JobCreatedResponse(
        job_id=job.id, status="queued", queue_position=queue_position("transcribe"), eta_sec=eta, cached=False
    )


@router.post("/pitch", response_model=JobCreatedResponse)
def process_pitch(body: PitchRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    db = SessionLocal()
    try:
        media = get_accessible_media(db, body.media_id, current_user)

        cached = cache_get(pitch_key(media.content_hash, body.semitones, body.stem_type, body.preview))
        if cached and cached.get("media_id"):
            job = _record_cache_hit(db, "pitch", body, current_user, [cached["media_id"]])
            if job:
                return JobCreatedResponse(job_id=job.id, status="succeeded", cached=True)

        job = create_job(db, "pitch", body.media_id, body.model_dump(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.pitch_shift_stems", args=[job.id], queue="dsp")
    return JobCreatedResponse(
        job_id=job.id, status="queued", queue_position=queue_position("pitch"), eta_sec=ETA_SEC["pitch"]
    )


@router.post("/tempo", response_model=JobCreatedResponse)
def process_tempo(body: TempoRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    db = SessionLocal()
    try:
        media = get_accessible_media(db, body.media_id, current_user)

        cached = cache_get(tempo_key(media.content_hash, body.ratio))
        if cached and cached.get("media_id"):
            job = _record_cache_hit(db, "tempo", body, current_user, [cached["media_id"]])
            if job:
                return JobCreatedResponse(job_id=job.id, status="succeeded", cached=True)

        job = create_job(db, "tempo", body.media_id, body.model_dump(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.time_stretch_stems", args=[job.id], queue="dsp")
    return JobCreatedResponse(
        job_id=job.id, status="queued", queue_position=queue_position("tempo"), eta_sec=ETA_SEC["tempo"]
    )


@router.post("/mix", response_model=JobCreatedResponse)
def process_mix(body: MixRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    if body.gains is not None and len(body.gains) != len(body.media_ids):
        raise ApiError(
            "VALIDATION_ERROR",
            "gains 개수가 media_ids 개수와 달라요.",
            {"media_ids": len(body.media_ids), "gains": len(body.gains)},
        )

    db = SessionLocal()
    try:
        for media_id in body.media_ids:
            get_accessible_media(db, media_id, current_user)
        job = create_job(db, "mix", body.media_ids[0], body.model_dump(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.mix_stems", args=[job.id], queue="dsp")
    return JobCreatedResponse(
        job_id=job.id, status="queued", queue_position=queue_position("mix"), eta_sec=ETA_SEC["mix"]
    )


# 원본 길이보다 이만큼까지는 넘어가도 허용 (브라우저 디코더와 ffprobe 길이 차이)
EDIT_DURATION_SLACK_SEC = 0.5


@router.post("/edit", response_model=JobCreatedResponse)
def process_edit(body: EditRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    db = SessionLocal()
    try:
        media = get_accessible_media(db, body.media_id, current_user)
        duration = float(media.duration_sec or 0)
        last_end = max(s.end for s in body.segments if s.type == "source")
        if duration and last_end > duration + EDIT_DURATION_SLACK_SEC:
            raise ApiError(
                "VALIDATION_ERROR",
                "편집 구간이 원본 길이를 넘었어요.",
                {"duration_sec": duration, "segment_end": last_end},
            )
        job = create_job(db, "edit", body.media_id, body.to_spec(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.edit_audio", args=[job.id], queue="dsp")
    return JobCreatedResponse(
        job_id=job.id, status="queued", queue_position=queue_position("edit"), eta_sec=ETA_SEC["edit"]
    )


@router.post("/edit-preview", response_model=JobCreatedResponse)
def process_edit_preview(body: EditPreviewRequest, current_user: User = Depends(require_user)) -> JobCreatedResponse:
    """브라우저가 직접 못 여는 형식을 편집 화면에서 쓸 수 있게 MP3 미리듣기를 만든다."""
    db = SessionLocal()
    try:
        media = get_accessible_media(db, body.media_id, current_user)
        cached = cache_get(preview_key(media.content_hash))
        if cached and cached.get("media_id"):
            job = _record_cache_hit(db, "preview", body, current_user, [cached["media_id"]])
            if job:
                return JobCreatedResponse(job_id=job.id, status="succeeded", cached=True)
        job = create_job(db, "preview", body.media_id, body.model_dump(), user_id=current_user.id)
    finally:
        db.close()

    send_task("tasks.edit_preview", args=[job.id], queue="dsp")
    return JobCreatedResponse(
        job_id=job.id, status="queued", queue_position=queue_position("preview"), eta_sec=ETA_SEC["preview"]
    )
