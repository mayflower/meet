"""Calendar OAuth/ICS sync and custom summary template routes."""

import logging
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from starlette.concurrency import run_in_threadpool

from wortlaut.audit import audit_safe as _audit_safe
from wortlaut.calendar import import_mail
from wortlaut.calendar_oauth import (
    CalendarOAuthProvider,
    CalendarToggleScope,
    apply_synced_events,
    connection_json,
    exchange_calendar_oauth_code,
    fetch_connection_events_unlocked,
    get_previous_series_context,
    other_active_event_shares_inviter,
    snapshot_connection,
    synced_event_json,
    toggle_synced_event,
    update_calendar_connection_settings,
    update_synced_event_template,
)
from wortlaut.controller import request_cancellation
from wortlaut.domain import query_calendar_overview
from wortlaut.exports import generate_protocol_summary, sanitize_summary_payload
from wortlaut.models import (
    CalendarConnection,
    CalendarSeriesRule,
    CalendarSyncedEvent,
    Recording,
)
from wortlaut.oidc import can_access_recording
from wortlaut.routes.deps import AuthPrincipal, Db
from wortlaut.settings import get_settings
from wortlaut.templates import (
    create_summary_template,
    delete_summary_template,
    list_summary_templates,
    update_summary_template,
    validate_template_draft,
)
from wortlaut.validation import add_inviter_email, normalize_routable_email, remove_inviter_email

router = APIRouter()


class CalendarOAuthExchangeRequest(BaseModel):
    provider: CalendarOAuthProvider
    code: str = Field(min_length=1, max_length=2048)
    code_verifier: str = Field(min_length=43, max_length=256)
    redirect_uri: str = Field(min_length=1, max_length=1024)


class CalendarEventToggleRequest(BaseModel):
    enabled: bool
    scope: CalendarToggleScope = "event"


class CalendarConnectionUpdateRequest(BaseModel):
    skip_private_events: bool | None = None
    skip_one_on_one: bool | None = None


class CalendarEventTemplateRequest(BaseModel):
    template_id: str | None = Field(default=None, max_length=120)
    scope: CalendarToggleScope = "event"


class SummaryTemplateSectionInput(BaseModel):
    title: str = Field(min_length=1, max_length=80)
    instruction: str = Field(min_length=1, max_length=400)


class SummaryTemplateCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    when_to_use: str = Field(default="", max_length=300)
    auto_select: bool = False
    summary_guidance: str = Field(default="", max_length=300)
    sections: list[SummaryTemplateSectionInput] = Field(min_length=1, max_length=8)
    slug: str | None = Field(default=None, max_length=80)


