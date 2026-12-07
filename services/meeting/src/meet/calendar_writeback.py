"""Protocol link and summary writeback to Google Calendar and Microsoft 365 events."""

import logging
import re
import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from html import escape
from typing import Any

import httpx
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from meet.models import (
    AsrJob,
    Attempt,
    AudioStream,
    CalendarConnection,
    CalendarSyncedEvent,
    Recording,
    TranscriptSegment,
)
from meet.reader_tokens import chat_reader_token
from meet.settings import get_settings

PROTOCOL_MARKER_START = "--- meet Wortprotokoll ---"
PROTOCOL_MARKER_END = "--- Ende meet Wortprotokoll ---"
HTML_MARKER_START = "<!-- meet-protocol-start -->"
HTML_MARKER_END = "<!-- meet-protocol-end -->"

_CALENDAR_SUMMARY_MAX_CHARS = 500


def _sanitize_calendar_summary_text(summary_text: str | None) -> str | None:
    """Sanitize LLM-generated summary text before writing to external calendar invites."""
    from meet.llm import sanitize_llm_plain_text

    # Strip control characters and external URLs/links so spoken/slide prompt injections
    # cannot plant phishing links into calendar descriptions shared with external attendees.
    cleaned = sanitize_llm_plain_text(
        summary_text,
        max_chars=_CALENDAR_SUMMARY_MAX_CHARS,
        preserve_newlines=False,
    )
    return cleaned or None


def _inject_protocol_block_plain(
    existing: str, protocol_url: str, summary_text: str | None = None
) -> str:
    lines = [
        PROTOCOL_MARKER_START,
        "📝 meet Wortprotokoll",
        f"Protokoll & Audio-Prüfung: {protocol_url}",
    ]
    safe_summary = _sanitize_calendar_summary_text(summary_text)
    if safe_summary:
        lines.append(f"Zusammenfassung: {safe_summary}")
    lines.append(PROTOCOL_MARKER_END)
    block = "\n".join(lines)

    raw = existing or ""
    if HTML_MARKER_START in raw and HTML_MARKER_END in raw:
        pattern = re.compile(
            re.escape(HTML_MARKER_START) + r".*?" + re.escape(HTML_MARKER_END),
            re.DOTALL,
        )
        raw = pattern.sub("", raw).rstrip()
    if PROTOCOL_MARKER_START in raw and PROTOCOL_MARKER_END in raw:
        pattern = re.compile(
            re.escape(PROTOCOL_MARKER_START) + r".*?" + re.escape(PROTOCOL_MARKER_END),
            re.DOTALL,
        )
        return pattern.sub(lambda _: block, raw)
    base = raw.rstrip()
    if not base:
        return block
    return f"{base}\n\n{block}"


def _inject_protocol_block_html(
    existing: str, protocol_url: str, summary_text: str | None = None
) -> str:
    safe_url = escape(protocol_url, quote=True)
    summary_html = ""
    safe_summary = _sanitize_calendar_summary_text(summary_text)
    if safe_summary:
        safe_sum = escape(safe_summary)
        summary_html = f"<br><span><strong>Zusammenfassung:</strong> {safe_sum}</span>"
    block = (
        f"{HTML_MARKER_START}"
        f"<hr>"
        f"<p><strong>📝 meet Wortprotokoll</strong><br>"
        f'Protokoll &amp; Audio-Prüfung: <a href="{safe_url}">{safe_url}</a>'
        f"{summary_html}<br>"
        f"<small>{PROTOCOL_MARKER_END}</small></p>"
        f"{HTML_MARKER_END}"
    )

    raw = existing or ""
    if PROTOCOL_MARKER_START in raw and PROTOCOL_MARKER_END in raw:
        pattern = re.compile(
            re.escape(PROTOCOL_MARKER_START) + r".*?" + re.escape(PROTOCOL_MARKER_END),
            re.DOTALL,
        )
        raw = pattern.sub("", raw).rstrip()
    if HTML_MARKER_START in raw and HTML_MARKER_END in raw:
        pattern = re.compile(
            re.escape(HTML_MARKER_START) + r".*?" + re.escape(HTML_MARKER_END),
            re.DOTALL,
        )
        return pattern.sub(lambda _: block, raw)
    sanitized_html_pattern = re.compile(
        r"(?:<hr\s*/?>\s*)?<p[^>]*>\s*<strong>📝 meet Wortprotokoll</strong>.*?"
        + re.escape(PROTOCOL_MARKER_END)
        + r"\s*</small>\s*</p>",
        re.DOTALL | re.IGNORECASE,
    )
    if sanitized_html_pattern.search(raw):
        return sanitized_html_pattern.sub(lambda _: block, raw)
    body_close = re.search(r"</body\s*>", raw, re.IGNORECASE)
    if body_close:
        idx = body_close.start()
        return f"{raw[:idx]}{block}{raw[idx:]}"
    base = raw.rstrip()
    if not base:
        return block
    return f"{base}\n{block}"


