import asyncio
import base64
import hashlib
import json
import logging
import re
import secrets
import time
import uuid
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import (
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Query,
    Response,
)
from fastapi.staticfiles import StaticFiles
from pydantic import (
    BaseModel,
    Field,
    field_validator,
    model_validator,
)
from sqlalchemy import delete, func, select, text, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from wortlaut.asr import finalize_processing, inference_pass, keyframe_context_pass
from wortlaut.audit import audit_safe as _audit_safe
from wortlaut.audit import emit_audit_event
from wortlaut.calendar import imap_pass
from wortlaut.calendar_oauth import (
    calendar_oauth_pass,
    publish_protocol_link_to_calendar_events,
)
from wortlaut.controller import controller_pass, new_attempt
from wortlaut.database import get_engine
from wortlaut.domain import (
    apply_protocol_metadata_fields,
    apply_recordings_search_filters,
    cancel_recording_and_unlink_calendar,
)
from wortlaut.exports import (
    chat_reader_token,
    export_data,
    export_reader_token,
    extract_audio_snippet_wav,
    generate_protocol_summary,
    render_export,
    resolve_citation_timestamp,
    sanitize_summary_payload,
    verify_recording_reader_token,
)
from wortlaut.ingest import (
    capacity_reached,
)
from wortlaut.languages import (
    normalize_asr_language,
)
from wortlaut.llm import LlmBusyError, qa_concurrency_slot
from wortlaut.mail import delivery_json, recompute_delivery_rollup, smtp_pass
from wortlaut.mcp_oauth import (
    verify_mcp_access_token_principal,
)
from wortlaut.models import (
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
from wortlaut.oidc import (
    Principal,
    can_access_recording,
    is_admin_email,
    verify_bearer_oidc_id_token,
    verify_user_session_token,
)
from wortlaut.processing import (
    RATE,
    collect_opted_out_speakers,
    is_keyframe_opted_out,
    is_speaker_opted_out,
    purge_opted_out_audio_chunks,
    purge_opted_out_keyframes,
    purge_opted_out_transcript_segments,
    segmentation_pass,
    stream_quality,
)
from wortlaut.qa import synthesize_protocol_answer
from wortlaut.rag import (
    invalidate_recording_rag_index,
    purge_recording_rag_chunks,
    rag_index_pass,
    search_protocol_chunks,
)
from wortlaut.rate_limit import SlidingWindowRateLimiter, principal_rate_key
from wortlaut.recurrence import recurrence_pass
from wortlaut.retention import retention_pass
from wortlaut.routes.attempts import (
    authenticated_attempt as authenticated_attempt,
)
from wortlaut.routes.attempts import (
    build_chat_intro as build_chat_intro,
)
from wortlaut.routes.attempts import (
    router as attempts_router,
)
from wortlaut.routes.attempts import (
    sanitize_teams_display_name as sanitize_teams_display_name,
)
from wortlaut.routes.auth_mcp import router as auth_mcp_router
from wortlaut.routes.calendar_templates import router as calendar_templates_router
from wortlaut.routes.deps import (
    AuthPrincipal,
    Db,
    api_auth,
    bearer_value,
    recording_json,
)
from wortlaut.settings import get_settings
from wortlaut.storage import ObjectConflict, get_storage
from wortlaut.templates import (
    resolve_summary_template,
)
from wortlaut.validation import (
    Provider,
    add_inviter_email,
    normalize_meeting_url,
)
from wortlaut.webex import guest_token as guest_token


async def processing_loop(stop: asyncio.Event, operation, interval=2):
    while not stop.is_set():
        try:
            worked = await run_in_threadpool(operation, get_engine())
            if worked is True:
                # Yield to shutdown/status tasks, then claim the next ready job without idle delay.
                await asyncio.sleep(0)
                continue
        except Exception as error:
            # Third-party exception messages may include URLs or credentials.
            logging.getLogger("wortlaut").error(
                "%s_failed type=%s", operation.__name__, type(error).__name__
            )
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=interval)


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    if settings.encryption_key is None and (
        settings.google_calendar_client_id or settings.microsoft_calendar_client_id
    ):
        logging.getLogger("wortlaut").warning(
            "encryption_key_fallback calendar_oauth_enabled=true "
            "hint='Set dedicated WORTLAUT_ENCRYPTION_KEY to decouple OAuth token encryption "
            "from WORTLAUT_API_TOKEN rotation'"
        )
    stop = asyncio.Event()
    tasks = (
        [
            asyncio.create_task(processing_loop(stop, operation, interval))
            for operation, interval in (
                (segmentation_pass, 2),
                (inference_pass, 2),
                (keyframe_context_pass, 5),
                (finalize_processing, 2),
                (rag_index_pass, 5),
                (retention_pass, 60),
            )
        ]
        if get_settings().enable_processing
        else []
    )
    if get_settings().enable_controller:
        tasks.append(asyncio.create_task(processing_loop(stop, recurrence_pass, 60)))
        tasks.append(asyncio.create_task(processing_loop(stop, controller_pass, 5)))
        if get_settings().enable_calendar_oauth_sync:
            tasks.append(asyncio.create_task(processing_loop(stop, calendar_oauth_pass, 60)))
    if get_settings().enable_imap:
        tasks.append(asyncio.create_task(processing_loop(stop, imap_pass, 30)))
    if get_settings().enable_smtp:
        tasks.append(asyncio.create_task(processing_loop(stop, smtp_pass, 15)))
    try:
        yield
    finally:
        stop.set()
        await asyncio.gather(*tasks)


app = FastAPI(
    title="wortlaut",
    version="0.1.0",
    description=(
        "Self-hosted, pre-mix WebRTC speaker-isolated meeting transcription and protocol API "
        "for Google Meet, Microsoft Teams, Cisco Webex, and Zoom — including OAuth2 calendar "
        "sync & writeback, settled screen-share keyframes, live in-call chat controls "
        "(`no` / `opt out`, `#pause` / `#resume`), and an authenticated OAuth 2.1 "
        "Model Context Protocol (MCP) Streamable HTTP server at `/mcp`."
    ),
    lifespan=lifespan,
)
if get_settings().sdk_directory.is_dir():
    app.mount("/sdk", StaticFiles(directory=get_settings().sdk_directory, html=True), name="sdk")
if get_settings().site_directory.is_dir():
    app.mount("/site", StaticFiles(directory=get_settings().site_directory, html=True), name="site")

_AUDIT_LOGGER = logging.getLogger("wortlaut.audit")

app.include_router(auth_mcp_router)
app.include_router(calendar_templates_router)
app.include_router(attempts_router)


class SummaryGenerateRequest(BaseModel):
    template_id: str | None = Field(default=None, max_length=120)


class RecordingRequest(BaseModel):
    meeting_url: str = Field(max_length=2048)
    provider: Provider | None = None
    starts_at: datetime
    ends_at: datetime
    title: str | None = Field(default=None, max_length=200)
    guest_name: str | None = Field(default=None, max_length=120)
    language: str | None = Field(default=None, max_length=200)
    template_id: str | None = Field(default=None, max_length=120)

    @model_validator(mode="after")
    def valid(self):
        provider, normalized = normalize_meeting_url(self.meeting_url)
        if self.provider is not None and self.provider != provider:
            raise ValueError("Provider does not match meeting URL")
        self.provider, self.meeting_url = provider, normalized
        if self.starts_at.tzinfo is None or self.ends_at.tzinfo is None:
            raise ValueError("Explicit timezone required")
        if self.ends_at <= self.starts_at:
            raise ValueError("Meeting end must follow start")
        self.starts_at = self.starts_at.astimezone(UTC)
        self.ends_at = self.ends_at.astimezone(UTC)
        if self.title is not None:
            self.title = " ".join(self.title.split()) or None
        if self.guest_name is not None:
            self.guest_name = " ".join(self.guest_name.split()) or None
        if self.language is not None:
            self.language = normalize_asr_language(self.language)
        return self