class SummaryTemplateUpdateRequest(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    when_to_use: str | None = Field(default=None, max_length=300)
    auto_select: bool | None = None
    summary_guidance: str | None = Field(default=None, max_length=300)
    sections: list[SummaryTemplateSectionInput] | None = Field(default=None, max_length=8)


class SummaryTemplatePreviewRequest(BaseModel):
    recording_id: uuid.UUID
    name: str = Field(min_length=1, max_length=80)
    when_to_use: str = Field(default="", max_length=300)
    auto_select: bool = False
    summary_guidance: str = Field(default="", max_length=300)
    sections: list[SummaryTemplateSectionInput] = Field(min_length=1, max_length=8)


@router.post("/v1/calendar/messages")
async def import_calendar_message(request: Request, db: Db, principal: AuthPrincipal):
    raw = bytearray()
    async for part in request.stream():
        raw.extend(part)
        if len(raw) > get_settings().max_mail_bytes:
            raise HTTPException(413, "Mail exceeds size limit")
    result = await run_in_threadpool(import_mail, db, bytes(raw))
    if principal.kind == "user" and principal.email:
        rec_ids = sorted(
            {uuid.UUID(str(item["recording_id"])) for item in result if item.get("recording_id")}
        )
        if rec_ids:
            locked_recs = db.scalars(
                select(Recording)
                .where(Recording.id.in_(rec_ids))
                .order_by(Recording.id.asc())
                .with_for_update()
            ).all()
            for rec in locked_recs:
                if not rec.owner_email:
                    rec.owner_sub = principal.sub
                    rec.owner_email = principal.email.lower()
                meta = dict(rec.protocol_meta or {})
                if principal.name and principal.name.strip():
                    meta.setdefault("owner_name", " ".join(principal.name.split())[:120])
                rec.protocol_meta = add_inviter_email(meta, principal.email)
    db.commit()
    return {"events": result}


@router.get("/v1/calendar")
def calendar_status(db: Db, principal: AuthPrincipal):
    return query_calendar_overview(db, principal, datetime.now(UTC))


@router.post("/v1/calendar/oauth/exchange")
def calendar_oauth_exchange(
    body: CalendarOAuthExchangeRequest,
    db: Db,
    response: Response,
    principal: AuthPrincipal,
):
    response.headers["Cache-Control"] = "no-store"
    return exchange_calendar_oauth_code(
        db=db,
        principal=principal,
        provider=body.provider,
        code=body.code,
        code_verifier=body.code_verifier,
        redirect_uri=body.redirect_uri,
    )


@router.post("/v1/calendar/oauth/connections/{connection_id}/sync")
def calendar_oauth_sync_now(connection_id: uuid.UUID, db: Db, principal: AuthPrincipal):
    conn_peek = db.get(CalendarConnection, connection_id)
    if conn_peek is None:
        raise HTTPException(404, "Calendar connection not found")
    user_email = (principal.email or "operator@local").lower()
    if not principal.is_admin and conn_peek.owner_email.lower() != user_email:
        raise HTTPException(404, "Calendar connection not found")
    snap = snapshot_connection(conn_peek)
    db.rollback()
    now = datetime.now(UTC)
    raw_events, updated_snap, sync_error = fetch_connection_events_unlocked(snap, now)
    conn = db.scalar(
        select(CalendarConnection)
        .where(CalendarConnection.id == connection_id)
        .with_for_update(key_share=True)
    )
    if conn is None:
        raise HTTPException(404, "Calendar connection not found")
    synced = apply_synced_events(db, conn, raw_events, updated_snap, sync_error, now)
    series_rule_map = {
        r.series_id: r
        for r in db.scalars(
            select(CalendarSeriesRule).where(CalendarSeriesRule.connection_id == conn.id)
        ).all()
    }
    linked_rec_ids = [ev.recording_id for ev in synced if ev.recording_id]
    rec_by_id = (
        {
            r.id: r
            for r in db.scalars(select(Recording).where(Recording.id.in_(linked_rec_ids))).all()
        }
        if linked_rec_ids
        else {}
    )
    db.commit()
    return {
        "connection": connection_json(conn),
        "synced_events": [
            synced_event_json(
                ev,
                rec_by_id.get(ev.recording_id) if ev.recording_id else None,
                conn=conn,
                series_rule=series_rule_map.get(ev.series_id) if ev.series_id else None,
            )
            for ev in synced
        ],
    }


@router.patch("/v1/calendar/oauth/connections/{connection_id}")
def calendar_oauth_update_connection(
    connection_id: uuid.UUID,
    body: CalendarConnectionUpdateRequest,
    db: Db,
    principal: AuthPrincipal,
):
    return update_calendar_connection_settings(
        db,
        principal,
        connection_id,
        skip_private_events=body.skip_private_events,
        skip_one_on_one=body.skip_one_on_one,
    )


@router.delete("/v1/calendar/oauth/connections/{connection_id}")
def calendar_oauth_disconnect(connection_id: uuid.UUID, db: Db, principal: AuthPrincipal):
    conn = db.scalar(
        select(CalendarConnection).where(CalendarConnection.id == connection_id).with_for_update()
    )
    if conn is None:
        raise HTTPException(404, "Calendar connection not found")
    user_email = (principal.email or "operator@local").lower()
    if not principal.is_admin and conn.owner_email.lower() != user_email:
        raise HTTPException(404, "Calendar connection not found")
    now = datetime.now(UTC)
    linked_events = db.scalars(
        select(CalendarSyncedEvent)
        .where(CalendarSyncedEvent.connection_id == conn.id)
        .order_by(CalendarSyncedEvent.id.asc())
        .with_for_update()
    ).all()
    inviter_raw = (
        conn.account_email
        if (conn.owner_email or "").strip().lower() == "operator@local"
        else conn.owner_email
    )
    inviter_norm = normalize_routable_email(inviter_raw)
    linked_rec_ids = sorted({ev.recording_id for ev in linked_events if ev.recording_id})
    locked_recs = (
        db.scalars(
            select(Recording)
            .where(Recording.id.in_(linked_rec_ids))
            .order_by(Recording.id.asc())
            .with_for_update()
        ).all()
        if linked_rec_ids
        else []
    )
    for rec in locked_recs:
        if (
            rec.participation != "ended"
            and inviter_norm
            and not other_active_event_shares_inviter(
                db, rec.id, inviter_norm, exclude_connection_id=conn.id
            )
        ):
            rec.protocol_meta = remove_inviter_email(rec.protocol_meta, inviter_norm)
        if rec.participation == "scheduled" and rec.cancelled_at is None:
            other_active = db.scalar(
                select(CalendarSyncedEvent.id)
                .where(
                    CalendarSyncedEvent.recording_id == rec.id,
                    CalendarSyncedEvent.connection_id != conn.id,
                    CalendarSyncedEvent.status == "confirmed",
                    CalendarSyncedEvent.auto_record.is_(True),
                )
                .limit(1)
            )
            if other_active is None:
                request_cancellation(rec, now)
    db.execute(delete(CalendarSyncedEvent).where(CalendarSyncedEvent.connection_id == conn.id))
    db.delete(conn)
    db.commit()
    return {"deleted": True, "id": str(connection_id)}


@router.post("/v1/calendar/oauth/events/{event_id}/toggle")
def calendar_oauth_toggle_event(
    event_id: uuid.UUID,
    body: CalendarEventToggleRequest,
    db: Db,
    principal: AuthPrincipal,
):
    return toggle_synced_event(db, principal, event_id, body.enabled, scope=body.scope)


@router.get("/v1/calendar/oauth/events/{event_id}/previous-context")
def calendar_oauth_previous_context(
    event_id: uuid.UUID,
    db: Db,
    principal: AuthPrincipal,
):
    return get_previous_series_context(db, principal, event_id)


@router.patch("/v1/calendar/oauth/events/{event_id}/template")
def calendar_oauth_update_event_template(
    event_id: uuid.UUID,
    body: CalendarEventTemplateRequest,
    db: Db,
    principal: AuthPrincipal,
):
    return update_synced_event_template(db, principal, event_id, body.template_id, scope=body.scope)


@router.get("/v1/summary-templates")
def get_summary_templates_endpoint(
    db: Db,
    principal: AuthPrincipal,
    lang: str | None = None,
):
    from wortlaut.languages import normalize_ui_locale

    effective_lang = normalize_ui_locale(lang, default=get_settings().default_locale)
    return list_summary_templates(db, principal, lang=effective_lang)


@router.post("/v1/summary-templates")
def create_summary_template_endpoint(
    body: SummaryTemplateCreateRequest,
    db: Db,
    principal: AuthPrincipal,
):
    return create_summary_template(
        db,
        principal,
        name=body.name,
        when_to_use=body.when_to_use,
        auto_select=body.auto_select,
        summary_guidance=body.summary_guidance,
        sections=[s.model_dump() for s in body.sections],
        slug=body.slug,
    )


_AUDIT_LOGGER = logging.getLogger("wortlaut.audit")


@router.post("/v1/summary-templates/preview")
def preview_summary_template_endpoint(
    body: SummaryTemplatePreviewRequest,
    db: Db,
    principal: AuthPrincipal,
):
    if not get_settings().llm_summary_configured():
        raise HTTPException(
            503, "KI-Zusammenfassung ist deaktiviert (WORTLAUT_ENABLE_LLM_SUMMARY=false)"
        )
    recording = db.get(Recording, body.recording_id)
    if recording is None or not can_access_recording(db, principal, recording):
        raise HTTPException(404, "Recording not found")
    if recording.transcript_deleted_at:
        raise HTTPException(410, "Transcript retention expired")
    draft = validate_template_draft(
        name=body.name,
        when_to_use=body.when_to_use,
        auto_select=body.auto_select,
        summary_guidance=body.summary_guidance,
        sections=[s.model_dump() for s in body.sections],
    )
    try:
        summary = generate_protocol_summary(
            db,
            body.recording_id,
            draft_template=draft,
            dry_run=True,
        )
    except LookupError as exc:
        if type(exc) is LookupError:
            raise HTTPException(404, "Recording not found") from None
        raise HTTPException(502, f"Vorlagen-Vorschau fehlgeschlagen ({type(exc).__name__})") from (
            None
        )
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None
    except Exception as exc:
        reason = (
            str(exc)
            if isinstance(exc, RuntimeError) and str(exc).startswith(("ollama_", "llm_"))
            else type(exc).__name__
        )
        raise HTTPException(502, f"Vorlagen-Vorschau fehlgeschlagen ({reason})") from None
    _AUDIT_LOGGER.info(
        "audit_event=template.preview recording_id=%s principal_kind=%s "
        "principal_sub=%s principal_email=%s",
        _audit_safe(body.recording_id),
        _audit_safe(principal.kind),
        _audit_safe(principal.sub),
        _audit_safe((principal.email or "-").lower()),
    )
    return {"summary": sanitize_summary_payload(summary)}


@router.patch("/v1/summary-templates/{template_id}")
def update_summary_template_endpoint(
    template_id: str,
    body: SummaryTemplateUpdateRequest,
    db: Db,
    principal: AuthPrincipal,
):
    return update_summary_template(
        db,
        principal,
        template_id,
        name=body.name,
        when_to_use=body.when_to_use,
        auto_select=body.auto_select,
        summary_guidance=body.summary_guidance,
        sections=[s.model_dump() for s in body.sections] if body.sections is not None else None,
    )


@router.delete("/v1/summary-templates/{template_id}")
def delete_summary_template_endpoint(
    template_id: str,
    db: Db,
    principal: AuthPrincipal,
):
    return delete_summary_template(db, principal, template_id)
