"""Worker attempt lifecycle, bootstrap, telemetry status, keyframe upload, and audio ingest."""

import asyncio
import base64
import hashlib
import json
import logging
import re
import secrets
import struct
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

import httpx
from fastapi import (
    APIRouter,
    Header,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import JSONResponse
from pydantic import (
    AwareDatetime,
    BaseModel,
    Field,
    ValidationError,
    model_serializer,
    model_validator,
)
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from wortlaut.exports import export_data
from wortlaut.ingest import (
    MAX_KEYFRAME_BYTES,
    KeyframeIngestMetadata,
    accept_chunk,
    accept_control,
    ingest_keyframe,
    verify_owner,
)
from wortlaut.languages import effective_recording_language
from wortlaut.mail import FAILURE_REASONS
from wortlaut.models import (
    AsrJob,
    Attempt,
    AudioStream,
    CalendarEntry,
    CalendarSyncedEvent,
    Recording,
    TranscriptSegment,
)
from wortlaut.processing import (
    purge_opted_out_audio_chunks,
    purge_opted_out_keyframes,
    purge_opted_out_transcript_segments,
)
from wortlaut.rag import invalidate_recording_rag_index, purge_recording_rag_chunks
from wortlaut.routes.deps import Db, bearer_value, current_engine
from wortlaut.settings import get_settings
from wortlaut.telemetry import record_worker_status_telemetry
from wortlaut.webex import WebexUnavailable

router = APIRouter()


class ClaimRequest(BaseModel):
    worker_id: str = Field(min_length=1, max_length=128)


class RtpSourceEvidence(BaseModel):
    source: int = Field(ge=0, le=2**32 - 1)
    timestamp: float = Field(ge=0, allow_inf_nan=False)
    rtp_timestamp: int = Field(ge=0, le=2**32 - 1)


class EncodedFrameEvidence(BaseModel):
    # Native frame/receive/capture clocks are evidence, not meeting sample time.
    timestamp: float = Field(allow_inf_nan=False)
    rtp_timestamp: int | None = Field(default=None, ge=0, le=2**32 - 1)
    synchronization_source: int | None = Field(default=None, ge=0, le=2**32 - 1)
    contributing_sources: list[Annotated[int, Field(ge=0, le=2**32 - 1)]] = Field(
        default_factory=list, max_length=64
    )
    payload_type: int | None = Field(default=None, ge=0, le=127)
    receive_time: float | None = Field(default=None, allow_inf_nan=False)
    capture_time: float | None = Field(default=None, allow_inf_nan=False)
    mime_type: str | None = Field(default=None, max_length=128)


class EncodedTransformEvidence(BaseModel):
    state: Literal[
        "unsupported",
        "failed",
        "waiting_frames",
        "observing",
        "metadata_unavailable",
        "provider_transform",
        "provider_reserved",
        "replaced",
        "stopped",
    ]
    frame_count: int = Field(ge=0)
    last_frame: EncodedFrameEvidence | None = None


class InboundAudioStatsEvidence(BaseModel):
    """Cumulative WebRTC receive counters of one audio receiver (getStats)."""

    packets_received: int = Field(default=0, ge=0)
    bytes_received: int = Field(default=0, ge=0)
    packets_lost: int = Field(default=0, ge=0)
    jitter_buffer_emitted_count: int = Field(default=0, ge=0)
    total_samples_received: int = Field(default=0, ge=0)
    concealed_samples: int = Field(default=0, ge=0)
    silent_concealed_samples: int = Field(default=0, ge=0)
    total_audio_energy: float = Field(default=0.0, ge=0.0)
    audio_level: float | None = Field(default=None, ge=0.0, le=1.0)
    last_packet_ms_ago: int | None = Field(default=None, ge=0)
    codec: str | None = Field(default=None, max_length=64)


class PeerConnectionEvidence(BaseModel):
    connection_state: str = Field(default="unknown", max_length=32)
    ice_connection_state: str = Field(default="unknown", max_length=32)
    dtls_state: str | None = Field(default=None, max_length=32)
    selected_pair_state: str | None = Field(default=None, max_length=32)
    selected_pair_bytes_received: int | None = Field(default=None, ge=0)
    in_frame: bool = False
    audio_receivers: int = Field(default=0, ge=0)
    inbound_audio_packets: int = Field(default=0, ge=0)


class AudioElementEvidence(BaseModel):
    meet_total: int = Field(default=0, ge=0)
    meet_playing: int = Field(default=0, ge=0)
    meet_muted: int = Field(default=0, ge=0)
    # Live audio tracks Meet plays that no captured peer connection receives.
    meet_foreign_tracks: int = Field(default=0, ge=0)
    keepalive_total: int = Field(default=0, ge=0)
    keepalive_playing: int = Field(default=0, ge=0)


class MediaEvidence(BaseModel):
    """Last pre-stop snapshot of the worker's WebRTC and playout state."""

    peer_connections: list[PeerConnectionEvidence] = Field(default_factory=list, max_length=16)
    audio_elements: AudioElementEvidence = Field(default_factory=AudioElementEvidence)
    frames: int = Field(default=0, ge=0)
    stats_age_ms: int | None = Field(default=None, ge=0)


class ReceiverEvidence(BaseModel):
    provider_source_id: str = Field(max_length=256)
    source_kind: Literal["speaker", "share_audio", "unknown"]
    capture_path: Literal["rtc_receiver", "sdk_stream"]
    track_id: str | None = Field(default=None, max_length=256)
    csi: int | None = Field(default=None, ge=0, le=2**32 - 1)
    signaled_participant_id: str | None = Field(default=None, max_length=256)
    participant_name: str | None = Field(default=None, max_length=200)
    source_state: str | None = Field(default=None, max_length=64)
    ssrc: list[RtpSourceEvidence] = Field(default_factory=list, max_length=64)
    csrc: list[RtpSourceEvidence] = Field(default_factory=list, max_length=64)
    encoded_transform: EncodedTransformEvidence | None = None
    rtp_stats: InboundAudioStatsEvidence | None = None

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if data.get("participant_name") is None:
            data.pop("participant_name", None)
        if data.get("rtp_stats") is None:
            data.pop("rtp_stats", None)
        return data


class ParticipantSourceEvidence(BaseModel):
    participant_id: str = Field(min_length=1, max_length=256)
    participant_name: str | None = Field(default=None, max_length=200)
    audio_csis: list[Annotated[int, Field(ge=0, le=2**32 - 1)]] = Field(max_length=64)
    share_audio_csis: list[Annotated[int, Field(ge=0, le=2**32 - 1)]] = Field(max_length=64)

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if data.get("participant_name") is None:
            data.pop("participant_name", None)
        return data


class PauseWindowEvidence(BaseModel):
    started_at: AwareDatetime
    ended_at: AwareDatetime | None = None
    by: str | None = Field(default=None, max_length=200)

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if data.get("by") is None:
            data.pop("by", None)
        return data


class OptedOutWindowEvidence(BaseModel):
    started_at: AwareDatetime
    ended_at: AwareDatetime | None = None


class ParticipantEvidence(BaseModel):
    available: bool = False
    total: int = Field(default=0, ge=0)
    truncated: bool = False
    dom_participants: int | None = Field(default=None, ge=0)
    sources: list[ParticipantSourceEvidence] = Field(default_factory=list, max_length=256)
    opted_out: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(
        default_factory=list, max_length=64
    )
    paused: bool = False
    pause_windows: list[PauseWindowEvidence] = Field(default_factory=list, max_length=64)
    opted_out_windows: list[OptedOutWindowEvidence] = Field(default_factory=list, max_length=128)

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if data.get("dom_participants") is None:
            data.pop("dom_participants", None)
        if not data.get("opted_out"):
            data.pop("opted_out", None)
        if not data.get("paused"):
            data.pop("paused", None)
        if not data.get("pause_windows"):
            data.pop("pause_windows", None)
        if not data.get("opted_out_windows"):
            data.pop("opted_out_windows", None)
        return data


class ClockInterruption(BaseModel):
    reason: Literal["suspended", "interrupted"]
    observed_start_utc: AwareDatetime
    observed_end_utc: AwareDatetime | None = None

    @model_validator(mode="after")
    def ordered(self):
        if self.observed_end_utc and self.observed_end_utc < self.observed_start_utc:
            raise ValueError("Interruption end precedes start")
        return self


class AudioClockEvidence(BaseModel):
    state: Literal["unknown", "running", "suspended", "interrupted", "closed"] = "unknown"
    total_interruptions: int = Field(default=0, ge=0)
    interruptions: list[ClockInterruption] = Field(default_factory=list, max_length=64)

    @model_validator(mode="after")
    def consistent(self):
        if len(self.interruptions) > self.total_interruptions:
            raise ValueError("Interruption count contradicts intervals")
        return self


class DataChannelEvidence(BaseModel):
    label: str = Field(default="", max_length=128)
    ready_state: str = Field(default="unknown", max_length=32)
    text_frames: int = Field(default=0, ge=0)
    binary_frames: int = Field(default=0, ge=0)
    json_frames: int = Field(default=0, ge=0)
    json_keys: list[Annotated[str, Field(min_length=1, max_length=64)]] = Field(
        default_factory=list, max_length=32
    )
    wire_formats: list[Annotated[str, Field(min_length=1, max_length=32)]] = Field(
        default_factory=list, max_length=16
    )
    protobuf_fields: list[Annotated[str, Field(min_length=1, max_length=32)]] = Field(
        default_factory=list, max_length=32
    )


class SdpEvidence(BaseModel):
    descriptions: int = Field(default=0, ge=0)
    audio_sections: int = Field(default=0, ge=0)
    video_sections: int = Field(default=0, ge=0)
    ssrc_count: int = Field(default=0, ge=0)
    cname_count: int = Field(default=0, ge=0)
    msid_count: int = Field(default=0, ge=0)


class KeyframeAttemptTelemetry(BaseModel):
    capability: Literal["disabled", "unsupported", "unverified", "active"] = "unverified"
    active_share: bool = False
    evaluated_ticks: int = Field(default=0, ge=0)
    emitted: int = Field(default=0, ge=0)
    uploaded: int = Field(default=0, ge=0)
    dropped_unverified: int = Field(default=0, ge=0)
    dropped_opted_out: int = Field(default=0, ge=0)
    dropped_queue_full: int = Field(default=0, ge=0)


class WorkerStatus(BaseModel):
    participation: Literal["joining", "waiting_admission", "capturing", "ended"]
    capability: Literal["unverified", "capability_unsupported", "verified"] = "unverified"
    reason: str = Field(default="", max_length=64, pattern=r"^[a-z0-9_]*$")
    streams: int = Field(default=0, ge=0, le=64)
    configured_speaker_slots: int | None = Field(default=None, ge=0, le=64)
    configured_share_slots: int | None = Field(default=None, ge=0, le=64)
    audio_samples: int = Field(default=0, ge=0)
    active_audio_samples: int = Field(default=0, ge=0)
    drained: bool | None = None
    receiver_sources: list[ReceiverEvidence] = Field(default_factory=list, max_length=64)
    participant_sources: ParticipantEvidence = Field(default_factory=ParticipantEvidence)
    data_channels: list[DataChannelEvidence] = Field(default_factory=list, max_length=32)
    sdp: SdpEvidence = Field(default_factory=SdpEvidence)
    audio_clock: AudioClockEvidence = Field(default_factory=AudioClockEvidence)
    keyframes: KeyframeAttemptTelemetry | None = None
    media: MediaEvidence | None = None

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if data.get("media") is None:
            data.pop("media", None)
        return data


def authenticated_attempt(
    attempt_id: uuid.UUID, db: Session, authorization: str | None, *, allow_ended: bool = False
) -> Attempt:
    token = bearer_value(authorization)
    attempt = db.get(Attempt, attempt_id)
    digest = hashlib.sha256(token.encode()).hexdigest()
    if (
        attempt is None
        or not secrets.compare_digest(attempt.credential_hash, digest)
        or attempt.credential_expires_at <= datetime.now(UTC)
        or (attempt.ended_at is not None and not allow_ended)
    ):
        raise HTTPException(401, "Invalid or expired attempt credential")
    return attempt


@router.post("/v1/attempts/{attempt_id}/claim")
def claim(
    attempt_id: uuid.UUID,
    body: ClaimRequest,
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    attempt = authenticated_attempt(attempt_id, db, authorization)
    recording = db.scalar(
        select(Recording).where(Recording.id == attempt.recording_id).with_for_update()
    )
    if recording is None:
        raise HTTPException(404, "Recording not found")
    db.refresh(attempt)
    if (
        recording.active_attempt_id != attempt.id
        or recording.participation in ("unknown", "ended")
        or recording.audio_closed_at is not None
        or recording.cancelled_at is not None
        or (recording.calendar_conflict and attempt.worker_id is None)
        or attempt.ended_at is not None
        or (attempt.worker_id is not None and attempt.worker_id != body.worker_id)
    ):
        raise HTTPException(409, "Occurrence is unavailable or owned by another worker")
    if attempt.worker_id is None:
        attempt.worker_id = body.worker_id
        recording.participation = "joining"
    db.commit()
    return {"claimed": True}


def _humanize_inviter_name(raw: str | None) -> str | None:
    if not raw:
        return None
    clean = " ".join(str(raw).strip().split())
    if not clean:
        return None
    if "@" not in clean and (" " in clean or any(c.isupper() for c in clean)):
        return clean
    local = clean.split("@", 1)[0].strip()
    tokens = [t for t in re.split(r"[._+]+", local) if t]
    if not tokens:
        return local or clean
    return " ".join(
        "-".join(seg.capitalize() for seg in tok.split("-") if seg) or tok.capitalize()
        for tok in tokens
    )


def _recording_inviter(db: Session, recording: Recording) -> str | None:
    if recording.owner_email:
        return recording.owner_email
    if recording.calendar_entry_id:
        entry = db.get(CalendarEntry, recording.calendar_entry_id)
        if entry and entry.organizer:
            return entry.organizer
    synced = db.scalar(
        select(CalendarSyncedEvent).where(CalendarSyncedEvent.recording_id == recording.id).limit(1)
    )
    if synced and (synced.owner_email or synced.organizer_email):
        return synced.owner_email or synced.organizer_email
    return None


def _recording_inviter_name(db: Session, recording: Recording) -> str | None:
    meta = recording.protocol_meta if isinstance(recording.protocol_meta, dict) else {}
    owner_name = meta.get("owner_name")
    if isinstance(owner_name, str) and owner_name.strip():
        human = _humanize_inviter_name(owner_name)
        if human:
            return human
    if recording.calendar_entry_id:
        entry = db.get(CalendarEntry, recording.calendar_entry_id)
        if entry:
            if entry.original:
                try:
                    from icalendar import Calendar

                    ev = Calendar.from_ical(entry.original).walk("VEVENT")[0]
                    org_prop = ev.get("ORGANIZER")
                    cn = org_prop.params.get("CN") if org_prop is not None else None
                    if cn:
                        human_cn = _humanize_inviter_name(str(cn))
                        if human_cn:
                            return human_cn
                except Exception as exc:
                    logging.getLogger("wortlaut").debug(
                        "parse_calendar_organizer_cn_failed type=%s", type(exc).__name__
                    )
            if entry.organizer:
                return _humanize_inviter_name(entry.organizer)
    inviter = _recording_inviter(db, recording)
    return _humanize_inviter_name(inviter)


def sanitize_teams_display_name(name: str) -> str:
    """Sanitize display name for Microsoft Teams pre-join validation.

    Teams rejects parentheses and most punctuation in guest names, allowing only
    letters, digits, spaces, and `- ' . _ @`. Convert `Base (Inviter)` cleanly
    to `Base - Inviter` so the Join button is never left disabled.
    """
    raw = (name or "").strip()
    if not raw:
        return "wortlaut"
    cleaned = re.sub(r"\s*\(\s*", " - ", raw)
    cleaned = cleaned.replace(")", " ")
    cleaned = re.sub(r"[^\w\s'._@-]", " ", cleaned, flags=re.UNICODE)
    cleaned = re.sub(r"\s*-\s*-\s*", " - ", cleaned)
    cleaned = " ".join(cleaned.split()).strip(" -")
    return cleaned[:60].rstrip(" -") or "wortlaut"


def recording_display_name(db: Session, recording: Recording, settings=None) -> str:
    settings = settings or get_settings()
    base = (recording.guest_name or settings.assistant_name or "wortlaut").strip() or "wortlaut"
    inviter_name = _recording_inviter_name(db, recording)
    if not inviter_name:
        return base
    if inviter_name.lower() in base.lower() or "(" in base:
        return base
    combined = f"{base} ({inviter_name})"
    if len(combined) <= 60:
        return combined
    max_inviter = max(1, 60 - len(base) - 3)
    return f"{base} ({inviter_name[:max_inviter].rstrip()})"


def build_chat_intro(
    display_name: str,
    inviter: str | None,
    _recording: Recording | None,
    settings,
) -> str | None:
    if not settings.enable_chat_intro:
        return None
    from wortlaut.settings import get_public_base_url

    base_url = get_public_base_url(settings)
    privacy_url = settings.privacy_url or f"{base_url}/privacy"
    bot_label = display_name.strip() or "wortlaut"
    keyframes_on = bool(getattr(settings, "enable_keyframes", True))
    if getattr(settings, "default_locale", "de") == "en":
        who_en = (inviter.strip() if inviter and inviter.strip() else "a participant")[:48]
        if keyframes_on:
            return (
                f"{bot_label} ({who_en}) transcribes this call (+ slide snapshots, no cameras). "
                f'Chat: "no" / "opt out" | #pause / #resume. '
                f"Info: {privacy_url}?lang=en"
            )
        return (
            f"{bot_label} ({who_en}) transcribes this call. "
            f'Chat: "no" / "opt out" | #pause / #resume. '
            f"Info: {privacy_url}?lang=en"
        )
    who = (inviter.strip() if inviter and inviter.strip() else "einem Teilnehmenden")[:48]
    if keyframes_on:
        return (
            f"{bot_label} ({who}) protokolliert (+ Folien-Standbilder, keine Kameras). "
            f'Chat: "no" / "opt out" | #pause / #resume. '
            f"Info: {privacy_url}"
        )
    return (
        f"{bot_label} ({who}) protokolliert dieses Meeting. "
        f'Chat: "no" / "opt out" | #pause / #resume. '
        f"Info: {privacy_url}"
    )


@router.get("/v1/attempts/{attempt_id}/bootstrap")
def bootstrap(
    attempt_id: uuid.UUID,
    db: Db,
    response: Response,
    x_worker_id: Annotated[str, Header()],
    authorization: Annotated[str | None, Header()] = None,
):
    attempt = authenticated_attempt(attempt_id, db, authorization)
    recording = db.get(Recording, attempt.recording_id)
    if (
        recording is None
        or recording.active_attempt_id != attempt.id
        or recording.participation in ("unknown", "ended")
        or recording.audio_closed_at is not None
        or recording.cancelled_at is not None
        or attempt.worker_id != x_worker_id
    ):
        raise HTTPException(409, "Claim this occurrence before bootstrap")
    settings = get_settings()
    response.headers["Cache-Control"] = "no-store"
    display_name = recording_display_name(db, recording, settings)
    inviter = _recording_inviter(db, recording)
    inviter_name = _recording_inviter_name(db, recording)
    chat_intro = build_chat_intro(display_name, inviter, recording, settings)
    common = {
        "provider": recording.provider,
        "meeting_id": str(recording.id),
        "attempt_id": str(attempt.id),
        "meeting_url": recording.meeting_url,
        "deadline": min(recording.ends_at, attempt.credential_expires_at - timedelta(seconds=30)),
        "lobby_timeout_seconds": settings.lobby_timeout_seconds,
        "empty_room_timeout_seconds": settings.empty_room_timeout_seconds,
        "invited_by": inviter,
        "invited_by_name": inviter_name,
        "meeting_title": recording.title,
        "default_locale": settings.default_locale,
        "asr_language": effective_recording_language(recording, settings),
        "enable_keyframes": settings.enable_keyframes,
        "chat_intro": chat_intro,
    }
    if recording.provider == "google_meet":
        if not settings.enable_google_meet:
            raise HTTPException(503, "google_meet_not_configured")
        return {
            **common,
            "meet": {
                "display_name": display_name,
                "locale": settings.meet_locale,
                "auth_mode": "account" if settings.meet_storage_state_secret else "guest",
            },
        }
    if recording.provider == "teams":
        if not settings.enable_teams:
            raise HTTPException(503, "teams_not_configured")
        return {
            **common,
            "teams": {
                "display_name": sanitize_teams_display_name(display_name),
                "locale": settings.teams_locale,
            },
        }
    if recording.provider == "zoom":
        if not settings.enable_zoom:
            raise HTTPException(503, "zoom_not_configured")
        return {
            **common,
            "zoom": {
                "display_name": display_name,
                "locale": settings.zoom_locale,
                "auth_mode": "account" if settings.zoom_storage_state_secret else "guest",
            },
        }
    if settings.enable_webex_browser and not settings.webex_service_token:
        return {**common, "webex_browser": {"display_name": display_name}}
    issued_request_started = datetime.now(UTC)
    try:
        import wortlaut.app as _app

        guest = _app.guest_token(
            settings.webex_service_token.get_secret_value()
            if settings.webex_service_token
            else None,
            f"wortlaut:{recording.id}",
            display_name,
        )
        guest_deadline = issued_request_started + timedelta(seconds=guest["expires_in"] - 30)
        if guest_deadline <= datetime.now(UTC):
            raise WebexUnavailable("Webex guest lifetime is too short for safe participation")
    except (WebexUnavailable, httpx.HTTPError) as error:
        detail = str(error) if isinstance(error, WebexUnavailable) else "Webex request unavailable"
        raise HTTPException(503, detail) from None
    return {
        **common,
        "sdk_page_url": settings.sdk_page_url,
        "guest_expires_at": issued_request_started + timedelta(seconds=guest["expires_in"]),
        "guest": guest,
    }


def _apply_worker_opt_outs(
    db: Session, recording: Recording, attempt: Attempt, opted_out_items: list[str]
) -> None:
    meta = dict(recording.protocol_meta or {})
    cur_opted = list(meta.get("opted_out_speakers") or [])
    seen_opted = {str(x).strip().lower() for x in cur_opted if str(x).strip()}
    changed_opted = False
    for item in opted_out_items:
        val = str(item).strip()[:200]
        if val and val.lower() not in seen_opted and len(cur_opted) < 64:
            seen_opted.add(val.lower())
            cur_opted.append(val)
            changed_opted = True
    if changed_opted:
        meta["opted_out_speakers"] = cur_opted
        meta.pop("summary", None)
        recording.protocol_meta = meta
    purge_opted_out_transcript_segments(db, recording, [attempt])
    purge_opted_out_keyframes(db, recording, [attempt])
    purge_opted_out_audio_chunks(db, recording, [attempt])
    cur_meta = recording.protocol_meta if isinstance(recording.protocol_meta, dict) else {}
    had_rag_marker = "rag_indexed_model" in cur_meta
    if had_rag_marker:
        next_meta = dict(cur_meta)
        invalidate_recording_rag_index(next_meta)
        recording.protocol_meta = next_meta
    if changed_opted or had_rag_marker or recording.processing == "completed":
        purge_recording_rag_chunks(db, recording.id)


def _maybe_extend_recording_overtime(
    recording: Recording,
    attempt: Attempt,
    body: WorkerStatus,
    *,
    prev_active_samples: int,
    prev_audio_samples: int,
    now: datetime,
    settings,
) -> None:
    if not (
        body.participation == "capturing"
        and recording.cancelled_at is None
        and recording.audio_closed_at is None
        and settings.max_overtime_seconds > 0
        and settings.bootstrap_lifetime_seconds == 0
        and now >= recording.ends_at - timedelta(minutes=2)
    ):
        return
    dom_count = body.participant_sources.dom_participants
    is_sdk_worker = body.configured_speaker_slots is not None
    has_live_participants = (
        dom_count >= 1
        if dom_count is not None
        else (is_sdk_worker and body.participant_sources.total >= 2)
    )
    speech_advancing = body.streams > 0 and (
        body.active_audio_samples > prev_active_samples
        or (is_sdk_worker and body.audio_samples > prev_audio_samples)
    )
    active_share = bool(body.keyframes and body.keyframes.active_share)
    if not (speech_advancing or has_live_participants or active_share):
        return
    meta = dict(recording.protocol_meta or {})
    raw_sched = meta.get("scheduled_ends_at")
    scheduled_ends_at = (
        datetime.fromisoformat(raw_sched).astimezone(UTC)
        if isinstance(raw_sched, str) and raw_sched
        else recording.ends_at
    )
    hard_cap = scheduled_ends_at + timedelta(seconds=settings.max_overtime_seconds)
    if recording.ends_at >= hard_cap:
        return
    next_ends_at = min(hard_cap, max(recording.ends_at, now) + timedelta(minutes=15))
    if next_ends_at <= recording.ends_at:
        return
    if "scheduled_ends_at" not in meta:
        meta["scheduled_ends_at"] = scheduled_ends_at.isoformat()
        recording.protocol_meta = meta
    recording.ends_at = next_ends_at
    attempt.credential_expires_at = max(
        attempt.credential_expires_at,
        recording.ends_at + timedelta(minutes=2),
    )


def _build_live_transcript_tail(db: Session, recording: Recording, settings) -> list[dict]:
    has_any_segment = db.scalar(
        select(TranscriptSegment.id)
        .join(AsrJob, AsrJob.id == TranscriptSegment.id)
        .join(AudioStream, AudioStream.id == AsrJob.stream_id)
        .join(Attempt, Attempt.id == AudioStream.attempt_id)
        .where(Attempt.recording_id == recording.id)
        .limit(1)
    )
    if has_any_segment is None:
        return []
    is_en = settings.default_locale == "en"
    exported = export_data(db, recording, tail_segments_limit=48)
    live_transcript: list[dict] = []
    last_spk_key: tuple[str, str] | None = None
    for seg in exported["segments"][-24:]:
        if seg.get("attribution_unknown") and seg.get("source_kind") != "share_audio":
            continue
        text_val = " ".join(str(seg.get("text") or "").split())
        if not text_val:
            continue
        if seg.get("source_kind") == "share_audio":
            spk = "Screen Share" if is_en else "Freigabe-Audio"
            spk_identity = "share_audio"
        else:
            clean_name = " ".join(str(seg.get("participant_name") or "").split())
            spk = (clean_name if clean_name else ("Participant" if is_en else "Teilnehmer"))[:80]
            spk_identity = str(seg.get("participant_id") or seg["speaker_id"])
        cur_key = (spk_identity, spk)
        if (
            live_transcript
            and last_spk_key == cur_key
            and len(live_transcript[-1]["text"]) + 1 + len(text_val) <= 420
        ):
            live_transcript[-1]["text"] = f"{live_transcript[-1]['text']} {text_val}"
        else:
            live_transcript.append(
                {
                    "speaker": spk,
                    "text": text_val[:420],
                    "start": round(float(seg["start"]), 2),
                }
            )
            last_spk_key = cur_key
    return live_transcript[-8:]


@router.post("/v1/attempts/{attempt_id}/status")
def worker_status(
    attempt_id: uuid.UUID,
    body: WorkerStatus,
    db: Db,
    x_worker_id: Annotated[str, Header()],
    authorization: Annotated[str | None, Header()] = None,
):
    attempt = authenticated_attempt(attempt_id, db, authorization, allow_ended=True)
    recording = db.scalar(
        select(Recording).where(Recording.id == attempt.recording_id).with_for_update()
    )
    if recording is None:
        raise HTTPException(404, "Recording not found")
    db.refresh(attempt)
    if recording.active_attempt_id != attempt.id or attempt.worker_id != x_worker_id:
        raise HTTPException(409, "Worker does not own this occurrence")
    if recording.participation == "ended" or attempt.ended_at is not None:
        if (
            body.participation == "ended"
            and attempt.ended_at is not None
            and attempt.end_reason == (body.reason or "normal")
            # Workers already running across an upgrade can replay a final report
            # stored before the drain/clock fields existed.
            and {
                "drained": None,
                "audio_clock": AudioClockEvidence().model_dump(),
                "data_channels": [],
                "active_audio_samples": 0,
                "sdp": SdpEvidence().model_dump(),
                "keyframes": None,
                **{k: v for k, v in attempt.diagnostics.items() if k != "speech_active"},
            }
            == body.model_dump(mode="json", exclude={"participation"})
        ):
            return {"accepted": True}
        raise HTTPException(409, "Attempt has already ended")
    now = datetime.now(UTC)
    prev_diag = attempt.diagnostics if isinstance(attempt.diagnostics, dict) else {}
    prev_active_samples = int(prev_diag.get("active_audio_samples") or 0)
    prev_audio_samples = int(prev_diag.get("audio_samples") or 0)
    attempt.last_heartbeat_at = now
    # Status is evidence about the current worker, not a provider acceptance test.
    diag_dump = body.model_dump(mode="json", exclude={"participation"})
    if body.participation == "capturing":
        diag_dump["speech_active"] = bool(
            not body.participant_sources.paused
            and int(diag_dump.get("active_audio_samples") or 0) > prev_active_samples
        )
    attempt.diagnostics = diag_dump
    if body.participant_sources.opted_out:
        _apply_worker_opt_outs(db, recording, attempt, body.participant_sources.opted_out)
    recording.participation = body.participation
    settings = get_settings()
    _maybe_extend_recording_overtime(
        recording,
        attempt,
        body,
        prev_active_samples=prev_active_samples,
        prev_audio_samples=prev_audio_samples,
        now=now,
        settings=settings,
    )
    if body.participation == "ended":
        attempt.ended_at = now
        attempt.end_reason = body.reason or "normal"
        recording.participation_reason = attempt.end_reason
        if (
            attempt.end_reason in FAILURE_REASONS
            and body.audio_samples == 0
            and recording.processing == "pending"
            and not db.scalar(
                select(AudioStream.id)
                .join(Attempt, Attempt.id == AudioStream.attempt_id)
                .where(Attempt.recording_id == recording.id)
                .limit(1)
            )
        ):
            recording.processing = "completed"
            recording.processing_finished_at = attempt.ended_at
    elif not recording.cancelled_at:
        recording.participation_reason = body.reason or None
    stop_requested = recording.cancelled_at is not None or recording.audio_closed_at is not None
    stop_reason = "cancelled" if recording.cancelled_at else "audio_retention_expired"
    effective_deadline = min(
        recording.ends_at, attempt.credential_expires_at - timedelta(seconds=30)
    )
    current_asr_lang = effective_recording_language(recording, settings)
    transcript_deleted = recording.transcript_deleted_at is not None
    db.commit()
    record_worker_status_telemetry(recording, attempt, body)
    live_transcript = (
        _build_live_transcript_tail(db, recording, settings)
        if body.participation == "capturing" and not transcript_deleted
        else []
    )
    opted_out_speakers = (
        list((recording.protocol_meta or {}).get("opted_out_speakers") or [])
        if isinstance(recording.protocol_meta, dict)
        else []
    )
    return {
        "accepted": True,
        "stop_requested": stop_requested,
        "stop_reason": stop_reason,
        "deadline": effective_deadline,
        "asr_language": current_asr_lang,
        "live_transcript": live_transcript,
        "opted_out_speakers": opted_out_speakers,
    }


def _decode_keyframe_header(raw_header: str) -> KeyframeIngestMetadata:
    clean = raw_header.strip()
    if not clean or len(clean) > 4096:
        raise HTTPException(400, "Invalid X-Wortlaut-Keyframe header")
    padded = clean + "=" * (-len(clean) % 4)
    try:
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
        payload = json.loads(decoded.decode("utf-8"))
    except Exception:
        raise HTTPException(400, "Invalid X-Wortlaut-Keyframe encoding") from None
    if not isinstance(payload, dict):
        raise HTTPException(400, "Invalid X-Wortlaut-Keyframe object")
    try:
        return KeyframeIngestMetadata.model_validate(payload)
    except ValidationError as exc:
        msg = exc.errors()[0].get("msg", "validation error") if exc.errors() else "validation error"
        raise HTTPException(400, f"Invalid keyframe metadata: {msg}") from None


@router.post("/v1/attempts/{attempt_id}/keyframes")
async def upload_attempt_keyframe(
    attempt_id: uuid.UUID,
    request: Request,
    db: Db,
    x_worker_id: Annotated[str, Header()],
    x_wortlaut_keyframe: Annotated[str, Header()],
    authorization: Annotated[str | None, Header()] = None,
):
    meta = _decode_keyframe_header(x_wortlaut_keyframe)
    ctype = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if ctype != "image/png":
        raise HTTPException(400, "Content-Type must be image/png")
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > MAX_KEYFRAME_BYTES + 1:
            raise HTTPException(400, "Invalid keyframe byte size")
    png_bytes = bytes(buf)

    def _store():
        attempt = authenticated_attempt(attempt_id, db, authorization)
        recording = db.scalar(
            select(Recording).where(Recording.id == attempt.recording_id).with_for_update()
        )
        db.refresh(attempt)
        if (
            recording is None
            or recording.active_attempt_id != attempt.id
            or attempt.worker_id != x_worker_id
            or attempt.ended_at is not None
            or recording.participation == "ended"
            or recording.audio_closed_at is not None
            or recording.audio_deleted_at is not None
            or recording.transcript_deleted_at is not None
        ):
            raise HTTPException(409, "Worker does not own this occurrence")
        kf, duplicate = ingest_keyframe(db, attempt, recording, meta, png_bytes)
        return {"id": str(kf.id), "sequence": kf.sequence, "duplicate": duplicate}, (
            200 if duplicate else 201
        )

    body_out, status_code = await run_in_threadpool(_store)
    return JSONResponse(
        body_out,
        status_code=status_code,
        headers={"Cache-Control": "no-store"},
    )


def ingest_message(attempt_id, credential, worker_id, connection_id, frame):
    with Session(current_engine()) as db:
        attempt, recording = verify_owner(db, attempt_id, credential, worker_id, connection_id)
        if recording is None:
            raise HTTPException(404, "Recording not found")
        if isinstance(frame, bytes):
            if not 4 <= len(frame) <= 168_196:
                raise HTTPException(400, "Invalid audio frame size")
            size = struct.unpack(">I", frame[:4])[0]
            if size > 8192 or size + 4 > len(frame):
                raise HTTPException(400, "Invalid audio metadata size")
            metadata = json.loads(frame[4 : 4 + size])
            return accept_chunk(db, attempt, recording, metadata, frame[4 + size :])
        if len(frame.encode()) > 8192:
            raise HTTPException(400, "Control message is too large")
        return accept_control(db, attempt, recording, json.loads(frame))


@router.websocket("/v1/attempts/{attempt_id}/audio")
async def audio_socket(socket: WebSocket, attempt_id: uuid.UUID):
    await socket.accept()
    try:
        first = await asyncio.wait_for(socket.receive_text(), timeout=10)
        if len(first) > 4096:
            await socket.close(1008)
            return
        authentication = json.loads(first)
        if not isinstance(authentication, dict):
            raise HTTPException(400, "Authentication object required")
        credential, worker_id = authentication["credential"], authentication["worker_id"]
        if (
            authentication.get("type") != "auth"
            or not isinstance(credential, str)
            or not isinstance(worker_id, str)
            or len(worker_id) > 128
        ):
            await socket.close(1008)
            return

        connection_id = uuid.uuid4()

        def check_owner():
            with Session(current_engine()) as db:
                attempt, _ = verify_owner(db, attempt_id, credential, worker_id)
                attempt.audio_connection_id = connection_id
                db.commit()

        await run_in_threadpool(check_owner)
        await socket.send_json({"type": "ready"})
        while True:
            message = await socket.receive()
            if message["type"] == "websocket.disconnect":
                return
            frame = message.get("bytes") if message.get("bytes") is not None else message["text"]
            identifier = await run_in_threadpool(
                ingest_message, attempt_id, credential, worker_id, connection_id, frame
            )
            await socket.send_json({"type": "ack", "id": identifier})
    except WebSocketDisconnect:
        return
    except (TimeoutError, HTTPException, ValidationError, ValueError, KeyError, TypeError) as error:
        reason = (
            error.detail
            if isinstance(error, HTTPException)
            and error.detail
            in {"audio_capacity_limit", "audio_ingest_rate_limit", "audio_metadata_capacity_limit"}
            else "ingest_rejected"
        )
        await socket.send_json({"type": "error", "reason": reason})
        await socket.close(1008)
    except Exception:
        # Temporary DB/storage failures do not ACK. Worker retains immutable frames
        # and reconnects, including after an object write without a DB commit.
        await socket.close(1011)
