"""Cohesive recording & protocol mutation commands shared by REST, MCP, attempts, and retention."""

from __future__ import annotations

import hashlib
import json
import logging
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from botocore.exceptions import ClientError
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from meet.domain import apply_protocol_metadata_fields
from meet.exports import export_data
from meet.ingest import capacity_reached
from meet.models import (
    AsrJob,
    Attempt,
    AudioChunk,
    AudioControl,
    AudioStream,
    CalendarEntry,
    CalendarSyncedEvent,
    Delivery,
    DeliveryRecipient,
    ProtocolChunk,
    Recording,
    RecordingKeyframe,
    TranscriptSegment,
)
from meet.oidc import Principal, can_access_recording
from meet.processing import (
    is_keyframe_opted_out,
    purge_opted_out_audio_chunks,
    purge_opted_out_keyframes,
    purge_opted_out_transcript_segments,
)
from meet.protocol_text import (
    normalize_action_items_list,
    normalize_decisions_list,
    normalize_topics_list,
)
from meet.rag import invalidate_recording_rag_index, purge_recording_rag_chunks
from meet.settings import get_settings
from meet.storage import ObjectConflict, get_storage
from meet.templates import resolve_summary_template
from meet.validation import Provider, add_inviter_email

_LOGGER = logging.getLogger("meet")


class DomainCommandError(Exception):
    """Base error raised by recording & protocol domain commands."""

    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail


class DomainNotFoundError(DomainCommandError):
    """Requested resource does not exist or is not accessible to the principal."""


class DomainConflictError(DomainCommandError):
    """State or idempotency conflict prevented the command."""


class DomainExpiredError(DomainCommandError):
    """Recording or transcript retention window has expired."""


class DomainCapacityError(DomainCommandError):
    """System capacity limit prevents scheduling another recording."""


class DomainStorageError(DomainCommandError):
    """Object storage read or integrity verification failed."""


class DomainValidationError(DomainCommandError):
    """Input failed domain validation."""


@dataclass(frozen=True)
class SummaryPatch:
    """Partial or full update to a recording's structured protocol summary."""

    summary_text: Any = None
    has_summary_text: bool = False
    decisions: Any = None
    has_decisions: bool = False
    topics: Any = None
    has_topics: bool = False
    action_items: Any = None
    has_action_items: bool = False
    strict: bool = False

    @property
    def is_empty(self) -> bool:
        return not (
            self.has_summary_text or self.has_decisions or self.has_topics or self.has_action_items
        )


