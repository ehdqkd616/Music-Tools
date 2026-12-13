import uuid

from sqlalchemy.orm import Session

from common.db.models import Job
from common.ids import new_id
from common.redis_client import get_redis

# Rough ETA table (seconds) for a ~4min track, per §13 performance targets.
ETA_SEC = {
    "extract": 20,
    "separate_fast": 60,
    "separate_high": 180,
    "split_vocals": 150,
    "transcribe": 180,
    "pitch": 15,
    "tempo": 15,
    "mix": 10,
    "edit": 20,
    "preview": 10,
}

QUEUE_NAME = {
    "extract": "download",
    "separate": "separate",
    "split_vocals": "mdx",
    "transcribe": "transcribe",
    "pitch": "dsp",
    "tempo": "dsp",
    "mix": "dsp",
    "edit": "dsp",
    "preview": "dsp",
}


def create_job(
    db: Session,
    job_type: str,
    input_media: str | None,
    params: dict,
    user_id: uuid.UUID | None = None,
) -> Job:
    job = Job(
        id=new_id("job"),
        type=job_type,
        status="queued",
        input_media=input_media,
        params=params,
        user_id=user_id,
    )
    db.add(job)
    db.commit()
    db.refresh(job)
    return job


def queue_position(job_type: str) -> int:
    queue = QUEUE_NAME.get(job_type, "dsp")
    return get_redis().llen(queue)
