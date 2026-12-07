"""Post-recording finalization: keyframe visual context, AI summary retries, RAG & calendar sync."""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from meet import summary as summary_mod
from meet.calendar_oauth import publish_protocol_link_to_calendar_events
from meet.languages import effective_recording_language, ui_locale_to_asr_language
from meet.llm import is_transient_llm_error, llm_error_reason
from meet.models import (
    AsrJob,
    Attempt,
    AudioChunk,
    AudioStream,
    Recording,
    RecordingKeyframe,
)
from meet.processing import is_keyframe_opted_out
from meet.rag import invalidate_recording_rag_index
from meet.settings import get_settings
from meet.storage import get_storage

_LOGGER = logging.getLogger("meet")
_SUMMARY_RETRY_BACKOFFS_SECONDS = (15, 45)
MAX_EXTRACTED_KEYFRAMES_PER_RECORDING = 16


def _streams_and_jobs_ready(db: Session, recording_id) -> tuple[bool, str | None, bool]:
    streams = db.scalars(
        select(AudioStream).join(Attempt).where(Attempt.recording_id == recording_id)
    ).all()
    if not all(stream.scan_complete for stream in streams):
        return False, None, False
    stream_ids = [s.id for s in streams]
    jobs = (
        db.scalars(select(AsrJob).where(AsrJob.stream_id.in_(stream_ids))).all()
        if stream_ids
        else []
    )
    if any(job.status in ("pending", "processing") for job in jobs):
        return False, None, False
    unreadable = (
        db.scalar(
            select(AudioChunk.processing_error)
            .where(
                AudioChunk.stream_id.in_(stream_ids),
                AudioChunk.processing_error.is_not(None),
            )
            .limit(1)
        )
        if stream_ids
        else None
    )
    has_failed_job = any(job.status == "failed" for job in jobs)
    return True, unreadable, bool(unreadable or has_failed_job)


def finalize_processing(engine) -> bool:
    """Run post-recording AI summary, RAG invalidation, and calendar-link publishing."""
    settings = get_settings()
    ready_ids = []
    failed_count = 0
    with Session(engine) as db:
        now = datetime.now(UTC)
        recordings = db.scalars(
            select(Recording)
            .where(
                Recording.participation == "ended",
                Recording.processing.in_(["pending", "processing"]),
            )
            .with_for_update(skip_locked=True)
        ).all()
        for recording in recordings:
            meta = dict(recording.protocol_meta or {})
            raw_claim = meta.get("summary_claim_until")
            if isinstance(raw_claim, str) and raw_claim:
                try:
                    if datetime.fromisoformat(raw_claim).astimezone(UTC) > now:
                        continue
                except ValueError:
                    pass
            ready, unreadable, failed = _streams_and_jobs_ready(db, recording.id)
            if not ready:
                continue
            if failed:
                meta.pop("summary_claim_until", None)
                meta.pop("summary_retry_count", None)
                recording.protocol_meta = meta
                recording.processing = "failed"
                if unreadable:
                    recording.processing_error = unreadable
                recording.processing_finished_at = now
                recording.audio_closed_at = now
                failed_count += 1
            else:
                meta["summary_claim_until"] = (
                    now + timedelta(seconds=settings.llm_summary_timeout_seconds() + 30)
                ).isoformat()
                recording.protocol_meta = meta
                recording.processing = "processing"
                ready_ids.append(recording.id)
        db.commit()

    completed_ids = []
    for rec_id in ready_ids:
        transient_summary_error = False
        if settings.llm_summary_configured():
            try:
                with Session(engine) as db:
                    rec = db.get(Recording, rec_id)
                    has_summary = rec is not None and bool((rec.protocol_meta or {}).get("summary"))
                    db.rollback()
                    if rec is not None and not has_summary:
                        summary_mod.generate_protocol_summary(db, rec_id)
            except ValueError, LookupError:
                pass
            except Exception as exc:
                transient_summary_error = is_transient_llm_error(exc)
                _LOGGER.warning(
                    "llm_summary_auto_failed recording=%s error=%s transient=%s",
                    rec_id,
                    llm_error_reason(exc),
                    transient_summary_error,
                )

        with Session(engine) as db:
            rec = db.scalar(
                select(Recording)
                .where(
                    Recording.id == rec_id,
                    Recording.participation == "ended",
                    Recording.processing.in_(["pending", "processing"]),
                )
                .with_for_update()
            )
            if rec is None:
                continue
            meta = dict(rec.protocol_meta or {})
            ready, unreadable, failed = _streams_and_jobs_ready(db, rec.id)
            if not ready:
                meta.pop("summary_claim_until", None)
                rec.protocol_meta = meta
                db.commit()
                continue
            now = datetime.now(UTC)
            if failed:
                meta.pop("summary_claim_until", None)
                meta.pop("summary_retry_count", None)
                rec.protocol_meta = meta
                rec.processing = "failed"
                if unreadable:
                    rec.processing_error = unreadable
                failed_count += 1
                rec.processing_finished_at = now
                rec.audio_closed_at = now
                db.commit()
                continue
            raw_retries = meta.get("summary_retry_count")
            retry_count = (
                raw_retries
                if isinstance(raw_retries, int) and not isinstance(raw_retries, bool)
                else 0
            )
            has_summary = bool(meta.get("summary"))
            if (
                transient_summary_error
                and not has_summary
                and retry_count < len(_SUMMARY_RETRY_BACKOFFS_SECONDS)
            ):
                backoff = _SUMMARY_RETRY_BACKOFFS_SECONDS[retry_count]
                meta["summary_retry_count"] = retry_count + 1
                meta["summary_claim_until"] = (now + timedelta(seconds=backoff)).isoformat()
                rec.protocol_meta = meta
                rec.processing = "processing"
                db.commit()
                continue
            meta.pop("summary_claim_until", None)
            meta.pop("summary_retry_count", None)
            invalidate_recording_rag_index(meta)
            rec.protocol_meta = meta
            rec.processing = "completed"
            completed_ids.append(rec.id)
            rec.processing_finished_at = now
            rec.audio_closed_at = now
            db.commit()

    if completed_ids:
        for rec_id in completed_ids:
            try:
                with Session(engine) as db:
                    rec = db.get(Recording, rec_id)
                    if rec is not None:
                        publish_protocol_link_to_calendar_events(db, rec)
                        db.commit()
            except Exception as exc:
                _LOGGER.warning("calendar_link_auto_failed recording=%s error=%s", rec_id, exc)

    return bool(completed_ids or failed_count)