def _json_utc_timestamp(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def compute_recording_request_digest(
    *,
    meeting_url: str,
    provider: Provider,
    starts_at: datetime,
    ends_at: datetime,
    title: str | None = None,
    guest_name: str | None = None,
    language: str | None = None,
    template_id: str | None = None,
) -> str:
    """Compute canonical request digest preserving legacy Webex idempotency keys."""
    payload: dict[str, Any] = {
        "meeting_url": meeting_url,
        "starts_at": _json_utc_timestamp(starts_at),
        "ends_at": _json_utc_timestamp(ends_at),
    }
    # Webex requests retain their pre-provider digest, including old clients'
    # idempotency keys. Explicit and inferred providers have the same identity.
    if provider != "webex":
        payload["provider"] = provider
    if title is not None:
        payload["title"] = title
    if guest_name is not None:
        payload["guest_name"] = guest_name
    if language is not None:
        payload["language"] = language
    if template_id is not None:
        payload["template_id"] = template_id
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def schedule_recording_command(
    db: Session,
    principal: Principal,
    *,
    idempotency_key: str,
    meeting_url: str,
    provider: Provider,
    starts_at: datetime,
    ends_at: datetime,
    title: str | None = None,
    guest_name: str | None = None,
    language: str | None = None,
    template_id: str | None = None,
) -> Recording:
    """Idempotently schedule a recording with capacity, template, and RBAC checks."""
    starts_utc = starts_at.astimezone(UTC)
    ends_utc = ends_at.astimezone(UTC)
    digest = compute_recording_request_digest(
        meeting_url=meeting_url,
        provider=provider,
        starts_at=starts_utc,
        ends_at=ends_utc,
        title=title,
        guest_name=guest_name,
        language=language,
        template_id=template_id,
    )
    existing = db.scalar(select(Recording).where(Recording.idempotency_key == idempotency_key))
    if existing is not None:
        if existing.request_digest != digest or not can_access_recording(db, principal, existing):
            raise DomainConflictError("Idempotency key already has a different request")
        return existing

    if capacity_reached(db):
        raise DomainCapacityError("audio_capacity_limit")

    meta: dict[str, Any] = {}
    if principal.name and principal.name.strip():
        meta["owner_name"] = " ".join(principal.name.split())[:120]
    if language is not None:
        meta["asr_language"] = language
    if template_id is not None and template_id.strip():
        resolved_tpl = resolve_summary_template(db, template_id)
        if resolved_tpl is None:
            raise DomainNotFoundError("Summary template not found")
        meta["template_id"] = resolved_tpl.id
    meta = add_inviter_email(meta, principal.email)

    recording = Recording(
        idempotency_key=idempotency_key,
        request_digest=digest,
        meeting_url=meeting_url,
        provider=provider,
        starts_at=starts_utc,
        ends_at=ends_utc,
        title=title,
        guest_name=guest_name,
        owner_sub=principal.sub,
        owner_email=principal.email.lower() if principal.email else None,
        protocol_meta=meta,
    )
    db.add(recording)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        existing = db.scalar(select(Recording).where(Recording.idempotency_key == idempotency_key))
        if (
            existing is None
            or existing.request_digest != digest
            or not can_access_recording(db, principal, existing)
        ):
            raise DomainConflictError("Conflicting recording request") from None
        return existing
    return recording


def merge_protocol_summary(
    existing_raw: Any,
    patch: SummaryPatch,
    *,
    origin_utc: str | None,
    segments: list[dict[str, Any]],
    keyframes: list[dict[str, Any]],
) -> tuple[bool, dict[str, Any] | None]:
    """Normalize and merge protocol summary fields, preserving model and template metadata."""
    if patch.is_empty:
        return False, None

    cur = dict(existing_raw) if isinstance(existing_raw, dict) else {}
    summary_text = str(cur.get("summary") or "").strip()
    decisions = list(cur.get("decisions") or [])
    topics = list(cur.get("topics") or [])
    action_items = list(cur.get("action_items") or [])

    if patch.has_summary_text:
        summary_text = str(patch.summary_text or "").strip()
    if patch.has_decisions:
        decisions = normalize_decisions_list(
            patch.decisions,
            origin_utc=origin_utc,
            segments=segments,
            keyframes=keyframes,
            strict=patch.strict,
            prefer_timestamp=True,
        )
    if patch.has_topics:
        topics = normalize_topics_list(
            patch.topics,
            origin_utc=origin_utc,
            segments=segments,
            keyframes=keyframes,
            strict=patch.strict,
            prefer_timestamp=True,
        )
    if patch.has_action_items:
        action_items = normalize_action_items_list(
            patch.action_items,
            origin_utc=origin_utc,
            segments=segments,
            keyframes=keyframes,
            strict=patch.strict,
            prefer_timestamp=True,
        )

    if not (summary_text or decisions or topics or action_items):
        return True, None

    merged: dict[str, Any] = {
        "summary": summary_text,
        "decisions": decisions,
        "topics": topics,
        "action_items": action_items,
        "generated_at": datetime.now(UTC).isoformat(),
    }
    for preserved_key in ("model", "template_id", "template_name"):
        if cur.get(preserved_key):
            merged[preserved_key] = cur[preserved_key]
    return True, merged


def _apply_segment_edits(
    db: Session,
    recording: Recording,
    meta: dict[str, Any],
    segment_edits: Mapping[str, str],
) -> None:
    prior_turn_ends = {
        str(seg.get("segment_id") or seg.get("id") or ""): float(seg["end"])
        for seg in export_data(db, recording)["segments"]
    }
    cur_edits = dict(meta.get("segment_edits") or {})
    cur_bounds = dict(meta.get("segment_edit_bounds") or {})
    for k, v in segment_edits.items():
        key = str(k).strip()[:120]
        if not key:
            continue
        val = str(v).strip()[:10000]
        if val:
            cur_edits[key] = val
            if key in prior_turn_ends:
                cur_bounds[key] = prior_turn_ends[key]
        else:
            cur_edits.pop(key, None)
            cur_bounds.pop(key, None)
    meta["segment_edits"] = cur_edits
    meta["segment_edit_bounds"] = cur_bounds


def enforce_speaker_opt_out(
    db: Session,
    recording: Recording,
    opted_out_items: Sequence[str],
    *,
    replace: bool,
    attempts: Sequence[Attempt] | None = None,
    preserve_summary: bool = False,
) -> bool:
    """Enforce the 5-step speaker opt-out cascade across metadata, RAG, text, keyframes, and audio.

    Returns True when the opted-out speaker list changed.
    """
    meta = dict(recording.protocol_meta or {})
    if replace:
        cleaned: list[str] = []
        seen: set[str] = set()
        for item in opted_out_items[:64]:
            val = str(item).strip()[:200]
            if val and val.lower() not in seen:
                seen.add(val.lower())
                cleaned.append(val)
        changed = cleaned != list(meta.get("opted_out_speakers") or [])
        meta["opted_out_speakers"] = cleaned
        if cleaned and not preserve_summary:
            meta.pop("summary", None)
        invalidate_recording_rag_index(meta)
        recording.protocol_meta = meta
        purge_recording_rag_chunks(db, recording.id)
        if cleaned:
            attempt_list = list(attempts) if attempts is not None else None
            purge_opted_out_transcript_segments(db, recording, attempt_list)
            purge_opted_out_keyframes(db, recording, attempt_list)
            purge_opted_out_audio_chunks(db, recording, attempt_list)
        return changed

    cur_opted = list(meta.get("opted_out_speakers") or [])
    seen_opted = {str(x).strip().lower() for x in cur_opted if str(x).strip()}
    changed = False
    for item in opted_out_items:
        val = str(item).strip()[:200]
        if val and val.lower() not in seen_opted and len(cur_opted) < 64:
            seen_opted.add(val.lower())
            cur_opted.append(val)
            changed = True
    if changed:
        meta["opted_out_speakers"] = cur_opted
        if not preserve_summary:
            meta.pop("summary", None)
        recording.protocol_meta = meta
    attempt_list = list(attempts) if attempts is not None else None
    purge_opted_out_transcript_segments(db, recording, attempt_list)
    purge_opted_out_keyframes(db, recording, attempt_list)
    purge_opted_out_audio_chunks(db, recording, attempt_list)
    cur_meta = recording.protocol_meta if isinstance(recording.protocol_meta, dict) else {}
    had_rag_marker = "rag_indexed_model" in cur_meta
    if had_rag_marker:
        next_meta = dict(cur_meta)
        invalidate_recording_rag_index(next_meta)
        recording.protocol_meta = next_meta
    if changed or had_rag_marker or recording.processing == "completed":
        purge_recording_rag_chunks(db, recording.id)
    return changed


def update_protocol_command(
    db: Session,
    principal: Principal,
    recording_id: uuid.UUID,
    *,
    title: str | None = None,
    has_title: bool = False,
    language: str | None = None,
    has_language: bool = False,
    notes: str | None = None,
    has_notes: bool = False,
    blend_notes_in_summary: bool | None = None,
    template_id: str | None = None,
    has_template_id: bool = False,
    summary_patch: SummaryPatch | None = None,
    speaker_overrides: dict[str, str] | None = None,
    term_replacements: dict[str, str] | None = None,
    segment_edits: Mapping[str, str] | None = None,
    opted_out_speakers: Sequence[str] | None = None,
    always_invalidate_rag: bool = False,
) -> Recording:
    """Apply validated protocol metadata, summary, segment, and opt-out updates atomically."""
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None or not can_access_recording(db, principal, recording):
        raise DomainNotFoundError("Recording not found")
    if recording.metadata_deleted_at is not None or recording.transcript_deleted_at is not None:
        raise DomainExpiredError("Recording retention expired")

    resolved_template_id: str | None = None
    if has_template_id:
        if template_id and template_id.strip():
            resolved_tpl = resolve_summary_template(db, template_id)
            if resolved_tpl is None:
                raise DomainNotFoundError("Summary template not found")
            resolved_template_id = resolved_tpl.id
        else:
            resolved_template_id = ""

    meta = dict(recording.protocol_meta or {})
    try:
        meta = apply_protocol_metadata_fields(
            recording,
            meta,
            title=title,
            has_title=has_title,
            language=language,
            has_language=has_language,
            notes=notes,
            has_notes=has_notes,
            blend_notes_in_summary=blend_notes_in_summary,
            template_id=resolved_template_id,
            has_template_id=has_template_id,
            speaker_overrides=speaker_overrides,
            term_replacements=term_replacements,
        )
        touched_summary = False
        if summary_patch is not None and not summary_patch.is_empty:
            current_export = export_data(db, recording)
            touched_summary, merged_summary = merge_protocol_summary(
                meta.get("summary"),
                summary_patch,
                origin_utc=current_export.get("time_origin_utc"),
                segments=current_export.get("segments") or [],
                keyframes=current_export.get("keyframes") or [],
            )
            if touched_summary:
                if merged_summary is not None:
                    meta["summary"] = merged_summary
                else:
                    meta.pop("summary", None)
    except ValueError as exc:
        raise DomainValidationError(str(exc)) from None

    if segment_edits is not None:
        _apply_segment_edits(db, recording, meta, segment_edits)

    recording.protocol_meta = meta
    if opted_out_speakers is not None:
        enforce_speaker_opt_out(
            db,
            recording,
            opted_out_speakers,
            replace=True,
            preserve_summary=summary_patch is not None and not summary_patch.is_empty,
        )
    elif always_invalidate_rag or any(
        (
            has_title,
            has_notes,
            touched_summary,
            speaker_overrides is not None,
            term_replacements is not None,
            segment_edits is not None,
        )
    ):
        invalidate_recording_rag_index(meta)
        recording.protocol_meta = meta

    db.commit()
    return recording


def load_verified_keyframe(
    db: Session,
    recording: Recording,
    keyframe_id: uuid.UUID,
) -> tuple[RecordingKeyframe, bytes]:
    """Read a keyframe PNG after verifying retention, opt-out, and SHA-256 integrity."""
    if recording.transcript_deleted_at is not None or recording.metadata_deleted_at is not None:
        raise DomainExpiredError("Transcript retention expired")
    kf = db.get(RecordingKeyframe, keyframe_id)
    if (
        kf is None
        or kf.recording_id != recording.id
        or kf.deleted_at is not None
        or not kf.object_key
        or is_keyframe_opted_out(db, recording, kf)
    ):
        raise DomainNotFoundError("Keyframe not found")
    try:
        png_bytes = get_storage().read(kf.object_key)
    except ClientError as exc:
        code = str(exc.response.get("Error", {}).get("Code") or "")
        if code in ("NoSuchKey", "404"):
            raise DomainNotFoundError("Keyframe not found") from None
        raise DomainStorageError("Storage read failed") from None
    except ObjectConflict:
        raise DomainStorageError("Invalid keyframe object integrity") from None
    if hashlib.sha256(png_bytes).hexdigest() != kf.sha256:
        raise DomainStorageError("Invalid keyframe object integrity")
    return kf, png_bytes


def has_sending_delivery(db: Session, recording_id: uuid.UUID) -> bool:
    """Lock the recording's delivery row and report whether any SMTP send is in flight."""
    delivery = db.scalar(
        select(Delivery).where(Delivery.recording_id == recording_id).with_for_update()
    )
    if delivery is None:
        return False
    if delivery.status == "sending":
        return True
    sending_child = db.scalar(
        select(DeliveryRecipient.id)
        .where(
            DeliveryRecipient.recording_id == recording_id,
            DeliveryRecipient.status == "sending",
        )
        .limit(1)
    )
    return sending_child is not None


def delete_recording_command(
    db: Session,
    principal: Principal,
    recording_id: uuid.UUID,
) -> None:
    """Delete a recording, its S3 objects, RAG chunks, audio/text cascade, and calendar links."""
    rec_peek = db.get(Recording, recording_id)
    if rec_peek is None or not can_access_recording(db, principal, rec_peek):
        raise DomainNotFoundError("Recording not found")
    synced_for_rec = db.scalars(
        select(CalendarSyncedEvent)
        .where(CalendarSyncedEvent.recording_id == recording_id)
        .order_by(CalendarSyncedEvent.id.asc())
        .with_for_update()
    ).all()
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None:
        raise DomainNotFoundError("Recording not found")
    if recording.participation in ("starting", "joining", "waiting_admission", "capturing"):
        raise DomainConflictError("Stop active recording before deleting")
    if has_sending_delivery(db, recording.id):
        raise DomainConflictError("Protocol email delivery is currently in progress")

    if get_settings().s3_access_key or recording.audio_deleted_at is None:
        try:
            get_storage().delete_recording(recording.id)
        except Exception as exc:
            _LOGGER.warning(
                "delete_recording_audio_failed id=%s type=%s", recording.id, type(exc).__name__
            )
        try:
            get_storage().delete_recording_keyframes(recording.id)
        except Exception as exc:
            _LOGGER.warning(
                "delete_recording_keyframes_failed id=%s type=%s",
                recording.id,
                type(exc).__name__,
            )

    db.execute(delete(ProtocolChunk).where(ProtocolChunk.recording_id == recording.id))
    db.execute(delete(RecordingKeyframe).where(RecordingKeyframe.recording_id == recording.id))
    attempt_ids = db.scalars(select(Attempt.id).where(Attempt.recording_id == recording.id)).all()
    if attempt_ids:
        stream_ids = db.scalars(
            select(AudioStream.id).where(AudioStream.attempt_id.in_(attempt_ids))
        ).all()
        if stream_ids:
            job_ids = select(AsrJob.id).where(AsrJob.stream_id.in_(stream_ids))
            db.execute(delete(TranscriptSegment).where(TranscriptSegment.id.in_(job_ids)))
            db.execute(delete(AsrJob).where(AsrJob.stream_id.in_(stream_ids)))
            db.execute(delete(AudioControl).where(AudioControl.stream_id.in_(stream_ids)))
            db.execute(delete(AudioChunk).where(AudioChunk.stream_id.in_(stream_ids)))
            db.execute(delete(AudioStream).where(AudioStream.id.in_(stream_ids)))
        db.execute(delete(Attempt).where(Attempt.id.in_(attempt_ids)))
    db.execute(delete(Delivery).where(Delivery.recording_id == recording.id))
    for sev in synced_for_rec:
        sev.recording_id = None
        sev.user_override = False
        sev.auto_record = False
    cal_id = recording.calendar_entry_id
    db.delete(recording)
    db.flush()
    if cal_id is not None:
        entry = db.get(CalendarEntry, cal_id)
        if entry is not None and not entry.recurrence_anchor:
            other = db.scalar(
                select(Recording.id).where(Recording.calendar_entry_id == cal_id).limit(1)
            )
            if other is None:
                entry.status = "cancelled"
    db.commit()
