"""음원 편집기 작업 — 최종 렌더(tasks.edit_audio)와 브라우저용 미리듣기 변환(tasks.edit_preview)."""

import os
import shutil
import subprocess
import tempfile

import soundfile as sf

from common.audio_convert import ensure_wav
from common.cache import L4_TTL, cache_get, cache_set, content_hash, preview_key
from common.ffprobe import probe
from common.storage import download_file, upload_file

from ..celery_app import app
from ..dsp.edit import build_content, frames_needed, measure_loudness, normalize_gain, output_codec, write_output
from ..dsp.pitch import time_stretch
from ..job_lifecycle import claim_cached_outputs, mark_failed, mark_progress, mark_running, mark_succeeded, register_media
from .dsp import _load_job

MP3_RATES = {8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000}


def _source_ext(storage_key: str) -> str:
    return os.path.splitext(storage_key)[1].lstrip(".").lower()


def _ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *args], check=True, capture_output=True, shell=False)


def _edited_title(title: str | None) -> str:
    base = (title or "음원").strip()
    return base if base.endswith("(편집)") else f"{base} (편집)"


@app.task(name="tasks.edit_audio", bind=True, max_retries=0)
def edit_audio(self, job_id: str) -> dict:
    spec, media, user_id = _load_job(job_id)
    mark_running(job_id)

    work_dir = tempfile.mkdtemp(prefix="edit_")
    try:
        src_ext = _source_ext(media.storage_key)
        local_src = os.path.join(work_dir, f"source.{src_ext}")
        download_file(media.storage_key, local_src)

        mark_progress(job_id, 20, "editing")
        wav_path = ensure_wav(local_src)
        sr = sf.info(wav_path).samplerate
        # 마지막으로 쓰는 지점까지만 읽는다 (15분 스테레오도 원본 한 벌 + 결과 한 벌만 메모리에)
        audio, sr = sf.read(wav_path, frames=frames_needed(spec, sr), dtype="float32", always_2d=True)
        content = build_content(audio, sr, spec)
        del audio

        gain = 10 ** (float(spec.get("gain_db", 0.0)) / 20)
        if spec.get("normalize"):
            mark_progress(job_id, 35, "editing")
            measure_path = os.path.join(work_dir, "content.wav")
            write_output(measure_path, content, sr, {"pad_start": 0, "pad_end": 0}, 1.0)
            gain *= normalize_gain(*measure_loudness(measure_path))
            os.remove(measure_path)

        stage_path = os.path.join(work_dir, "edited.wav")
        write_output(stage_path, content, sr, spec, gain)
        del content

        speed = float(spec.get("speed", 1.0))
        if abs(speed - 1.0) > 1e-6:
            mark_progress(job_id, 50, "time_stretching")
            stretched = os.path.join(work_dir, "stretched.wav")
            time_stretch(stage_path, stretched, speed)
            stage_path = stretched

        mark_progress(job_id, 75, "encoding")
        ext, codec_args, mime = output_codec(spec.get("format", "original"), src_ext)
        if ext == "mp3" and sr not in MP3_RATES:
            codec_args += ["-ar", "48000" if sr > 48000 else "44100"]
        out_path = os.path.join(work_dir, f"out.{ext}")
        _ffmpeg("-i", stage_path, "-vn", *codec_args, out_path)

        meta = probe(out_path)
        out_hash = content_hash(out_path)
        storage_key = f"edited/{out_hash}.{ext}"
        upload_file(out_path, storage_key, mime)

        media_id = register_media(
            kind="source",
            source_type="derived",
            parent_id=None,  # 원본을 지워도 편집본은 남는다
            content_hash=out_hash,
            storage_key=storage_key,
            mime_type=mime,
            size_bytes=os.path.getsize(out_path),
            duration_sec=meta["duration_sec"],
            sample_rate=meta["sample_rate"],
            channels=meta["channels"],
            title=_edited_title(media.title),
            artist=media.artist,
            lineage={
                "op": "edit",
                "from": media.id,
                "format": ext,
                "segments": len(spec["segments"]),
                "speed": speed,
                "normalize": bool(spec.get("normalize")),
            },
            user_id=user_id,
        )
        mark_succeeded(job_id, [media_id])
        return {"media_id": media_id}
    except Exception as exc:
        mark_failed(job_id, "EDIT_FAILED", str(exc))
        raise
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


@app.task(name="tasks.edit_preview", bind=True, max_retries=1)
def edit_preview(self, job_id: str) -> dict:
    """브라우저가 직접 못 여는 형식(AMR·WMA 등)을 편집 화면에서 듣고 볼 수 있게 MP3로 바꾼다."""
    _, media, user_id = _load_job(job_id)
    mark_running(job_id)

    key = preview_key(media.content_hash)
    cached = cache_get(key)
    if cached and cached.get("media_id"):
        output_ids = claim_cached_outputs([cached["media_id"]], user_id, media.id)
        if output_ids:
            mark_succeeded(job_id, output_ids, cache_hit=True)
            return {"media_id": output_ids[0]}

    work_dir = tempfile.mkdtemp(prefix="preview_")
    try:
        local_src = os.path.join(work_dir, f"source.{_source_ext(media.storage_key)}")
        download_file(media.storage_key, local_src)
        mark_progress(job_id, 30, "converting")
        out_path = os.path.join(work_dir, "preview.mp3")
        _ffmpeg("-i", local_src, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "44100", out_path)

        meta = probe(out_path)
        out_hash = content_hash(out_path)
        storage_key = f"processed/{out_hash}.mp3"
        upload_file(out_path, storage_key, "audio/mpeg")
        media_id = register_media(
            kind="processed",
            source_type="derived",
            parent_id=media.id,
            content_hash=out_hash,
            storage_key=storage_key,
            mime_type="audio/mpeg",
            size_bytes=os.path.getsize(out_path),
            duration_sec=meta["duration_sec"],
            sample_rate=meta["sample_rate"],
            channels=meta["channels"],
            title=media.title,
            artist=media.artist,
            lineage={"op": "preview"},
            user_id=user_id,
        )
        cache_set(key, {"media_id": media_id}, L4_TTL)
        mark_succeeded(job_id, [media_id])
        return {"media_id": media_id}
    except Exception as exc:
        mark_failed(job_id, "EDIT_FAILED", str(exc))
        raise
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