def _is_insufficient_scope_response(resp: httpx.Response) -> bool:
    if resp.status_code != 403:
        return False
    body_lower = (resp.text or "").lower()
    return "forbiddenfornonorganizer" not in body_lower and "cannotchange" not in body_lower


def _format_google_event_description(
    current_desc: str, protocol_url: str, summary_text: str | None
) -> str:
    looks_html = bool(
        re.search(r"<(a|br|p|div|hr|ul|li)\b", current_desc, re.IGNORECASE)
        or HTML_MARKER_START in current_desc
    )
    return (
        _inject_protocol_block_html(current_desc, protocol_url, summary_text)
        if looks_html
        else _inject_protocol_block_plain(current_desc, protocol_url, summary_text)
    )


def build_protocol_reader_url(recording: Recording | None) -> str | None:
    if (
        recording is None
        or recording.cancelled_at is not None
        or recording.metadata_deleted_at is not None
        or recording.transcript_deleted_at is not None
        or recording.processing != "completed"
    ):
        return None
    cred = chat_reader_token(recording)
    if not cred:
        return None
    sig = cred.removeprefix("meet-read-")
    base_url = get_settings().public_base_url()
    return f"{base_url}/ui#view=meetings&id={recording.id}&token=meet-read-{recording.id}.{sig}"


def _retry_pending_protocol_writebacks(
    db: Session,
    connection_id: uuid.UUID,
    *,
    publish_fn: Callable[[Session, Recording], dict],
) -> int:
    candidate_rows = db.scalars(
        select(Recording)
        .join(CalendarSyncedEvent, CalendarSyncedEvent.recording_id == Recording.id)
        .where(
            CalendarSyncedEvent.connection_id == connection_id,
            CalendarSyncedEvent.status == "confirmed",
            Recording.processing == "completed",
            Recording.cancelled_at.is_(None),
            Recording.metadata_deleted_at.is_(None),
            Recording.transcript_deleted_at.is_(None),
        )
        .order_by(Recording.starts_at.desc())
        .limit(25)
    ).all()
    retry_ids: list[uuid.UUID] = []
    seen: set[uuid.UUID] = set()
    for rec in candidate_rows:
        if rec.id in seen:
            continue
        seen.add(rec.id)
        meta = rec.protocol_meta if isinstance(rec.protocol_meta, dict) else {}
        if (
            not meta.get("calendar_link_synced_at")
            and meta.get("calendar_link_error") == "insufficient_calendar_write_scope"
        ):
            retry_ids.append(rec.id)
    # Release read transaction before issuing outbound HTTP PATCH calls.
    db.rollback()
    linked_count = 0
    for rec_id in retry_ids:
        try:
            rec = db.get(Recording, rec_id)
            if rec is None:
                db.rollback()
                continue
            res = publish_fn(db, rec)
            db.commit()
            if res.get("status") == "linked":
                linked_count += 1
        except Exception:
            db.rollback()
    return linked_count