def keyframe_context_pass(engine) -> bool:
    """Incrementally extract screen-share visual context during or right after a meeting."""
    settings = get_settings()
    if (
        not settings.llm_summary_configured()
        or not settings.enable_keyframes
        or not settings.s3_access_key
        or not settings.s3_secret_key
    ):
        return False

    now = datetime.now(UTC)
    claim_kf_id: str | None = None
    claim_rec_id = None
    claim_obj_key = ""
    claim_lang = ui_locale_to_asr_language(settings.default_locale)

    with Session(engine) as db:
        candidates = list(
            db.execute(
                select(RecordingKeyframe, Recording)
                .join(Recording, Recording.id == RecordingKeyframe.recording_id)
                .where(
                    RecordingKeyframe.deleted_at.is_(None),
                    RecordingKeyframe.object_key != "",
                    Recording.transcript_deleted_at.is_(None),
                    Recording.metadata_deleted_at.is_(None),
                    Recording.processing.in_(["pending", "processing"]),
                )
                .order_by(RecordingKeyframe.captured_at.asc(), RecordingKeyframe.sequence.asc())
                .limit(48)
            ).all()
        )
        for kf_row, rec_row in candidates:
            kf_id_str = str(kf_row.id)
            meta_peek = dict(rec_row.protocol_meta or {})
            raw_ctx_peek = meta_peek.get("keyframe_context")
            ctx_map_peek: dict[str, Any] = raw_ctx_peek if isinstance(raw_ctx_peek, dict) else {}
            if kf_id_str in ctx_map_peek:
                continue
            extracted_count = sum(
                1
                for val in ctx_map_peek.values()
                if isinstance(val, dict) and not val.get("skipped") and not val.get("empty")
            )
            if extracted_count >= MAX_EXTRACTED_KEYFRAMES_PER_RECORDING:
                continue
            raw_claims_peek = meta_peek.get("keyframe_context_claims")
            claims_peek: dict[str, Any] = (
                raw_claims_peek if isinstance(raw_claims_peek, dict) else {}
            )
            existing_claim = claims_peek.get(kf_id_str)
            if isinstance(existing_claim, str) and existing_claim:
                try:
                    if datetime.fromisoformat(existing_claim).astimezone(UTC) > now:
                        continue
                except ValueError:
                    pass
            if rec_row.participation != "ended" and kf_row.captured_at.astimezone(
                UTC
            ) > now - timedelta(seconds=8):
                continue

            locked_rec = db.scalar(
                select(Recording)
                .where(
                    Recording.id == rec_row.id,
                    Recording.transcript_deleted_at.is_(None),
                    Recording.metadata_deleted_at.is_(None),
                )
                .with_for_update(skip_locked=True)
            )
            if locked_rec is None:
                continue
            fresh_kf = db.get(RecordingKeyframe, kf_row.id)
            if fresh_kf is None or fresh_kf.deleted_at is not None or not fresh_kf.object_key:
                continue
            if is_keyframe_opted_out(db, locked_rec, fresh_kf):
                continue

            meta = dict(locked_rec.protocol_meta or {})
            raw_ctx = meta.get("keyframe_context")
            ctx_map: dict[str, Any] = dict(raw_ctx) if isinstance(raw_ctx, dict) else {}
            if kf_id_str in ctx_map:
                continue

            superseded = db.scalar(
                select(RecordingKeyframe.id)
                .where(
                    RecordingKeyframe.recording_id == locked_rec.id,
                    RecordingKeyframe.deleted_at.is_(None),
                    RecordingKeyframe.participant_id == fresh_kf.participant_id,
                    RecordingKeyframe.captured_at > fresh_kf.captured_at,
                    RecordingKeyframe.captured_at < fresh_kf.captured_at + timedelta(seconds=12),
                )
                .limit(1)
            )
            if superseded is not None:
                ctx_map[kf_id_str] = {"skipped": True}
                meta["keyframe_context"] = ctx_map
                locked_rec.protocol_meta = meta
                db.commit()
                return True

            raw_claims_map = meta.get("keyframe_context_claims")
            claims = {
                k: v
                for k, v in (raw_claims_map if isinstance(raw_claims_map, dict) else {}).items()
                if isinstance(v, str)
            }
            claims[kf_id_str] = (now + timedelta(seconds=50)).isoformat()
            meta["keyframe_context_claims"] = claims
            locked_rec.protocol_meta = meta
            lang_spec = effective_recording_language(locked_rec, settings)
            if lang_spec and lang_spec != "auto" and "," not in lang_spec:
                claim_lang = lang_spec
            claim_kf_id = kf_id_str
            claim_rec_id = locked_rec.id
            claim_obj_key = fresh_kf.object_key
            db.commit()
            break

    if not claim_kf_id or claim_rec_id is None:
        return False

    extracted: dict | None = None
    read_failed = False
    try:
        png_bytes = get_storage().read(claim_obj_key)
        extracted = summary_mod.extract_keyframe_visual_context(
            png_bytes,
            summary_lang=claim_lang,
            settings=settings,
            timeout=min(40.0, float(settings.llm_summary_timeout_seconds())),
        )
    except Exception:
        read_failed = True

    with Session(engine) as db:
        locked_rec = db.scalar(
            select(Recording)
            .where(
                Recording.id == claim_rec_id,
                Recording.transcript_deleted_at.is_(None),
                Recording.metadata_deleted_at.is_(None),
            )
            .with_for_update()
        )
        if locked_rec is None:
            return True
        meta = dict(locked_rec.protocol_meta or {})
        raw_claims = meta.get("keyframe_context_claims")
        claims: dict[str, Any] = dict(raw_claims) if isinstance(raw_claims, dict) else {}
        claims.pop(claim_kf_id, None)
        if claims:
            meta["keyframe_context_claims"] = claims
        else:
            meta.pop("keyframe_context_claims", None)

        fresh_kf = next(
            (
                k
                for k in db.scalars(
                    select(RecordingKeyframe).where(
                        RecordingKeyframe.recording_id == claim_rec_id,
                        RecordingKeyframe.deleted_at.is_(None),
                    )
                ).all()
                if str(k.id) == claim_kf_id
            ),
            None,
        )
        if (
            fresh_kf is not None
            and not read_failed
            and not is_keyframe_opted_out(db, locked_rec, fresh_kf)
        ):
            raw_ctx_done = meta.get("keyframe_context")
            ctx_map = dict(raw_ctx_done) if isinstance(raw_ctx_done, dict) else {}
            ctx_map[claim_kf_id] = extracted if extracted is not None else {"empty": True}
            meta["keyframe_context"] = ctx_map
            if extracted is not None:
                invalidate_recording_rag_index(meta)
        locked_rec.protocol_meta = meta
        db.commit()
    return True