@app.get("/health/live")
def live():
    return {"status": "ok"}


@app.get("/health/ready")
def ready():
    with get_engine().connect() as connection:
        connection.execute(text("SELECT 1"))
    if get_settings().s3_access_key:
        storage = get_storage()
        storage.client.head_bucket(Bucket=storage.bucket)
    return {"status": "ready"}


@app.post("/v1/recordings")
def create_recording(
    body: RecordingRequest,
    db: Db,
    principal: AuthPrincipal,
    idempotency_key: Annotated[str, Header(min_length=1, max_length=200)],
):
    payload = body.model_dump(mode="json")
    # Webex requests retain their pre-provider digest, including old clients'
    # idempotency keys. Explicit and inferred providers have the same identity.
    if body.provider == "webex":
        payload.pop("provider")
    if body.title is None:
        payload.pop("title", None)
    if body.guest_name is None:
        payload.pop("guest_name", None)
    if body.language is None:
        payload.pop("language", None)
    if body.template_id is None:
        payload.pop("template_id", None)
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    existing = db.scalar(select(Recording).where(Recording.idempotency_key == idempotency_key))
    if existing:
        if existing.request_digest != digest or not can_access_recording(db, principal, existing):
            raise HTTPException(409, "Idempotency key already has a different request")
        return recording_json(existing)
    if capacity_reached(db):
        raise HTTPException(503, "audio_capacity_limit")
    meta: dict = {}
    if principal.name and principal.name.strip():
        meta["owner_name"] = " ".join(principal.name.split())[:120]
    if body.language is not None:
        meta["asr_language"] = body.language
    if body.template_id is not None and body.template_id.strip():
        resolved_tpl = resolve_summary_template(db, body.template_id)
        if resolved_tpl is None:
            raise HTTPException(404, "Summary template not found")
        meta["template_id"] = resolved_tpl.id
    meta = add_inviter_email(meta, principal.email)
    recording = Recording(
        idempotency_key=idempotency_key,
        request_digest=digest,
        owner_sub=principal.sub,
        owner_email=principal.email.lower() if principal.email else None,
        protocol_meta=meta,
        **body.model_dump(exclude={"language", "template_id"}),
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
            raise HTTPException(409, "Conflicting recording request") from None
        return recording_json(existing)
    return recording_json(recording)


@app.get("/metrics", dependencies=[Depends(api_auth)])
def prometheus_metrics(db: Db):
    rec_rows = db.execute(
        select(
            Recording.provider,
            Recording.participation,
            Recording.processing,
            func.count(),
        ).group_by(Recording.provider, Recording.participation, Recording.processing)
    ).all()
    active_attempts = (
        db.scalar(select(func.count(Attempt.id)).where(Attempt.ended_at.is_(None))) or 0
    )
    asr_rows = db.execute(select(AsrJob.status, func.count()).group_by(AsrJob.status)).all()
    stored_samples, stored_bytes = db.execute(
        select(
            func.coalesce(func.sum(AudioChunk.sample_count), 0),
            func.coalesce(func.sum(AudioChunk.object_size), 0),
        ).where(AudioChunk.deleted_at.is_(None))
    ).one()
    stored_keyframes, stored_keyframe_bytes = db.execute(
        select(
            func.count(RecordingKeyframe.id),
            func.coalesce(func.sum(RecordingKeyframe.byte_size), 0),
        ).where(RecordingKeyframe.deleted_at.is_(None))
    ).one()
    delivery_rows = db.execute(
        select(Delivery.status, func.count()).group_by(Delivery.status)
    ).all()
    recipient_rows = db.execute(
        select(DeliveryRecipient.status, func.count()).group_by(DeliveryRecipient.status)
    ).all()

    def _prom_label(val: object) -> str:
        return str(val).replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')

    lines = [
        "# HELP wortlaut_recordings_total Total recordings by provider and state.",
        "# TYPE wortlaut_recordings_total gauge",
    ]
    for prov, part, proc, count in rec_rows:
        lines.append(
            f'wortlaut_recordings_total{{provider="{_prom_label(prov)}",'
            f'participation="{_prom_label(part)}",'
            f'processing="{_prom_label(proc)}"}} {count}'
        )
    lines.extend(
        [
            "# HELP wortlaut_active_attempts Currently active worker attempts.",
            "# TYPE wortlaut_active_attempts gauge",
            f"wortlaut_active_attempts {active_attempts}",
            "# HELP wortlaut_asr_jobs_total Total ASR jobs by status.",
            "# TYPE wortlaut_asr_jobs_total gauge",
        ]
    )
    for status, count in asr_rows:
        lines.append(f'wortlaut_asr_jobs_total{{status="{_prom_label(status)}"}} {count}')
    lines.extend(
        [
            "# HELP wortlaut_stored_audio_samples Active stored audio samples.",
            "# TYPE wortlaut_stored_audio_samples gauge",
            f"wortlaut_stored_audio_samples {stored_samples}",
            "# HELP wortlaut_stored_audio_bytes Active stored S3 audio bytes.",
            "# TYPE wortlaut_stored_audio_bytes gauge",
            f"wortlaut_stored_audio_bytes {stored_bytes}",
            "# HELP wortlaut_stored_keyframes Active stored screen-share keyframes.",
            "# TYPE wortlaut_stored_keyframes gauge",
            f"wortlaut_stored_keyframes {stored_keyframes}",
            "# HELP wortlaut_stored_keyframe_bytes Active stored S3 keyframe bytes.",
            "# TYPE wortlaut_stored_keyframe_bytes gauge",
            f"wortlaut_stored_keyframe_bytes {stored_keyframe_bytes}",
            "# HELP wortlaut_mail_deliveries_total Total protocol mail deliveries by status.",
            "# TYPE wortlaut_mail_deliveries_total gauge",
        ]
    )
    for status, count in delivery_rows:
        lines.append(f'wortlaut_mail_deliveries_total{{status="{_prom_label(status)}"}} {count}')
    lines.extend(
        [
            (
                "# HELP wortlaut_mail_delivery_recipients_total "
                "Total protocol mail recipients by status."
            ),
            "# TYPE wortlaut_mail_delivery_recipients_total gauge",
        ]
    )
    for status, count in recipient_rows:
        lines.append(
            f'wortlaut_mail_delivery_recipients_total{{status="{_prom_label(status)}"}} {count}'
        )
    return Response(
        "\n".join(lines) + "\n",
        media_type="text/plain; version=0.0.4; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


def _recording_audio_duration_seconds(
    stream_rows: list[tuple[dict | None, int | None, int]],
) -> float:
    """Compute wall-clock audio span in seconds across isolated streams (never summing tracks)."""
    origins: list[datetime] = []
    ends: list[datetime] = []
    fallback_max_sec = 0.0
    for contract_raw, final_sample, last_chunk_end in stream_rows:
        end_sample = final_sample if final_sample is not None else int(last_chunk_end or 0)
        if end_sample <= 0:
            continue
        dur_sec = end_sample / RATE
        if dur_sec > fallback_max_sec:
            fallback_max_sec = dur_sec
        contract = contract_raw if isinstance(contract_raw, dict) else {}
        origin_raw = contract.get("session_utc_origin")
        if isinstance(origin_raw, str) and origin_raw:
            try:
                origin_dt = datetime.fromisoformat(origin_raw)
            except ValueError:
                continue
            mono_origin = contract.get("monotonic_origin_ms")
            sess_mono = contract.get("session_monotonic_origin_ms")
            offset_sec = (
                (float(mono_origin) - float(sess_mono)) / 1000.0
                if isinstance(mono_origin, (int, float)) and isinstance(sess_mono, (int, float))
                else 0.0
            )
            origins.append(origin_dt)
            ends.append(origin_dt + timedelta(seconds=max(0.0, offset_sec) + dur_sec))
    if origins and ends:
        return round(max(0.0, (max(ends) - min(origins)).total_seconds()), 1)
    return round(fallback_max_sec, 1)


@app.get("/v1/recordings")
def list_recordings(
    db: Db,
    principal: AuthPrincipal,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: Annotated[str | None, Query(max_length=200)] = None,
    provider: Provider | None = None,
    participation: Annotated[str | None, Query(max_length=128)] = None,
    processing: Annotated[str | None, Query(max_length=32)] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    order: Literal["asc", "desc"] = "asc",
    starts_from: datetime | None = None,
    starts_before: datetime | None = None,
):
    for value in (starts_from, starts_before):
        if value is not None and value.tzinfo is None:
            raise HTTPException(422, "Explicit timezone required")
    if starts_from and starts_before and starts_from >= starts_before:
        raise HTTPException(422, "Invalid start-time interval")
    query, empty_for_principal = apply_recordings_search_filters(
        select(Recording, Delivery).outerjoin(Delivery),
        principal=principal,
        provider=provider,
        participation=participation,
        processing=processing,
        q=q,
        include_attempt_diagnostics=True,
    )
    if empty_for_principal:
        return {"items": [], "next_cursor": None}
    if starts_from:
        query = query.where(Recording.starts_at >= starts_from)
    if starts_before:
        query = query.where(Recording.starts_at < starts_before)
    if cursor:
        try:
            anchor = json.loads(base64.b64decode(cursor, altchars=b"-_", validate=True))
            moment, identifier = datetime.fromisoformat(anchor["start"]), uuid.UUID(anchor["id"])
            if moment.tzinfo is None:
                raise ValueError("Timezone missing")
        except ValueError, TypeError, KeyError, UnicodeError:
            raise HTTPException(400, "Invalid recording cursor") from None
        if order == "desc":
            query = query.where(
                tuple_(Recording.starts_at, Recording.id) < tuple_(moment, identifier)
            )
        else:
            query = query.where(
                tuple_(Recording.starts_at, Recording.id) > tuple_(moment, identifier)
            )
    sort_cols = (
        (Recording.starts_at.desc(), Recording.id.desc())
        if order == "desc"
        else (Recording.starts_at, Recording.id)
    )
    rows = db.execute(query.order_by(*sort_cols).limit(limit + 1)).all()
    page, identifiers = rows[:limit], [row[0].id for row in rows[:limit]]
    # Read page-wide aggregates rather than full chunk/participant histories.
    audio = {
        row[0]: row[1:]
        for row in db.execute(
            select(
                Attempt.recording_id,
                func.coalesce(func.sum(AudioChunk.sample_count), 0),
                func.bool_or(AudioChunk.contract["attribution_unknown"].as_boolean()),
                func.bool_or(AudioChunk.processing_error.is_not(None)),
            )
            .join(AudioStream, AudioStream.attempt_id == Attempt.id)
            .join(AudioChunk, AudioChunk.stream_id == AudioStream.id)
            .where(Attempt.recording_id.in_(identifiers))
            .group_by(Attempt.recording_id)
        )
    }
    stream_spans_by_rec: dict[uuid.UUID, list[tuple[dict | None, int | None, int]]] = {}
    if identifiers:
        for rec_id_row, contract_row, final_sample_row, last_end_row in db.execute(
            select(
                Attempt.recording_id,
                AudioStream.contract,
                AudioStream.final_sample,
                func.coalesce(func.max(AudioChunk.start_sample + AudioChunk.sample_count), 0),
            )
            .join(AudioStream, AudioStream.attempt_id == Attempt.id)
            .outerjoin(AudioChunk, AudioChunk.stream_id == AudioStream.id)
            .where(Attempt.recording_id.in_(identifiers))
            .group_by(Attempt.recording_id, AudioStream.id)
        ):
            stream_spans_by_rec.setdefault(rec_id_row, []).append(
                (contract_row, final_sample_row, int(last_end_row or 0))
            )
    duration_by_rec = {
        rid: _recording_audio_duration_seconds(rows_for_rec)
        for rid, rows_for_rec in stream_spans_by_rec.items()
    }
    sources = dict(
        db.execute(
            select(Attempt.recording_id, func.bool_or(AudioStream.final_sample.is_(None)))
            .join(AudioStream, AudioStream.attempt_id == Attempt.id)
            .where(Attempt.recording_id.in_(identifiers))
            .group_by(Attempt.recording_id)
        ).all()
    )
    drains = dict(
        db.execute(
            select(
                Attempt.recording_id,
                func.bool_or(Attempt.diagnostics["drained"].as_boolean().is_(False)),
            )
            .where(Attempt.recording_id.in_(identifiers))
            .group_by(Attempt.recording_id)
        ).all()
    )
    clocks = dict(
        db.execute(
            select(
                Attempt.recording_id,
                func.bool_or(
                    Attempt.diagnostics["audio_clock"]["total_interruptions"].as_integer() > 0
                ),
            )
            .where(Attempt.recording_id.in_(identifiers))
            .group_by(Attempt.recording_id)
        ).all()
    )
    failures = dict(
        db.execute(
            select(Attempt.recording_id, func.count())
            .join(AudioStream, AudioStream.attempt_id == Attempt.id)
            .join(AsrJob, AsrJob.stream_id == AudioStream.id)
            .where(Attempt.recording_id.in_(identifiers), AsrJob.status == "failed")
            .group_by(Attempt.recording_id)
        ).all()
    )
    bound_stream_control = (
        select(AudioControl.id)
        .where(
            AudioControl.stream_id == AudioStream.id,
            AudioControl.kind == "bind",
            AudioControl.contract["attribution_unknown"].as_boolean().is_(False),
        )
        .exists()
    )
    seg_attribution = {
        row[0]: (row[1], bool(row[2]))
        for row in db.execute(
            select(
                Attempt.recording_id,
                func.count(TranscriptSegment.id),
                func.bool_or(
                    TranscriptSegment.result["attribution_unknown"].as_boolean().is_(True)
                    & AudioStream.contract["attribution_unknown"].as_boolean().is_(True)
                    & ~bound_stream_control
                ),
            )
            .join(AudioStream, AudioStream.attempt_id == Attempt.id)
            .join(AsrJob, AsrJob.stream_id == AudioStream.id)
            .join(TranscriptSegment, TranscriptSegment.id == AsrJob.id)
            .where(Attempt.recording_id.in_(identifiers))
            .group_by(Attempt.recording_id)
        )
    }
    gaps = dict(
        db.execute(
            select(Attempt.recording_id, func.count())
            .join(AudioStream, AudioStream.attempt_id == Attempt.id)
            .join(AudioControl, AudioControl.stream_id == AudioStream.id)
            .outerjoin(
                AudioChunk,
                (AudioChunk.stream_id == AudioStream.id)
                & (AudioChunk.sequence == AudioControl.sequence),
            )
            .where(
                Attempt.recording_id.in_(identifiers),
                AudioControl.kind == "gap",
                AudioControl.contract["final"].as_boolean().is_(True),
                AudioChunk.id.is_(None),
            )
            .group_by(Attempt.recording_id)
        ).all()
    )
    items = []
    for row in page:
        recording, delivery = tuple(row)
        samples, raw_unknown, unreadable = audio.get(recording.id, (0, False, False))
        seg_count, seg_unknown = seg_attribution.get(recording.id, (0, False))
        unknown = seg_unknown if seg_count > 0 else raw_unknown
        incomplete_drain = drains.get(recording.id, False)
        failed = bool(failures.get(recording.id) or unreadable or recording.processing == "failed")
        status = (
            "pending"
            if recording.processing not in ("completed", "failed")
            else "no_audio_received"
            if not samples
            else "incomplete"
            if unknown
            or failed
            or incomplete_drain
            or gaps.get(recording.id)
            or clocks.get(recording.id)
            else "unverified"
        )
        items.append(
            {
                **recording_json(recording),
                "delivery": delivery_json(delivery, include_recipients=False),
                "quality": {
                    "status": status,
                    "no_audio_received": not samples,
                    "durable_sample_count": samples,
                    "duration_seconds": duration_by_rec.get(recording.id, 0.0),
                    "attribution_unknown": bool(unknown),
                    "capture_end_unknown": sources.get(recording.id, True),
                    "incomplete_drain": bool(incomplete_drain),
                    "audio_clock_interrupted": bool(clocks.get(recording.id)),
                    "processing_failed": failed,
                    "finalized_gap_count": gaps.get(recording.id, 0),
                    "source_coverage": "unknown",
                },
            }
        )
    next_cursor = None
    if len(rows) > limit:
        last = page[-1][0]
        next_cursor = base64.urlsafe_b64encode(
            json.dumps({"start": last.starts_at.isoformat(), "id": str(last.id)}).encode()
        ).decode()
    return {"items": items, "next_cursor": next_cursor}


def _authenticate_recording_access(
    db: Session,
    recording_id: uuid.UUID,
    authorization: str | None,
) -> tuple[Recording, Principal]:
    token = bearer_value(authorization)
    recording = db.get(Recording, recording_id)
    is_operator = secrets.compare_digest(
        token.encode(), get_settings().api_token.get_secret_value().encode()
    )
    if is_operator:
        principal = Principal(kind="operator", is_admin=True)
    elif verify_recording_reader_token(recording, token):
        principal = Principal(kind="reader", recording_id=recording.id if recording else None)
    else:
        principal = verify_mcp_access_token_principal(db, token, required_scope="mcp:read")
        if principal is None:
            principal = verify_user_session_token(token)
        if principal is None and token.count(".") == 2 and not token.startswith("wortlaut-read-"):
            claims = verify_bearer_oidc_id_token(token)
            email = claims["email"].strip().lower()
            principal = Principal(
                kind="user",
                sub=claims["sub"],
                email=email,
                name=claims.get("name") or email,
                is_admin=is_admin_email(email),
            )
        if principal is None:
            raise HTTPException(401, "Invalid API credential")
    if not recording or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    return recording, principal


@app.get("/v1/recordings/{recording_id}")
def get_recording(
    recording_id: uuid.UUID,
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    recording, principal = _authenticate_recording_access(db, recording_id, authorization)
    is_full_view = principal.kind in ("operator", "user")
    result = recording_json(recording)
    delivery = db.get(Delivery, recording.id)
    delivery_recipients = (
        db.scalars(
            select(DeliveryRecipient)
            .where(DeliveryRecipient.recording_id == recording.id)
            .order_by(DeliveryRecipient.recipient_email.asc())
        ).all()
        if delivery is not None
        else []
    )
    result["delivery"] = delivery_json(
        delivery,
        delivery_recipients,
        principal=principal,
        include_recipients=True,
    )
    attempts = db.scalars(select(Attempt).where(Attempt.recording_id == recording.id)).all()
    result["attempts"] = [
        {
            "id": str(a.id),
            "last_heartbeat_at": a.last_heartbeat_at,
            "ended_at": a.ended_at,
            "end_reason": a.end_reason,
            **(
                {
                    "diagnostics": a.diagnostics,
                    "job_name": a.job_name,
                    "job_uid": a.job_uid,
                    "pod_uids": a.pod_uids,
                    "process_ended_at": a.process_ended_at,
                }
                if is_full_view
                else {}
            ),
        }
        for a in attempts
    ]
    streams = db.scalars(
        select(AudioStream).where(AudioStream.attempt_id.in_([a.id for a in attempts]))
    ).all()
    result["audio"] = [
        {
            "stream_id": str(s.stream_id),
            "epoch": str(s.epoch),
            "segmented_until_sample": s.scan_sample,
            "segmentation_complete": s.scan_complete,
            **stream_quality(db, s),
        }
        for s in streams
    ]
    jobs = db.execute(
        select(
            AsrJob.status,
            func.count(),
            func.min(AsrJob.created_at),
            func.sum(AsrJob.end_sample - AsrJob.start_sample),
        )
        .where(AsrJob.stream_id.in_([s.id for s in streams]))
        .group_by(AsrJob.status)
    ).all()
    samples, chunks, last_audio, unsegmented = db.execute(
        select(
            func.coalesce(func.sum(AudioChunk.sample_count), 0),
            func.count(AudioChunk.id),
            func.max(AudioChunk.accepted_at),
            func.coalesce(
                func.sum(
                    func.greatest(
                        0,
                        AudioChunk.start_sample
                        + AudioChunk.sample_count
                        - func.greatest(AudioChunk.start_sample, AudioStream.scan_sample),
                    )
                ).filter(AudioStream.scan_complete.is_(False)),
                0,
            ),
        )
        .join(AudioStream)
        .where(AudioChunk.stream_id.in_([s.id for s in streams]))
    ).one()
    duration_seconds = _recording_audio_duration_seconds(
        [
            (s.contract, s.final_sample, int(a_info.get("last_durable_sample") or 0))
            for s, a_info in zip(streams, result["audio"], strict=True)
        ]
    )
    result["ingest"] = {
        "durable_sample_count": samples,
        "durable_chunk_count": chunks,
        "duration_seconds": duration_seconds,
        "last_audio_activity": last_audio,
    }
    counts = {status: count for status, count, _, _ in jobs}
    ages = [created for status, _, created, _ in jobs if status in ("pending", "processing")]
    result["asr"] = {
        "pending": counts.get("pending", 0) + counts.get("processing", 0),
        "failed": counts.get("failed", 0),
        "completed": counts.get("completed", 0),
        "pending_source_seconds": (
            unsegmented
            + sum(
                duration for status, _, _, duration in jobs if status in ("pending", "processing")
            )
        )
        / RATE,
        "oldest_pending_seconds": max(0, (datetime.now(UTC) - min(ages)).total_seconds())
        if ages
        else None,
    }
    latest_attempt = attempts[-1] if attempts else None
    diag = latest_attempt.diagnostics if latest_attempt and latest_attempt.diagnostics else {}
    receivers = diag.get("receiver_sources", [])
    part_sources = diag.get("participant_sources", {})
    is_paused = bool(part_sources.get("paused"))
    _, opted_out_norm = collect_opted_out_speakers(recording, attempts)
    max_audio_level = 0.0
    active_speakers: list[str] = []
    for r in receivers:
        if opted_out_norm and is_speaker_opted_out(
            opted_out_norm,
            participant_id=r.get("signaled_participant_id"),
            participant_name=r.get("participant_name"),
            provider_source_id=r.get("provider_source_id"),
        ):
            continue
        lvl = (r.get("rtp_stats") or {}).get("audio_level")
        if isinstance(lvl, (int, float)) and lvl > max_audio_level:
            max_audio_level = float(lvl)
        if (
            not is_paused
            and isinstance(lvl, (int, float))
            and lvl >= 0.01
            and r.get("participant_name")
        ):
            spk = str(r["participant_name"]).strip()
            if spk and spk not in active_speakers:
                active_speakers.append(spk)
    speech_active = (
        recording.participation == "capturing"
        and not is_paused
        and (max_audio_level >= 0.01 or bool(diag.get("speech_active")))
    )
    result["live_status"] = {
        "is_active": recording.participation
        in ("starting", "joining", "waiting_admission", "capturing")
        or recording.processing not in ("completed", "failed"),
        "participation": recording.participation,
        "processing": recording.processing,
        "paused": is_paused,
        "speech_active": speech_active,
        "max_audio_level": round(max_audio_level, 3),
        "active_speakers": active_speakers[:4],
        "active_streams": diag.get("streams", 0),
        "audio_seconds": duration_seconds,
        "active_audio_seconds": round(diag.get("active_audio_samples", 0) / RATE, 1),
        "bound_receivers": sum(1 for r in receivers if r.get("signaled_participant_id")),
        "bound_named_receivers": sum(
            1 for r in receivers if r.get("signaled_participant_id") and r.get("participant_name")
        ),
        "total_receivers": len(receivers),
        "dom_or_signaled_participants": part_sources.get("total", 0),
        "named_participants": sum(
            1 for p in part_sources.get("sources", []) if p.get("participant_name")
        ),
        "dom_participants": part_sources.get("dom_participants") or 0,
        "data_channel_count": len(diag.get("data_channels", [])),
        "sdp_descriptions": diag.get("sdp", {}).get("descriptions", 0),
        "last_heartbeat_at": latest_attempt.last_heartbeat_at if latest_attempt else None,
        "last_audio_activity": last_audio,
    }
    return result


@app.post("/v1/recordings/{recording_id}/delivery/retry")
def retry_delivery(recording_id: uuid.UUID, db: Db, principal: AuthPrincipal):
    if not (principal.is_admin or principal.kind == "operator"):
        raise HTTPException(403, "Admin privileges required to retry delivery")
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is not None and not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording is not None and recording.transcript_deleted_at is not None:
        raise HTTPException(410, "Transcript retention expired")
    delivery = db.scalar(
        select(Delivery).where(Delivery.recording_id == recording_id).with_for_update()
    )
    if delivery is None:
        raise HTTPException(404, "No delivery exists")
    if delivery.status not in ("failed", "delivery_unknown", "partial"):
        raise HTTPException(409, "Delivery is not awaiting a manual retry")
    all_children = list(
        db.scalars(
            select(DeliveryRecipient)
            .where(DeliveryRecipient.recording_id == recording_id)
            .order_by(DeliveryRecipient.id.asc())
            .with_for_update()
        ).all()
    )
    retryable = [c for c in all_children if c.status in ("failed", "delivery_unknown")]
    if not retryable:
        raise HTTPException(409, "Delivery has no retryable recipients")
    for child in retryable:
        child.status = "pending"
        child.error = None
        child.retry_at = None
        child.smtp_code = None
        child.sending_started_at = None
        child.attempts = 0
    recompute_delivery_rollup(delivery, all_children)
    db.commit()
    emit_audit_event(
        "mail.delivery.retry",
        recording_id=recording_id,
        actor_kind=principal.kind,
        actor_sub=principal.sub or "",
        retried_count=len(retryable),
    )
    return delivery_json(delivery, all_children, principal=principal, include_recipients=True)


@app.post("/v1/recordings/{recording_id}/reader-token")
def issue_reader_token(
    recording_id: uuid.UUID, db: Db, response: Response, principal: AuthPrincipal
):
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording.transcript_deleted_at is not None:
        raise HTTPException(410, "Transcript retention expired")
    if recording.processing_finished_at is None:
        credential = chat_reader_token(recording)
    else:
        recording.export_reader_nonce = recording.export_reader_nonce or uuid.uuid4()
        db.commit()
        credential = export_reader_token(recording)
    if not credential:
        raise HTTPException(410, "Transcript retention expired")
    sig = credential.removeprefix("wortlaut-read-")
    response.headers["Cache-Control"] = "no-store"
    return {
        "recording_id": str(recording.id),
        "reader_token": credential,
        "ui_token": f"wortlaut-read-{recording.id}.{sig}",
    }


class ClaimRecordingAccessRequest(BaseModel):
    reader_token: str = Field(min_length=10, max_length=256)


@app.post("/v1/recordings/{recording_id}/claim-access")
def claim_recording_access(
    recording_id: uuid.UUID,
    body: ClaimRecordingAccessRequest,
    db: Db,
    principal: AuthPrincipal,
):
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None or not verify_recording_reader_token(recording, body.reader_token):
        raise HTTPException(404, "Recording not found")
    if recording.transcript_deleted_at is not None or recording.metadata_deleted_at is not None:
        raise HTTPException(410, "Recording retention expired")
    user_email = (principal.email or "").strip().lower()
    if user_email and "@" in user_email:
        meta = dict(recording.protocol_meta or {})
        existing = {
            str(e).strip().lower()
            for e in (meta.get("attendee_emails") or [])
            if e and "@" in str(e)
        }
        if user_email not in existing:
            meta["attendee_emails"] = sorted(existing | {user_email})
            recording.protocol_meta = meta
            db.commit()
    return {"claimed": True, "recording_id": str(recording.id)}


@app.post("/v1/recordings/{recording_id}/attempts", dependencies=[Depends(api_auth)])
def prepare_attempt(recording_id: uuid.UUID, db: Db, response: Response):
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if not recording:
        raise HTTPException(404, "Recording not found")
    if (
        recording.participation == "ended"
        or recording.ends_at <= datetime.now(UTC)
        or recording.cancelled_at
        or recording.audio_closed_at
        or recording.calendar_conflict
    ):
        raise HTTPException(409, "Recording has ended")
    if recording.active_attempt_id:
        raise HTTPException(409, "An attempt already owns this occurrence")
    attempt, token = new_attempt(db, recording, datetime.now(UTC))
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    return {"attempt_id": str(attempt.id), "bootstrap_credential": token}


@app.post("/v1/recordings/{recording_id}/cancel")
def cancel_recording(recording_id: uuid.UUID, db: Db, principal: AuthPrincipal):
    rec_peek = db.get(Recording, recording_id)
    if rec_peek is None or not can_access_recording(db, principal, rec_peek):
        raise HTTPException(404, "Recording not found")
    recording = cancel_recording_and_unlink_calendar(db, recording_id, datetime.now(UTC))
    if recording is None:
        raise HTTPException(404, "Recording not found")
    db.commit()
    return recording_json(recording)


@app.delete("/v1/recordings/{recording_id}")
def delete_recording(recording_id: uuid.UUID, db: Db, principal: AuthPrincipal):
    rec_peek = db.get(Recording, recording_id)
    if rec_peek is None or not can_access_recording(db, principal, rec_peek):
        raise HTTPException(404, "Recording not found")
    synced_for_rec = db.scalars(
        select(CalendarSyncedEvent)
        .where(CalendarSyncedEvent.recording_id == recording_id)
        .order_by(CalendarSyncedEvent.id.asc())
        .with_for_update()
    ).all()
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None:
        raise HTTPException(404, "Recording not found")
    if recording.participation in ("starting", "joining", "waiting_admission", "capturing"):
        raise HTTPException(409, "Stop active recording before deleting")
    delivery = db.scalar(
        select(Delivery).where(Delivery.recording_id == recording.id).with_for_update()
    )
    if delivery is not None:
        sending_child = db.scalar(
            select(DeliveryRecipient.id)
            .where(
                DeliveryRecipient.recording_id == recording.id,
                DeliveryRecipient.status == "sending",
            )
            .limit(1)
        )
        if delivery.status == "sending" or sending_child is not None:
            raise HTTPException(409, "Protocol email delivery is currently in progress")
    if get_settings().s3_access_key or recording.audio_deleted_at is None:
        try:
            get_storage().delete_recording(recording.id)
        except Exception as exc:
            logging.getLogger("wortlaut").warning(
                "delete_recording_audio_failed id=%s type=%s", recording.id, type(exc).__name__
            )
        try:
            get_storage().delete_recording_keyframes(recording.id)
        except Exception as exc:
            logging.getLogger("wortlaut").warning(
                "delete_recording_keyframes_failed id=%s type=%s",
                recording.id,
                type(exc).__name__,
            )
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
    return {"deleted": True, "id": str(recording_id)}


@app.post("/v1/recordings/{recording_id}/rejoin")
def rejoin_recording(recording_id: uuid.UUID, db: Db, principal: AuthPrincipal):
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording.metadata_deleted_at or recording.transcript_deleted_at:
        raise HTTPException(410, "Recording retention expired")
    if recording.participation != "ended":
        raise HTTPException(409, "Recording is still active")
    if recording.active_attempt_id is not None:
        active = db.get(Attempt, recording.active_attempt_id)
        if active and active.ended_at is None:
            raise HTTPException(409, "Active attempt has not terminated yet")
    if capacity_reached(db):
        raise HTTPException(503, "audio_capacity_limit")
    now = datetime.now(UTC)
    if recording.ends_at <= now + timedelta(minutes=5):
        recording.ends_at = now + timedelta(minutes=60)
    recording.active_attempt_id = None
    recording.cancelled_at = None
    recording.audio_closed_at = None
    recording.participation = "scheduled"
    recording.participation_reason = None
    recording.processing = "pending"
    recording.processing_error = None
    recording.processing_finished_at = None
    if isinstance(recording.protocol_meta, dict):
        meta = dict(recording.protocol_meta)
        changed_meta = False
        for key in (
            "summary",
            "summary_claim_until",
            "summary_retry_count",
            "scheduled_ends_at",
            "rag_indexed_model",
        ):
            if key in meta:
                meta.pop(key, None)
                changed_meta = True
        if changed_meta:
            recording.protocol_meta = meta
    purge_recording_rag_chunks(db, recording.id)
    existing_delivery = db.scalar(
        select(Delivery).where(Delivery.recording_id == recording.id).with_for_update()
    )
    if existing_delivery is not None and existing_delivery.status == "suppressed":
        db.delete(existing_delivery)
    db.commit()
    return recording_json(recording)


@app.get("/v1/recordings/{recording_id}/transcript")
def get_transcript(
    recording_id: uuid.UUID,
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    recording, _ = _authenticate_recording_access(db, recording_id, authorization)
    if recording.transcript_deleted_at:
        raise HTTPException(410, "Transcript retention expired")
    return export_data(db, recording)


class ProtocolDecisionInput(BaseModel):
    text: str = Field(default="", max_length=1500)
    timestamp: str | None = Field(default=None, max_length=32)
    offset_seconds: float | None = Field(default=None, ge=0.0, le=86400.0 * 3)


class ProtocolTopicInput(BaseModel):
    title: str = Field(default="", max_length=300)
    details: str = Field(default="", max_length=2000)
    timestamp: str | None = Field(default=None, max_length=32)
    offset_seconds: float | None = Field(default=None, ge=0.0, le=86400.0 * 3)


class ProtocolActionItemInput(BaseModel):
    owner: str = Field(default="Team", max_length=200)
    task: str = Field(default="", max_length=1000)
    due: str | None = Field(default=None, max_length=200)
    timestamp: str | None = Field(default=None, max_length=32)
    offset_seconds: float | None = Field(default=None, ge=0.0, le=86400.0 * 3)


class ProtocolSummaryInput(BaseModel):
    summary: str = Field(default="", max_length=10000)
    decisions: list[ProtocolDecisionInput] = Field(default_factory=list, max_length=64)
    topics: list[ProtocolTopicInput] = Field(default_factory=list, max_length=64)
    action_items: list[ProtocolActionItemInput] = Field(default_factory=list, max_length=128)


class ProtocolUpdateRequest(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    language: str | None = Field(default=None, max_length=200)
    notes: str | None = Field(default=None, max_length=20000)
    blend_notes_in_summary: bool | None = None
    template_id: str | None = Field(default=None, max_length=120)
    summary: ProtocolSummaryInput | None = None
    speaker_overrides: dict[str, str] | None = None
    term_replacements: dict[str, str] | None = None
    segment_edits: dict[str, str] | None = None
    opted_out_speakers: list[str] | None = None


def _apply_summary_update(
    db: Session, recording: Recording, meta: dict, summary_req: ProtocolSummaryInput
) -> None:
    current_export = export_data(db, recording)
    origin_utc = current_export.get("time_origin_utc")
    cur_segments = current_export.get("segments") or []
    cur_keyframes = current_export.get("keyframes") or []
    cleaned_summary_text = summary_req.summary.strip()

    cleaned_decisions: list[dict] = []
    for d in summary_req.decisions:
        d_txt = " ".join(d.text.split())
        if not d_txt:
            continue
        d_item: dict = {"text": d_txt}
        d_ts, d_off = resolve_citation_timestamp(
            d.timestamp,
            d.offset_seconds if not (d.timestamp or "").strip() else None,
            origin_utc=origin_utc,
            segments=cur_segments,
            keyframes=cur_keyframes,
        )
        if d_ts and d_off is not None:
            d_item["timestamp"] = d_ts
            d_item["offset_seconds"] = d_off
        cleaned_decisions.append(d_item)

    cleaned_topics: list[dict] = []
    for t in summary_req.topics:
        t_title = " ".join(t.title.split())
        t_details = " ".join(t.details.split())
        if not (t_title or t_details):
            continue
        t_item: dict = {"title": t_title, "details": t_details}
        t_ts, t_off = resolve_citation_timestamp(
            t.timestamp,
            t.offset_seconds if not (t.timestamp or "").strip() else None,
            origin_utc=origin_utc,
            segments=cur_segments,
            keyframes=cur_keyframes,
        )
        if t_ts and t_off is not None:
            t_item["timestamp"] = t_ts
            t_item["offset_seconds"] = t_off
        cleaned_topics.append(t_item)

    cleaned_actions: list[dict] = []
    for a in summary_req.action_items:
        task = " ".join(a.task.split())
        if not task:
            continue
        item: dict = {"owner": " ".join(a.owner.split()) or "Team", "task": task}
        due = " ".join((a.due or "").split())
        if due:
            item["due"] = due
        a_ts, a_off = resolve_citation_timestamp(
            a.timestamp,
            a.offset_seconds if not (a.timestamp or "").strip() else None,
            origin_utc=origin_utc,
            segments=cur_segments,
            keyframes=cur_keyframes,
        )
        if a_ts and a_off is not None:
            item["timestamp"] = a_ts
            item["offset_seconds"] = a_off
        cleaned_actions.append(item)

    if cleaned_summary_text or cleaned_decisions or cleaned_topics or cleaned_actions:
        raw_prev_summary = meta.get("summary")
        prev_summary: dict = raw_prev_summary if isinstance(raw_prev_summary, dict) else {}
        updated_summary: dict = {
            "summary": cleaned_summary_text,
            "decisions": cleaned_decisions,
            "topics": cleaned_topics,
            "action_items": cleaned_actions,
            "generated_at": datetime.now(UTC).isoformat(),
        }
        if prev_summary.get("template_id"):
            updated_summary["template_id"] = prev_summary["template_id"]
        if prev_summary.get("template_name"):
            updated_summary["template_name"] = prev_summary["template_name"]
        meta["summary"] = updated_summary
    else:
        meta.pop("summary", None)


def _apply_segment_edits(
    db: Session, recording: Recording, meta: dict, segment_edits: dict[str, str]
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


@app.patch("/v1/recordings/{recording_id}")
def update_recording_protocol(
    recording_id: uuid.UUID,
    body: ProtocolUpdateRequest,
    db: Db,
    principal: AuthPrincipal,
):
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording.metadata_deleted_at or recording.transcript_deleted_at:
        raise HTTPException(410, "Recording retention expired")
    resolved_template_id: str | None = None
    if body.template_id is not None:
        if body.template_id.strip():
            resolved_tpl = resolve_summary_template(db, body.template_id)
            if resolved_tpl is None:
                raise HTTPException(404, "Summary template not found")
            resolved_template_id = resolved_tpl.id
        else:
            resolved_template_id = ""
    meta = dict(recording.protocol_meta or {})
    try:
        meta = apply_protocol_metadata_fields(
            recording,
            meta,
            title=body.title,
            has_title=body.title is not None,
            language=body.language,
            has_language=body.language is not None,
            notes=body.notes,
            has_notes=body.notes is not None,
            blend_notes_in_summary=body.blend_notes_in_summary,
            template_id=resolved_template_id,
            has_template_id=body.template_id is not None,
            speaker_overrides=body.speaker_overrides,
            term_replacements=body.term_replacements,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    if body.summary is not None:
        _apply_summary_update(db, recording, meta, body.summary)
    if body.segment_edits is not None:
        _apply_segment_edits(db, recording, meta, body.segment_edits)
    if body.opted_out_speakers is not None:
        cleaned_opt_out: list[str] = []
        seen_opt_out: set[str] = set()
        for opt_item in body.opted_out_speakers[:64]:
            val = str(opt_item).strip()[:200]
            if val and val.lower() not in seen_opt_out:
                seen_opt_out.add(val.lower())
                cleaned_opt_out.append(val)
        meta["opted_out_speakers"] = cleaned_opt_out
        if cleaned_opt_out and body.summary is None:
            meta.pop("summary", None)
        invalidate_recording_rag_index(meta)
    elif any(
        field is not None
        for field in (
            body.title,
            body.notes,
            body.summary,
            body.speaker_overrides,
            body.term_replacements,
            body.segment_edits,
        )
    ):
        invalidate_recording_rag_index(meta)
    recording.protocol_meta = meta
    if body.opted_out_speakers is not None:
        purge_recording_rag_chunks(db, recording.id)
    if body.opted_out_speakers:
        purge_opted_out_transcript_segments(db, recording)
        purge_opted_out_keyframes(db, recording)
        purge_opted_out_audio_chunks(db, recording)
    db.commit()
    return export_data(db, recording)


@app.post("/v1/recordings/{recording_id}/summary")
def create_recording_summary(
    recording_id: uuid.UUID,
    db: Db,
    principal: AuthPrincipal,
    body: SummaryGenerateRequest | None = None,
):
    if not get_settings().llm_summary_configured():
        raise HTTPException(
            503, "KI-Zusammenfassung ist deaktiviert (WORTLAUT_ENABLE_LLM_SUMMARY=false)"
        )
    recording = db.get(Recording, recording_id)
    if recording is None or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording.transcript_deleted_at:
        raise HTTPException(410, "Transcript retention expired")
    req_template_id = body.template_id if body is not None else None
    try:
        summary = generate_protocol_summary(db, recording_id, template_id=req_template_id)
    except LookupError as exc:
        if type(exc) is LookupError:
            if str(exc) == "template_not_found":
                raise HTTPException(404, "Summary template not found") from None
            raise HTTPException(404, "Recording not found") from None
        raise HTTPException(
            502, f"KI-Zusammenfassung fehlgeschlagen ({type(exc).__name__})"
        ) from None
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None
    except Exception as exc:
        reason = (
            str(exc)
            if isinstance(exc, RuntimeError) and str(exc).startswith(("ollama_", "llm_"))
            else type(exc).__name__
        )
        raise HTTPException(502, f"KI-Zusammenfassung fehlgeschlagen ({reason})") from None
    try:
        fresh_rec = db.get(Recording, recording_id)
        if fresh_rec is not None:
            publish_protocol_link_to_calendar_events(db, fresh_rec)
            db.commit()
    except Exception:
        db.rollback()
    _AUDIT_LOGGER.info(
        "audit_event=summary.generate recording_id=%s template_id=%s principal_kind=%s "
        "principal_sub=%s principal_email=%s",
        _audit_safe(recording_id),
        _audit_safe(summary.get("template_id") or req_template_id or "default"),
        _audit_safe(principal.kind),
        _audit_safe(principal.sub),
        _audit_safe((principal.email or "-").lower()),
    )
    return {"summary": sanitize_summary_payload(summary)}


_QA_RATE_LIMITER = SlidingWindowRateLimiter(window_seconds=60.0, max_keys=1024)
_QA_RATE_LIMIT_PER_MINUTE = 15
_QA_FORBIDDEN_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class ProtocolAskRequest(BaseModel):
    question: str = Field(max_length=2000)
    recording_id: uuid.UUID | None = None
    provider: Provider | None = None

    @field_validator("question")
    @classmethod
    def _validate_question(cls, value: str) -> str:
        if _QA_FORBIDDEN_CONTROL_RE.search(value):
            raise ValueError("Question contains unsupported control characters.")
        cleaned = " ".join(value.split())
        if len(cleaned) < 2:
            raise ValueError("Question must be at least 2 characters long.")
        if len(cleaned) > 500:
            raise ValueError("Question must be at most 500 characters long.")
        return cleaned


@app.post("/v1/search/ask")
def ask_protocol_endpoint(
    body: ProtocolAskRequest,
    response: Response,
    db: Db,
    principal: AuthPrincipal,
):
    response.headers["Cache-Control"] = "no-store"
    started = time.monotonic()
    settings = get_settings()
    if not settings.llm_summary_configured():
        raise HTTPException(
            503,
            "KI-Protokollfragen sind deaktiviert (WORTLAUT_ENABLE_LLM_SUMMARY=false)",
        )

    if body.recording_id is not None:
        recording = db.get(Recording, body.recording_id)
        if (
            recording is None
            or recording.metadata_deleted_at is not None
            or not can_access_recording(db, principal, recording)
        ):
            raise HTTPException(404, "Recording not found")
        if recording.transcript_deleted_at is not None:
            raise HTTPException(410, "Transcript retention expired")
        if recording.processing != "completed":
            raise HTTPException(409, "Recording processing not completed")
        if not (recording.protocol_meta or {}).get("rag_indexed_model"):
            has_chunk = db.scalar(
                select(ProtocolChunk.id)
                .where(ProtocolChunk.recording_id == body.recording_id)
                .limit(1)
            )
            if has_chunk is None:
                db.rollback()
                duration_ms = int((time.monotonic() - started) * 1000)
                logging.getLogger("wortlaut").info(
                    "qa.ask status=%s duration_ms=%d",
                    "indexing_pending",
                    duration_ms,
                )
                _AUDIT_LOGGER.info(
                    "audit_event=rag.ask status=%s scope=%s recording_id=%s citation_count=%d "
                    "principal_kind=%s principal_sub=%s principal_email=%s duration_ms=%d",
                    "indexing_pending",
                    "recording",
                    _audit_safe(body.recording_id),
                    0,
                    _audit_safe(principal.kind),
                    _audit_safe(principal.sub),
                    _audit_safe((principal.email or "-").lower()),
                    duration_ms,
                )
                return {
                    "status": "indexing_pending",
                    "answer": "",
                    "citations": [],
                    "scanned_capped": False,
                    "lexical_only": False,
                }

    try:
        with qa_concurrency_slot():
            allowed, retry_after = _QA_RATE_LIMITER.check(
                principal_rate_key(principal),
                limit=_QA_RATE_LIMIT_PER_MINUTE,
            )
            if not allowed:
                raise HTTPException(
                    429,
                    "Zu viele KI-Anfragen. Bitte kurz warten.",
                    headers={"Retry-After": str(retry_after)},
                )
            search_result = search_protocol_chunks(
                db,
                principal,
                query=body.question,
                recording_id=body.recording_id,
                provider=None if body.recording_id is not None else body.provider,
                limit=10,
                settings=settings,
            )
            db.rollback()
            try:
                result = synthesize_protocol_answer(
                    question=body.question,
                    hits=search_result.hits,
                    settings=settings,
                )
            except Exception as exc:
                reason = (
                    str(exc)
                    if isinstance(exc, RuntimeError) and str(exc).startswith(("ollama_", "llm_"))
                    else type(exc).__name__
                )
                raise HTTPException(502, f"KI-Antwort fehlgeschlagen ({reason})") from None
    except LlmBusyError:
        raise HTTPException(
            503,
            "KI-Antworten sind derzeit ausgelastet. Bitte kurz warten.",
            headers={"Retry-After": "5"},
        ) from None

    result["scanned_capped"] = search_result.scanned_capped
    result["lexical_only"] = search_result.lexical_only
    duration_ms = int((time.monotonic() - started) * 1000)
    logging.getLogger("wortlaut").info(
        "qa.ask status=%s duration_ms=%d",
        result["status"],
        duration_ms,
    )
    _AUDIT_LOGGER.info(
        "audit_event=rag.ask status=%s scope=%s recording_id=%s citation_count=%d "
        "principal_kind=%s principal_sub=%s principal_email=%s duration_ms=%d",
        _audit_safe(result["status"]),
        "recording" if body.recording_id is not None else "archive",
        _audit_safe(body.recording_id) if body.recording_id is not None else "-",
        len(result.get("citations") or []),
        _audit_safe(principal.kind),
        _audit_safe(principal.sub),
        _audit_safe((principal.email or "-").lower()),
        duration_ms,
    )
    return result


@app.post("/v1/recordings/{recording_id}/calendar-link")
def link_recording_in_calendar(
    recording_id: uuid.UUID,
    db: Db,
    principal: AuthPrincipal,
):
    recording = db.get(Recording, recording_id)
    if recording is None or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording.transcript_deleted_at or recording.metadata_deleted_at:
        raise HTTPException(410, "Recording retention expired")
    if recording.processing != "completed":
        raise HTTPException(409, "Das Protokoll wird noch verarbeitet.")
    res = publish_protocol_link_to_calendar_events(db, recording, force_empty_audio=True)
    db.commit()
    if res["status"] == "no_matching_calendar_event":
        raise HTTPException(
            404,
            "Kein passender Google- oder Microsoft-365-Kalendereintrag "
            "für diese Besprechung gefunden.",
        )
    if res["status"] == "error":
        err = res.get("error") or "calendar_update_failed"
        if err == "insufficient_calendar_write_scope":
            raise HTTPException(
                403,
                "Kalender-Berechtigung ist noch auf Read-Only gesetzt. "
                "Bitte verbinden Sie Ihren Kalender im Tab „Kalender“ einmalig neu, "
                "um das Eintragen von Protokoll-Links zu aktivieren.",
            )
        if err == "calendar_event_not_editable_by_guest":
            raise HTTPException(
                403,
                "Dieser Kalendereintrag lässt das Bearbeiten der Beschreibung "
                "durch Gäste nicht zu.",
            )
        raise HTTPException(502, "Kalendereintrag konnte nicht aktualisiert werden.")
    return res


@app.get("/v1/recordings/{recording_id}/audio-snippet")
def get_audio_snippet(
    recording_id: uuid.UUID,
    db: Db,
    start: Annotated[float, Query(ge=0.0)] = 0.0,
    end: Annotated[float, Query(ge=0.1)] = 5.0,
    stream_id: Annotated[str | None, Query(max_length=120)] = None,
    authorization: Annotated[str | None, Header()] = None,
):
    recording, _ = _authenticate_recording_access(db, recording_id, authorization)
    try:
        wav_bytes = extract_audio_snippet_wav(db, recording, stream_id, start, end)
    except LookupError as exc:
        raise HTTPException(404, f"Audio-Ausschnitt nicht verfügbar ({exc})") from None
    return Response(
        wav_bytes,
        media_type="audio/wav",
        headers={"Cache-Control": "private, max-age=300"},
    )


@app.get("/v1/recordings/{recording_id}/keyframes/{keyframe_id}.png")
def get_recording_keyframe_png(
    recording_id: uuid.UUID,
    keyframe_id: uuid.UUID,
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    recording, _ = _authenticate_recording_access(db, recording_id, authorization)
    if recording.transcript_deleted_at or recording.metadata_deleted_at:
        raise HTTPException(410, "Transcript retention expired")
    kf = db.get(RecordingKeyframe, keyframe_id)
    if (
        kf is None
        or kf.recording_id != recording.id
        or kf.deleted_at is not None
        or not kf.object_key
        or is_keyframe_opted_out(db, recording, kf)
    ):
        raise HTTPException(404, "Keyframe not found")
    try:
        png_bytes = get_storage().read(kf.object_key)
    except ClientError as exc:
        code = str(exc.response.get("Error", {}).get("Code") or "")
        if code in ("NoSuchKey", "404"):
            raise HTTPException(404, "Keyframe not found") from None
        raise HTTPException(502, "Storage read failed") from None
    except ObjectConflict:
        raise HTTPException(502, "Invalid keyframe object integrity") from None
    if hashlib.sha256(png_bytes).hexdigest() != kf.sha256:
        raise HTTPException(502, "Invalid keyframe object integrity")
    return Response(
        png_bytes,
        media_type="image/png",
        headers={
            "Cache-Control": "private, max-age=3600",
            "Content-Security-Policy": "default-src 'none'",
        },
    )


@app.delete("/v1/recordings/{recording_id}/keyframes/{keyframe_id}")
def delete_recording_keyframe(
    recording_id: uuid.UUID,
    keyframe_id: uuid.UUID,
    db: Db,
    principal: AuthPrincipal,
):
    recording = db.scalar(select(Recording).where(Recording.id == recording_id).with_for_update())
    if recording is None or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording.transcript_deleted_at or recording.metadata_deleted_at:
        raise HTTPException(410, "Transcript retention expired")
    kf = db.scalar(
        select(RecordingKeyframe)
        .where(
            RecordingKeyframe.id == keyframe_id,
            RecordingKeyframe.recording_id == recording.id,
        )
        .with_for_update()
    )
    if kf is None or kf.deleted_at is not None:
        raise HTTPException(404, "Keyframe not found")
    object_key = kf.object_key
    kf_id = kf.id
    kf.deleted_at = datetime.now(UTC)
    kf.participant_name = None
    kf_key = str(kf_id)
    meta = dict(recording.protocol_meta or {})
    if isinstance(meta.get("keyframe_context"), dict):
        ctx_copy = dict(meta["keyframe_context"])
        ctx_copy.pop(kf_key, None)
        meta["keyframe_context"] = ctx_copy
    if isinstance(meta.get("keyframe_context_claims"), dict):
        claims_copy = dict(meta["keyframe_context_claims"])
        claims_copy.pop(kf_key, None)
        if claims_copy:
            meta["keyframe_context_claims"] = claims_copy
        else:
            meta.pop("keyframe_context_claims", None)
    invalidate_recording_rag_index(meta)
    recording.protocol_meta = meta
    purge_recording_rag_chunks(db, recording.id, keyframe_id=kf_id)
    db.commit()
    if object_key and get_settings().s3_access_key and get_settings().s3_secret_key:
        try:
            get_storage().delete_object(object_key)
        except (BotoCoreError, ClientError) as exc:
            logging.getLogger(__name__).warning(
                "Deferred S3 keyframe delete after API tombstone for %s: %s",
                kf_id,
                exc,
            )
        else:
            locked_kf = db.scalar(
                select(RecordingKeyframe).where(RecordingKeyframe.id == kf_id).with_for_update()
            )
            if locked_kf is not None and locked_kf.object_key == object_key:
                locked_kf.object_key = ""
                db.commit()
    elif object_key:
        locked_kf = db.scalar(
            select(RecordingKeyframe).where(RecordingKeyframe.id == kf_id).with_for_update()
        )
        if locked_kf is not None:
            locked_kf.object_key = ""
            db.commit()
    return Response(status_code=204)


@app.get("/v1/recordings/{recording_id}/exports/{format}")
def get_export(
    recording_id: uuid.UUID,
    format: Literal["txt", "vtt", "json", "md"],
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    recording, _ = _authenticate_recording_access(db, recording_id, authorization)
    if recording.processing not in ("completed", "failed"):
        raise HTTPException(409, "Processing is still pending")
    if recording.transcript_deleted_at:
        raise HTTPException(410, "Transcript retention expired")
    content, media_type = render_export(export_data(db, recording), format)
    return Response(
        content,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="wortlaut-{recording.id}.{format}"',
            "Cache-Control": "private, no-store",
        },
    )