def publish_protocol_link_to_calendar_events(
    db: Session,
    recording: Recording,
    *,
    force_empty_audio: bool = False,
    snapshot_fn: Callable[[CalendarConnection], Any],
    ensure_access_token: Callable[[Any, datetime], str],
    classify_error: Callable[[Exception, str], str],
    provider_factory: Callable[[str], Any],
) -> dict:
    protocol_url = build_protocol_reader_url(recording)
    if not protocol_url:
        return {"updated_events": 0, "status": "not_ready", "protocol_url": None}

    meta = dict(recording.protocol_meta or {})
    summary_obj = meta.get("summary")
    summary_text = (
        str(summary_obj.get("summary") or "").strip() if isinstance(summary_obj, dict) else None
    )

    if not force_empty_audio:
        has_content = bool(summary_text) or bool(
            db.scalar(
                select(TranscriptSegment.id)
                .join(AsrJob, AsrJob.id == TranscriptSegment.id)
                .join(AudioStream, AudioStream.id == AsrJob.stream_id)
                .join(Attempt, Attempt.id == AudioStream.attempt_id)
                .where(Attempt.recording_id == recording.id)
                .limit(1)
            )
        )
        if not has_content:
            return {"updated_events": 0, "status": "no_audio_content", "protocol_url": protocol_url}

    now = datetime.now(UTC)
    events = db.scalars(
        select(CalendarSyncedEvent)
        .where(
            CalendarSyncedEvent.status == "confirmed",
            or_(
                CalendarSyncedEvent.recording_id == recording.id,
                (
                    (CalendarSyncedEvent.meeting_url == recording.meeting_url)
                    & (CalendarSyncedEvent.starts_at <= recording.ends_at + timedelta(hours=1))
                    & (CalendarSyncedEvent.ends_at >= recording.starts_at - timedelta(hours=1))
                ),
            ),
        )
        .order_by(
            CalendarSyncedEvent.is_self_organized.desc(),
            CalendarSyncedEvent.id.asc(),
        )
    ).all()

    if not events:
        return {
            "updated_events": 0,
            "status": "no_matching_calendar_event",
            "protocol_url": protocol_url,
        }

    # Prepare connection snapshots before releasing DB locks during external HTTP PATCH calls.
    conn_snaps: dict[uuid.UUID, Any] = {}
    for ev in events:
        if ev.connection_id not in conn_snaps:
            conn_row = db.get(CalendarConnection, ev.connection_id)
            if conn_row is not None:
                conn_snaps[ev.connection_id] = snapshot_fn(conn_row)

    rec_id = recording.id
    updated_count = 0
    organizer_patched = False
    last_error: str | None = None
    last_error_provider: str | None = None
    event_ids_to_link = [ev.id for ev in events if ev.recording_id is None]

    for ev in events:
        if organizer_patched and not ev.is_self_organized:
            continue
        snap = conn_snaps.get(ev.connection_id)
        if snap is None:
            continue
        try:
            access_token = ensure_access_token(snap, now)
            provider = provider_factory(snap.provider)
            shared_updated = provider.write_protocol_link(
                ev, access_token, protocol_url, summary_text
            )
            updated_count += 1
            if shared_updated or ev.is_self_organized:
                organizer_patched = True
        except Exception as exc:
            err_code = classify_error(exc, "calendar_update_failed")
            last_error = err_code
            last_error_provider = snap.provider
            logging.getLogger("meet").warning(
                "calendar_protocol_link_failed recording=%s event=%s error=%s type=%s",
                rec_id,
                ev.id,
                err_code,
                type(exc).__name__,
            )

    # Lock in canonical order: CalendarConnection -> CalendarSyncedEvent -> Recording
    for cid in sorted(conn_snaps):
        snap = conn_snaps[cid]
        conn_locked = db.scalar(
            select(CalendarConnection)
            .where(CalendarConnection.id == cid)
            .with_for_update(key_share=True)
        )
        if conn_locked is not None:
            if snap.encrypted_access_token != conn_locked.encrypted_access_token:
                conn_locked.encrypted_access_token = snap.encrypted_access_token
            if snap.encrypted_refresh_token != conn_locked.encrypted_refresh_token:
                conn_locked.encrypted_refresh_token = snap.encrypted_refresh_token
            if snap.token_expires_at != conn_locked.token_expires_at:
                conn_locked.token_expires_at = snap.token_expires_at

    if event_ids_to_link:
        locked_events = db.scalars(
            select(CalendarSyncedEvent)
            .where(CalendarSyncedEvent.id.in_(event_ids_to_link))
            .order_by(CalendarSyncedEvent.id.asc())
            .with_for_update()
        ).all()
        for lev in locked_events:
            if lev.recording_id is None:
                lev.recording_id = rec_id

    locked_rec = db.scalar(select(Recording).where(Recording.id == rec_id).with_for_update())
    target_rec = locked_rec or recording
    fresh_meta = dict(target_rec.protocol_meta or {})
    if updated_count > 0:
        fresh_meta["calendar_link_synced_at"] = now.isoformat()
        fresh_meta.pop("calendar_link_error", None)
        fresh_meta.pop("calendar_link_provider", None)
        target_rec.protocol_meta = fresh_meta
        return {
            "updated_events": updated_count,
            "status": "linked",
            "protocol_url": protocol_url,
            "calendar_link_synced_at": fresh_meta["calendar_link_synced_at"],
        }

    if last_error:
        fresh_meta["calendar_link_error"] = last_error
        if last_error_provider in ("google", "microsoft"):
            fresh_meta["calendar_link_provider"] = last_error_provider
        target_rec.protocol_meta = fresh_meta
    return {
        "updated_events": 0,
        "status": "error",
        "error": last_error or "calendar_update_failed",
        "protocol_url": protocol_url,
    }
