"""OAuth2 Calendar Integration for Google Calendar & Microsoft Graph."""

import base64
import hashlib
import html
import logging
import re
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from html import escape
from typing import Literal
from urllib.parse import quote, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
import jwt
from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from fastapi import HTTPException
from sqlalchemy import delete, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from wortlaut.controller import request_cancellation
from wortlaut.exports import chat_reader_token, sanitize_summary_payload
from wortlaut.ingest import capacity_reached
from wortlaut.models import (
    AsrJob,
    Attempt,
    AudioStream,
    CalendarConnection,
    CalendarSeriesRule,
    CalendarSyncedEvent,
    Delivery,
    Recording,
    TranscriptSegment,
)
from wortlaut.oidc import Principal, can_access_recording
from wortlaut.settings import derive_subkey, get_settings
from wortlaut.validation import (
    add_inviter_email,
    extract_calendar_agenda,
    normalize_meeting_url,
    normalize_routable_email,
    remove_inviter_email,
    unwrap_conference_redirect,
)

CalendarOAuthProvider = Literal["google", "microsoft"]
CalendarToggleScope = Literal["event", "series"]

GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"  # noqa: S105
GOOGLE_CALENDARS_BASE_URL = "https://www.googleapis.com/calendar/v3/calendars"
GOOGLE_CALENDAR_EVENTS_URL = f"{GOOGLE_CALENDARS_BASE_URL}/primary/events"
GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo"


def _microsoft_token_url(tenant_id: str) -> str:
    tenant = (tenant_id or "common").strip()
    return f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"


MICROSOFT_CALENDAR_VIEW_URL = "https://graph.microsoft.com/v1.0/me/calendarView"
MICROSOFT_EVENTS_URL = "https://graph.microsoft.com/v1.0/me/events"
MICROSOFT_ME_URL = "https://graph.microsoft.com/v1.0/me"


def _fernet() -> MultiFernet:
    settings = get_settings()
    primary = Fernet(
        base64.urlsafe_b64encode(
            derive_subkey(b"calendar-oauth-fernet-v1", use_encryption_secret=True)
        )
    )
    fernets = [primary]
    if settings.encryption_key is not None:
        fernets.append(
            Fernet(
                base64.urlsafe_b64encode(
                    derive_subkey(b"calendar-oauth-fernet-v1", use_encryption_secret=False)
                )
            )
        )
    api_secret = settings.api_token.get_secret_value().encode("utf-8")
    legacy_digest = hashlib.sha256(b"wortlaut-cal-oauth-v1:" + api_secret).digest()
    fernets.append(Fernet(base64.urlsafe_b64encode(legacy_digest)))
    return MultiFernet(fernets)


def encrypt_secret(plain: str) -> str:
    return _fernet().encrypt(plain.encode("utf-8")).decode("ascii")


def decrypt_secret(token: str) -> str:
    try:
        return _fernet().decrypt(token.encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        raise ValueError("stored_oauth_token_invalid") from exc


def extract_conference_target(texts: list[str]) -> tuple[str, str] | None:
    """Find the first valid Google Meet, Microsoft Teams, Cisco Webex, or Zoom join link."""
    for content in texts:
        if not content:
            continue
        decoded_content = html.unescape(content)
        for candidate in re.findall(r'https://[^\s<>"\']+', decoded_content):
            candidate = unwrap_conference_redirect(candidate.rstrip(".,;)>]"))
            try:
                provider, target = normalize_meeting_url(candidate)
            except ValueError:
                continue
            path = urlsplit(target).path.lower()
            if (
                provider in ("google_meet", "teams", "zoom")
                or path.startswith(("/meet/", "/m/", "/join/", "/wbxmjs/"))
                or re.match(r"^/webappng/sites/[^/]+/meeting/", path)
                or path.endswith("/j.php")
            ):
                return provider, target
    return None


def _parse_iso_datetime(value: str | None, default_tz: str | None = None) -> datetime | None:
    if not value or "T" not in value:
        return None
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        tz = UTC
        if default_tz and default_tz.upper() != "UTC":
            try:
                tz = ZoneInfo(default_tz)
            except ZoneInfoNotFoundError, ValueError:
                tz = UTC
        dt = dt.replace(tzinfo=tz)
    return dt.astimezone(UTC)


def _decode_jwt_email(id_token: str | None) -> str | None:
    if not id_token or id_token.count(".") != 2:
        return None
    try:
        claims = jwt.decode(
            id_token,
            options={"verify_signature": False, "verify_exp": False, "verify_aud": False},
        )
        if not isinstance(claims, dict):
            return None
        for key in ("email", "preferred_username", "upn"):
            val = claims.get(key)
            if isinstance(val, str) and "@" in val:
                return val.strip().lower()
    except jwt.PyJWTError:
        return None
    return None


def _effective_owner_email(principal: Principal) -> str:
    if principal.email:
        return principal.email.strip().lower()
    return "operator@local"


def connection_json(conn: CalendarConnection) -> dict:
    return {
        "id": str(conn.id),
        "provider": conn.provider,
        "account_email": conn.account_email,
        "owner_email": conn.owner_email,
        "last_synced_at": conn.last_synced_at.isoformat() if conn.last_synced_at else None,
        "sync_error": conn.sync_error,
        "skip_private_events": bool(getattr(conn, "skip_private_events", False)),
        "skip_one_on_one": bool(getattr(conn, "skip_one_on_one", False)),
        "created_at": conn.created_at.isoformat() if conn.created_at else None,
    }


def _series_rule_applies(
    series_rule: CalendarSeriesRule | None,
    starts_at: datetime | None,
) -> bool:
    if series_rule is None or series_rule.auto_record is None:
        return False
    if series_rule.effective_from is not None and starts_at is not None:
        return starts_at >= series_rule.effective_from
    return True


def _compute_event_auto_record(
    conn: CalendarConnection,
    *,
    default_auto_record: bool,
    is_private: bool,
    attendee_count: int | None,
    user_override: bool | None,
    series_rule: CalendarSeriesRule | None,
    starts_at: datetime | None = None,
) -> tuple[bool, str | None]:
    """Evaluate effective auto-record state and optional skip reason in deterministic precedence."""
    if user_override is not None:
        return bool(user_override), None
    if _series_rule_applies(series_rule, starts_at) and series_rule is not None:
        return bool(series_rule.auto_record), (None if series_rule.auto_record else "series_muted")
    if getattr(conn, "skip_private_events", False) and is_private:
        return False, "private"
    if (
        getattr(conn, "skip_one_on_one", False)
        and attendee_count is not None
        and attendee_count <= 2
    ):
        return False, "one_on_one"
    return bool(default_auto_record), None


def _resolve_event_skip_reason(
    ev: CalendarSyncedEvent,
    conn: CalendarConnection | None,
    series_rule: CalendarSeriesRule | None,
) -> str | None:
    if ev.auto_record or ev.user_override is not None:
        return None
    if (
        _series_rule_applies(series_rule, ev.starts_at)
        and series_rule is not None
        and series_rule.auto_record is False
    ):
        return "series_muted"
    if conn is not None:
        if getattr(conn, "skip_private_events", False) and ev.is_private:
            return "private"
        if (
            getattr(conn, "skip_one_on_one", False)
            and ev.attendee_count is not None
            and ev.attendee_count <= 2
        ):
            return "one_on_one"
    return None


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
    sig = cred.removeprefix("wortlaut-read-")
    base_url = get_settings().public_base_url()
    return f"{base_url}/ui#view=meetings&id={recording.id}&token=wortlaut-read-{recording.id}.{sig}"


def synced_event_json(
    ev: CalendarSyncedEvent,
    recording: Recording | None = None,
    *,
    conn: CalendarConnection | None = None,
    series_rule: CalendarSeriesRule | None = None,
    include_protocol_url: bool = True,
) -> dict:
    protocol_url: str | None = None
    calendar_link_synced_at: str | None = None
    calendar_link_error: str | None = None
    if recording is not None:
        rec_active = recording.cancelled_at is None and recording.metadata_deleted_at is None
        rec_id = str(recording.id) if rec_active else None
        rec_part = recording.participation if rec_active else None
        rec_proc = recording.processing if rec_active else None
        if rec_active:
            if include_protocol_url:
                protocol_url = build_protocol_reader_url(recording)
            meta = recording.protocol_meta if isinstance(recording.protocol_meta, dict) else {}
            calendar_link_synced_at = meta.get("calendar_link_synced_at")
            calendar_link_error = meta.get("calendar_link_error")
    else:
        rec_id = str(ev.recording_id) if ev.recording_id else None
        rec_part = "scheduled" if ev.recording_id else None
        rec_proc = None
    return {
        "id": str(ev.id),
        "connection_id": str(ev.connection_id),
        "calendar_provider": ev.calendar_provider,
        "external_event_id": ev.external_event_id,
        "series_id": ev.series_id,
        "is_private": bool(ev.is_private),
        "attendee_count": ev.attendee_count,
        "template_id": ev.template_id or (series_rule.template_id if series_rule else None),
        "title": ev.title,
        "starts_at": ev.starts_at.isoformat(),
        "ends_at": ev.ends_at.isoformat(),
        "organizer_email": ev.organizer_email,
        "is_self_organized": ev.is_self_organized,
        "meeting_provider": ev.meeting_provider,
        "meeting_url": ev.meeting_url,
        "status": ev.status,
        "auto_record": ev.auto_record,
        "user_override": ev.user_override,
        "series_auto_record": (
            series_rule.auto_record
            if _series_rule_applies(series_rule, ev.starts_at) and series_rule is not None
            else None
        ),
        "skip_reason": _resolve_event_skip_reason(ev, conn, series_rule),
        "recording_id": rec_id,
        "recording_participation": rec_part,
        "recording_processing": rec_proc,
        "protocol_url": protocol_url,
        "calendar_link_synced_at": calendar_link_synced_at,
        "calendar_link_error": calendar_link_error,
    }


def exchange_calendar_oauth_code(
    db: Session,
    principal: Principal,
    provider: CalendarOAuthProvider,
    code: str,
    code_verifier: str,
    redirect_uri: str,
) -> dict:
    settings = get_settings()
    if provider == "google":
        if not settings.google_calendar_client_id or not settings.google_calendar_client_secret:
            raise HTTPException(503, "google_calendar_oauth_not_configured")
        token_url = GOOGLE_TOKEN_URL
        form = {
            "grant_type": "authorization_code",
            "client_id": settings.google_calendar_client_id,
            "client_secret": settings.google_calendar_client_secret.get_secret_value(),
            "code": code,
            "code_verifier": code_verifier,
            "redirect_uri": redirect_uri,
        }
    elif provider == "microsoft":
        if not settings.microsoft_calendar_client_id:
            raise HTTPException(503, "microsoft_calendar_oauth_not_configured")
        token_url = _microsoft_token_url(settings.microsoft_calendar_tenant_id)
        form = {
            "grant_type": "authorization_code",
            "client_id": settings.microsoft_calendar_client_id,
            "code": code,
            "code_verifier": code_verifier,
            "redirect_uri": redirect_uri,
        }
        if settings.microsoft_calendar_client_secret:
            form["client_secret"] = settings.microsoft_calendar_client_secret.get_secret_value()
    else:
        raise HTTPException(400, "Unsupported calendar OAuth provider")

    req_headers = {"Accept": "application/json"}
    if provider == "microsoft" and not settings.microsoft_calendar_client_secret:
        origin = f"{urlsplit(redirect_uri).scheme}://{urlsplit(redirect_uri).netloc}"
        req_headers["Origin"] = origin

    try:
        resp = httpx.post(
            token_url,
            data=form,
            headers=req_headers,
            timeout=10.0,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(
            502, f"Calendar OAuth token endpoint unreachable: {type(exc).__name__}"
        ) from None

    if resp.status_code != 200:
        err_msg = "Calendar OAuth code exchange rejected"
        try:
            err_body = resp.json()
            desc = err_body.get("error_description") or err_body.get("error")
            if isinstance(desc, str) and desc.strip():
                err_msg = f"{err_msg}: {desc.strip()[:240]}"
        except Exception:
            logging.getLogger("wortlaut.calendar_oauth").debug(
                "calendar_oauth_error_body_unparseable status=%s", resp.status_code
            )
        raise HTTPException(401, err_msg)

    token_data = resp.json()
    access_token = token_data.get("access_token")
    raw_refresh = token_data.get("refresh_token")
    new_refresh = (
        raw_refresh.strip() if isinstance(raw_refresh, str) and raw_refresh.strip() else None
    )
    if not access_token or not isinstance(access_token, str):
        raise HTTPException(401, "Calendar OAuth response missing access_token")

    expires_in = int(token_data.get("expires_in", 3600))
    account_email = _decode_jwt_email(token_data.get("id_token"))

    if not account_email:
        account_email = _fetch_account_email(provider, access_token)
    if not account_email:
        account_email = _effective_owner_email(principal)

    owner_email = _effective_owner_email(principal)
    now = datetime.now(UTC)
    conn = db.scalar(
        select(CalendarConnection)
        .where(
            CalendarConnection.owner_email == owner_email,
            CalendarConnection.provider == provider,
            CalendarConnection.account_email == account_email,
        )
        .with_for_update(key_share=True)
    )
    if conn is None:
        if not new_refresh:
            raise HTTPException(
                400,
                "Calendar OAuth response missing refresh_token; please grant offline access.",
            )
        conn = CalendarConnection(
            owner_sub=principal.sub,
            owner_email=owner_email,
            provider=provider,
            account_email=account_email,
            encrypted_refresh_token=encrypt_secret(new_refresh),
            encrypted_access_token=encrypt_secret(access_token),
            token_expires_at=now + timedelta(seconds=max(60, expires_in - 60)),
        )
        db.add(conn)
        db.flush()
    else:
        conn.owner_sub = principal.sub or conn.owner_sub
        if new_refresh:
            conn.encrypted_refresh_token = encrypt_secret(new_refresh)
        conn.encrypted_access_token = encrypt_secret(access_token)
        conn.token_expires_at = now + timedelta(seconds=max(60, expires_in - 60))
        conn.sync_error = None
        db.flush()

    conn_id = conn.id
    synced_events = sync_connection(db, conn, now=now)
    db.commit()

    _retry_pending_protocol_writebacks(db, conn_id)

    refreshed_conn = db.get(CalendarConnection, conn_id) or conn
    synced_event_ids = [ev.id for ev in synced_events]
    refreshed_events = (
        db.scalars(
            select(CalendarSyncedEvent)
            .where(CalendarSyncedEvent.id.in_(synced_event_ids))
            .order_by(CalendarSyncedEvent.starts_at.asc())
        ).all()
        if synced_event_ids
        else []
    )
    linked_rec_ids = [ev.recording_id for ev in refreshed_events if ev.recording_id]
    rec_by_id = (
        {
            r.id: r
            for r in db.scalars(select(Recording).where(Recording.id.in_(linked_rec_ids))).all()
        }
        if linked_rec_ids
        else {}
    )
    series_rule_map = {
        r.series_id: r
        for r in db.scalars(
            select(CalendarSeriesRule).where(CalendarSeriesRule.connection_id == conn_id)
        ).all()
    }
    return {
        "connection": connection_json(refreshed_conn),
        "synced_events": [
            synced_event_json(
                ev,
                rec_by_id.get(ev.recording_id) if ev.recording_id else None,
                conn=refreshed_conn,
                series_rule=series_rule_map.get(ev.series_id) if ev.series_id else None,
            )
            for ev in refreshed_events
        ],
    }


def _fetch_account_email(provider: CalendarOAuthProvider, access_token: str) -> str | None:
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
    try:
        if provider == "google":
            r = httpx.get(GOOGLE_USERINFO_URL, headers=headers, timeout=8.0)
            if r.status_code == 200:
                email = r.json().get("email")
                if isinstance(email, str) and "@" in email:
                    return email.strip().lower()
        else:
            r = httpx.get(
                f"{MICROSOFT_ME_URL}?$select=mail,userPrincipalName",
                headers=headers,
                timeout=8.0,
            )
            if r.status_code == 200:
                body = r.json()
                for key in ("mail", "userPrincipalName"):
                    val = body.get(key)
                    if isinstance(val, str) and "@" in val:
                        return val.strip().lower()
    except httpx.HTTPError:
        pass
    return None


@dataclass
class ConnectionSnapshot:
    id: uuid.UUID
    provider: str
    owner_email: str
    account_email: str
    encrypted_access_token: str | None
    encrypted_refresh_token: str
    token_expires_at: datetime | None


def snapshot_connection(conn: CalendarConnection) -> ConnectionSnapshot:
    return ConnectionSnapshot(
        id=conn.id,
        provider=conn.provider,
        owner_email=conn.owner_email,
        account_email=conn.account_email,
        encrypted_access_token=conn.encrypted_access_token,
        encrypted_refresh_token=conn.encrypted_refresh_token,
        token_expires_at=conn.token_expires_at,
    )


def _ensure_access_token(conn: CalendarConnection | ConnectionSnapshot, now: datetime) -> str:
    if (
        conn.encrypted_access_token
        and conn.token_expires_at
        and conn.token_expires_at > now + timedelta(seconds=30)
    ):
        return decrypt_secret(conn.encrypted_access_token)

    settings = get_settings()
    refresh_token = decrypt_secret(conn.encrypted_refresh_token)
    if conn.provider == "google":
        if not settings.google_calendar_client_id or not settings.google_calendar_client_secret:
            raise ValueError("google_calendar_oauth_not_configured")
        token_url = GOOGLE_TOKEN_URL
        form = {
            "grant_type": "refresh_token",
            "client_id": settings.google_calendar_client_id,
            "client_secret": settings.google_calendar_client_secret.get_secret_value(),
            "refresh_token": refresh_token,
        }
    else:
        if not settings.microsoft_calendar_client_id:
            raise ValueError("microsoft_calendar_oauth_not_configured")
        token_url = _microsoft_token_url(settings.microsoft_calendar_tenant_id)
        form = {
            "grant_type": "refresh_token",
            "client_id": settings.microsoft_calendar_client_id,
            "refresh_token": refresh_token,
        }
        if settings.microsoft_calendar_client_secret:
            form["client_secret"] = settings.microsoft_calendar_client_secret.get_secret_value()

    resp = httpx.post(
        token_url,
        data=form,
        headers={"Accept": "application/json"},
        timeout=10.0,
    )
    if resp.status_code != 200:
        raise ValueError("oauth_token_refresh_failed")
    body = resp.json()
    access_token = body.get("access_token")
    if not access_token:
        raise ValueError("oauth_token_refresh_missing_access_token")
    expires_in = int(body.get("expires_in", 3600))
    conn.encrypted_access_token = encrypt_secret(access_token)
    if body.get("refresh_token"):
        conn.encrypted_refresh_token = encrypt_secret(body["refresh_token"])
    conn.token_expires_at = now + timedelta(seconds=max(60, expires_in - 60))
    return access_token


_MAX_CALENDAR_SYNC_PAGES = 20


class _EventPageList(list):
    """List of parsed calendar events carrying whether upstream pagination hit the page cap."""

    def __init__(self, iterable=(), *, truncated: bool = False):
        super().__init__(iterable)
        self.truncated = truncated


def _fetch_provider_events(
    conn: CalendarConnection | ConnectionSnapshot,
    access_token: str,
    window_start: datetime,
    window_end: datetime,
) -> list[dict]:
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
    if conn.provider == "google":
        all_items: list[dict] = []
        page_token: str | None = None
        truncated = False
        for page_idx in range(_MAX_CALENDAR_SYNC_PAGES):
            params: dict[str, str] = {
                "singleEvents": "true",
                "orderBy": "startTime",
                "timeMin": window_start.isoformat(),
                "timeMax": window_end.isoformat(),
                "maxResults": "250",
            }
            if page_token:
                params["pageToken"] = page_token
            resp = httpx.get(
                GOOGLE_CALENDAR_EVENTS_URL,
                params=params,
                headers=headers,
                timeout=12.0,
            )
            if resp.status_code != 200:
                raise ValueError(f"google_calendar_http_{resp.status_code}")
            body = resp.json()
            all_items.extend(body.get("items") or [])
            next_tok = body.get("nextPageToken")
            if not isinstance(next_tok, str) or not next_tok.strip():
                break
            page_token = next_tok.strip()
            if page_idx == _MAX_CALENDAR_SYNC_PAGES - 1:
                truncated = True
        out = _EventPageList(_parse_google_items(conn, all_items))
        out.truncated = truncated
        return out

    all_ms_items: list[dict] = []
    next_url: str | None = MICROSOFT_CALENDAR_VIEW_URL
    ms_params: dict[str, str] | None = {
        "startDateTime": window_start.isoformat(),
        "endDateTime": window_end.isoformat(),
        "$top": "250",
    }
    truncated = False
    for page_idx in range(_MAX_CALENDAR_SYNC_PAGES):
        resp = httpx.get(
            next_url,
            params=ms_params,
            headers={**headers, "Prefer": 'outlook.timezone="UTC"'},
            timeout=12.0,
        )
        if resp.status_code != 200:
            raise ValueError(f"microsoft_calendar_http_{resp.status_code}")
        body = resp.json()
        all_ms_items.extend(body.get("value") or [])
        raw_next = body.get("@odata.nextLink")
        if not isinstance(raw_next, str) or not raw_next.strip():
            break
        parsed_next = urlsplit(raw_next.strip())
        if parsed_next.scheme != "https" or parsed_next.hostname != "graph.microsoft.com":
            break
        next_url = raw_next.strip()
        ms_params = None
        if page_idx == _MAX_CALENDAR_SYNC_PAGES - 1:
            truncated = True
    out = _EventPageList(_parse_microsoft_items(conn, all_ms_items))
    out.truncated = truncated
    return out


_NOTETAKER_BOT_RE = re.compile(
    r"\b("
    r"fireflies(\.ai)?|otter(\.ai)?|read\.ai|fathom(\.video)?|tl;dv|tldv(\.io)?|"
    r"meetgeek(\.ai)?|fellow(\.app)?|avoma(\.com)?|sembly(\.ai)?|supernormal(\.com)?|"
    r"grain(\.com)?|krisp(\.ai)?|tactiq(\.io)?|airgram(\.io)?|notta(\.ai)?|nyota(\.ai)?|"
    r"circleback(\.ai)?|sonnet(\.ai)?|bluedot(\.hq)?|granola(\.ai)?|wortlaut(\.cloud)?|"
    r"notetaker|note[\s_-]*taker|meeting[\s_-]*bot|ai[\s_-]*notetaker"
    r")\b",
    re.IGNORECASE,
)


def is_notetaker_bot(email: str | None = None, display_name: str | None = None) -> bool:
    return any(val and _NOTETAKER_BOT_RE.search(val) for val in (email, display_name))


def _parse_google_items(
    conn: CalendarConnection | ConnectionSnapshot, items: list[dict]
) -> list[dict]:
    parsed = []
    self_emails = {conn.owner_email.lower(), conn.account_email.lower()}
    for item in items:
        ext_id = str(item.get("id") or "").strip()
        if not ext_id:
            continue
        status = "cancelled" if item.get("status") == "cancelled" else "confirmed"
        start_obj = item.get("start") or {}
        end_obj = item.get("end") or {}
        starts_at = _parse_iso_datetime(start_obj.get("dateTime"), start_obj.get("timeZone"))
        ends_at = _parse_iso_datetime(end_obj.get("dateTime"), end_obj.get("timeZone"))
        if (
            not starts_at
            or not ends_at
            or ends_at <= starts_at
            or (ends_at - starts_at) > timedelta(hours=8)
        ):
            continue
        candidates: list[str] = []
        if isinstance(item.get("hangoutLink"), str):
            candidates.append(item["hangoutLink"])
        conf_data = item.get("conferenceData") or {}
        candidates.extend(
            ep["uri"]
            for ep in (conf_data.get("entryPoints") or [])
            if isinstance(ep, dict) and isinstance(ep.get("uri"), str)
        )
        candidates.extend(
            item[field] for field in ("location", "description") if isinstance(item.get(field), str)
        )
        target = extract_conference_target(candidates)
        if not target:
            continue
        meeting_provider, meeting_url = target
        org = item.get("organizer") or {}
        org_email = str(org.get("email") or "").strip().lower() or None
        is_self = (org_email in self_emails) if org_email else bool(org.get("self"))
        raw_attendees = item.get("attendees") or []
        other_attendees = [
            a
            for a in raw_attendees
            if isinstance(a, dict)
            and not a.get("resource")
            and (
                str(a.get("email") or "").strip().lower() not in self_emails
                if a.get("email")
                else not a.get("self")
            )
            and not is_notetaker_bot(str(a.get("email") or ""), str(a.get("displayName") or ""))
        ]
        if is_self and not other_attendees:
            continue
        has_confirmed_attendee = any(
            str(a.get("responseStatus") or "") in ("accepted", "tentative") for a in other_attendees
        )
        attendee_emails = sorted(
            {
                *(e for e in self_emails if "@" in e),
                *([org_email] if org_email and "@" in org_email else []),
                *(
                    str(a.get("email") or "").strip().lower()
                    for a in other_attendees
                    if "@" in str(a.get("email") or "")
                ),
            }
        )
        attendee_names = sorted(
            {
                clean_n
                for raw_n in (
                    org.get("displayName"),
                    *(a.get("displayName") for a in raw_attendees if isinstance(a, dict)),
                )
                if isinstance(raw_n, str)
                and (clean_n := " ".join(raw_n.split())[:80])
                and "@" not in clean_n
                and not is_notetaker_bot("", clean_n)
            }
        )
        title = " ".join(str(item.get("summary") or "").split())[:200] or None
        agenda = extract_calendar_agenda(
            item.get("description") if isinstance(item.get("description"), str) else None
        )
        series_id = str(item.get("recurringEventId") or "").strip()[:512] or None
        visibility = str(item.get("visibility") or "").strip().lower()
        is_private = visibility in ("private", "confidential")
        other_emails = {
            str(a.get("email") or "").strip().lower()
            for a in other_attendees
            if str(a.get("email") or "").strip()
        }
        organizer_extra = (
            1
            if not is_self
            and org_email
            and org_email not in self_emails
            and org_email not in other_emails
            and not is_notetaker_bot(org_email, str(org.get("displayName") or ""))
            else 0
        )
        attendee_count = 1 + len(other_attendees) + organizer_extra
        parsed.append(
            {
                "external_event_id": ext_id[:512],
                "ical_uid": str(item.get("iCalUID") or "")[:512] or None,
                "series_id": series_id,
                "is_private": is_private,
                "attendee_count": attendee_count,
                "title": title,
                "agenda": agenda,
                "starts_at": starts_at,
                "ends_at": ends_at,
                "organizer_email": org_email,
                "attendee_emails": attendee_emails,
                "attendee_names": attendee_names,
                "is_self_organized": is_self,
                "default_auto_record": is_self and has_confirmed_attendee,
                "meeting_provider": meeting_provider,
                "meeting_url": meeting_url,
                "status": status,
            }
        )
    return parsed


def _parse_microsoft_items(
    conn: CalendarConnection | ConnectionSnapshot, items: list[dict]
) -> list[dict]:
    parsed = []
    self_emails = {conn.owner_email.lower(), conn.account_email.lower()}
    for item in items:
        ext_id = str(item.get("id") or "").strip()
        if not ext_id:
            continue
        status = "cancelled" if item.get("isCancelled") else "confirmed"
        start_obj = item.get("start") or {}
        end_obj = item.get("end") or {}
        starts_at = _parse_iso_datetime(start_obj.get("dateTime"), start_obj.get("timeZone"))
        ends_at = _parse_iso_datetime(end_obj.get("dateTime"), end_obj.get("timeZone"))
        if (
            not starts_at
            or not ends_at
            or ends_at <= starts_at
            or (ends_at - starts_at) > timedelta(hours=8)
        ):
            continue
        candidates: list[str] = []
        online = item.get("onlineMeeting") or {}
        if isinstance(online.get("joinUrl"), str):
            candidates.append(online["joinUrl"])
        if isinstance(item.get("onlineMeetingUrl"), str):
            candidates.append(item["onlineMeetingUrl"])
        loc = item.get("location") or {}
        if isinstance(loc.get("displayName"), str):
            candidates.append(loc["displayName"])
        body = item.get("body") or {}
        if isinstance(body.get("content"), str):
            candidates.append(body["content"])
        if isinstance(item.get("bodyPreview"), str):
            candidates.append(item["bodyPreview"])
        target = extract_conference_target(candidates)
        if not target:
            continue
        meeting_provider, meeting_url = target
        org = (item.get("organizer") or {}).get("emailAddress") or {}
        org_email = str(org.get("address") or "").strip().lower() or None
        is_self = (org_email in self_emails) if org_email else bool(item.get("isOrganizer"))
        raw_attendees = item.get("attendees") or []
        other_attendees = [
            a
            for a in raw_attendees
            if isinstance(a, dict)
            and str(a.get("type") or "").lower() != "resource"
            and str(((a.get("emailAddress") or {}).get("address")) or "").strip().lower()
            not in self_emails
            and not is_notetaker_bot(
                str(((a.get("emailAddress") or {}).get("address")) or ""),
                str(((a.get("emailAddress") or {}).get("name")) or ""),
            )
        ]
        if is_self and not other_attendees:
            continue
        has_confirmed_attendee = any(
            str(((a.get("status") or {}).get("response")) or "")
            in ("accepted", "tentativelyAccepted")
            for a in other_attendees
        )
        attendee_emails = sorted(
            {
                *(e for e in self_emails if "@" in e),
                *([org_email] if org_email and "@" in org_email else []),
                *(
                    str(((a.get("emailAddress") or {}).get("address")) or "").strip().lower()
                    for a in other_attendees
                    if "@" in str(((a.get("emailAddress") or {}).get("address")) or "")
                ),
            }
        )
        attendee_names = sorted(
            {
                clean_n
                for raw_n in (
                    org.get("name"),
                    *(
                        ((a.get("emailAddress") or {}).get("name"))
                        for a in raw_attendees
                        if isinstance(a, dict)
                    ),
                )
                if isinstance(raw_n, str)
                and (clean_n := " ".join(raw_n.split())[:80])
                and "@" not in clean_n
                and not is_notetaker_bot("", clean_n)
            }
        )
        title = " ".join(str(item.get("subject") or "").split())[:200] or None
        body_content = body.get("content")
        raw_ms_desc = (
            body_content
            if isinstance(body_content, str) and body_content.strip()
            else (item.get("bodyPreview") if isinstance(item.get("bodyPreview"), str) else None)
        )
        agenda = extract_calendar_agenda(raw_ms_desc)
        series_id = str(item.get("seriesMasterId") or "").strip()[:512] or None
        sensitivity = str(item.get("sensitivity") or "").strip().lower()
        is_private = sensitivity in ("private", "confidential")
        other_emails = {
            str(((a.get("emailAddress") or {}).get("address")) or "").strip().lower()
            for a in other_attendees
            if str(((a.get("emailAddress") or {}).get("address")) or "").strip()
        }
        organizer_extra = (
            1
            if not is_self
            and org_email
            and org_email not in self_emails
            and org_email not in other_emails
            and not is_notetaker_bot(org_email, str(org.get("name") or ""))
            else 0
        )
        attendee_count = 1 + len(other_attendees) + organizer_extra
        parsed.append(
            {
                "external_event_id": ext_id[:512],
                "ical_uid": str(item.get("iCalUId") or "")[:512] or None,
                "series_id": series_id,
                "is_private": is_private,
                "attendee_count": attendee_count,
                "title": title,
                "agenda": agenda,
                "starts_at": starts_at,
                "ends_at": ends_at,
                "organizer_email": org_email,
                "attendee_emails": attendee_emails,
                "attendee_names": attendee_names,
                "is_self_organized": is_self,
                "default_auto_record": is_self and has_confirmed_attendee,
                "meeting_provider": meeting_provider,
                "meeting_url": meeting_url,
                "status": status,
            }
        )
    return parsed


def _merge_recording_attendees(
    recording: Recording,
    emails: list[str] | set[str],
    names: list[str] | set[str] | None = None,
    agenda: str | None = None,
) -> None:
    clean = {str(e).strip().lower() for e in emails if e and "@" in str(e)}
    clean_names = {
        cn
        for n in (names or ())
        if isinstance(n, str) and (cn := " ".join(n.split())[:80]) and "@" not in cn
    }
    clean_agenda = (
        " ".join(agenda.split())[:240] if isinstance(agenda, str) and agenda.strip() else ""
    )
    if not clean and not clean_names and not clean_agenda:
        return
    meta = dict(recording.protocol_meta or {})
    changed = False
    if clean:
        existing = {
            str(e).strip().lower()
            for e in (meta.get("attendee_emails") or [])
            if e and "@" in str(e)
        }
        merged = sorted(existing | clean)
        if merged != meta.get("attendee_emails"):
            meta["attendee_emails"] = merged
            changed = True
    if clean_names:
        opted_out_low = {
            str(x).strip().lower() for x in (meta.get("opted_out_speakers") or []) if str(x).strip()
        }
        existing_names = {
            " ".join(str(n).split())[:80]
            for n in (meta.get("attendee_names") or [])
            if isinstance(n, str) and " ".join(str(n).split())
        }
        merged_names = sorted(
            n for n in (existing_names | clean_names) if n.lower() not in opted_out_low
        )[:32]
        if merged_names != meta.get("attendee_names"):
            meta["attendee_names"] = merged_names
            changed = True
    if clean_agenda and meta.get("calendar_agenda") != clean_agenda:
        meta["calendar_agenda"] = clean_agenda
        changed = True
    if changed:
        recording.protocol_meta = meta


def _resolve_event_inviter_email(
    db: Session,
    ev: CalendarSyncedEvent,
    conn: CalendarConnection | None = None,
) -> str | None:
    if (ev.owner_email or "").strip().lower() == "operator@local":
        resolved_conn = (
            conn
            if conn is not None and conn.id == ev.connection_id
            else db.get(CalendarConnection, ev.connection_id)
        )
        return resolved_conn.account_email if resolved_conn is not None else None
    return ev.owner_email


def other_active_event_shares_inviter(
    db: Session,
    recording_id: uuid.UUID,
    normalized_email: str,
    *,
    exclude_event_id: uuid.UUID | None = None,
    exclude_connection_id: uuid.UUID | None = None,
) -> bool:
    stmt = select(CalendarSyncedEvent).where(
        CalendarSyncedEvent.recording_id == recording_id,
        CalendarSyncedEvent.status == "confirmed",
        CalendarSyncedEvent.auto_record.is_(True),
    )
    if exclude_event_id is not None:
        stmt = stmt.where(CalendarSyncedEvent.id != exclude_event_id)
    if exclude_connection_id is not None:
        stmt = stmt.where(CalendarSyncedEvent.connection_id != exclude_connection_id)
    for other in db.scalars(stmt).all():
        if normalize_routable_email(_resolve_event_inviter_email(db, other)) == normalized_email:
            return True
    return False


def _find_canonical_meeting_recording(
    db: Session, ev: CalendarSyncedEvent, *, for_update: bool = True
) -> Recording | None:
    if not ev.meeting_provider or not ev.meeting_url:
        return None
    stmt = (
        select(Recording)
        .where(
            Recording.provider == ev.meeting_provider,
            Recording.meeting_url == ev.meeting_url,
            Recording.metadata_deleted_at.is_(None),
            Recording.cancelled_at.is_(None),
            Recording.participation != "ended",
            Recording.starts_at < ev.ends_at,
            Recording.ends_at > ev.starts_at,
        )
        .order_by(
            Recording.active_attempt_id.is_not(None).desc(),
            Recording.starts_at.asc(),
            Recording.id.asc(),
        )
        .limit(1)
    )
    if for_update:
        stmt = stmt.with_for_update()
    return db.scalar(stmt)


def _lock_reconcile_recordings(
    db: Session,
    ev: CalendarSyncedEvent,
    *,
    should_record: bool,
    is_future: bool,
) -> tuple[Recording | None, Recording | None]:
    if not (should_record and is_future):
        recording = (
            db.scalar(select(Recording).where(Recording.id == ev.recording_id).with_for_update())
            if ev.recording_id
            else None
        )
        return recording, None
    if not ev.recording_id:
        return None, _find_canonical_meeting_recording(db, ev, for_update=True)
    cand = _find_canonical_meeting_recording(db, ev, for_update=False)
    lock_ids = sorted({ev.recording_id, *([cand.id] if cand is not None else [])})
    locked = {
        r.id: r
        for r in db.scalars(
            select(Recording)
            .where(Recording.id.in_(lock_ids))
            .order_by(Recording.id.asc())
            .with_for_update()
        ).all()
    }
    recording = locked.get(ev.recording_id)
    cand_locked = locked.get(cand.id) if cand is not None else None
    canonical = (
        cand_locked
        if (
            cand_locked is not None
            and cand_locked.provider == ev.meeting_provider
            and cand_locked.meeting_url == ev.meeting_url
            and cand_locked.metadata_deleted_at is None
            and cand_locked.cancelled_at is None
            and cand_locked.participation != "ended"
            and cand_locked.starts_at < ev.ends_at
            and cand_locked.ends_at > ev.starts_at
        )
        else None
    )
    return recording, canonical


def _merge_superseded_recording(
    db: Session,
    ev: CalendarSyncedEvent,
    recording: Recording,
    canonical: Recording,
    now: datetime,
    agenda: str | None,
) -> Recording:
    prev_meta = recording.protocol_meta if isinstance(recording.protocol_meta, dict) else {}
    prev_emails = list(prev_meta.get("attendee_emails") or [])
    prev_names = list(prev_meta.get("attendee_names") or [])
    prev_agenda = prev_meta.get("calendar_agenda")
    _merge_recording_attendees(canonical, prev_emails, prev_names, agenda=agenda or prev_agenda)
    canon_meta = canonical.protocol_meta
    if "inviter_emails" in prev_meta and isinstance(prev_meta.get("inviter_emails"), list):
        for prev_inv in prev_meta["inviter_emails"]:
            canon_meta = add_inviter_email(canon_meta, prev_inv)
    elif recording.owner_email:
        canon_meta = add_inviter_email(canon_meta, recording.owner_email)
    if canon_meta != canonical.protocol_meta:
        canonical.protocol_meta = canon_meta
    ev.recording_id = canonical.id
    other_refs = db.scalar(
        select(CalendarSyncedEvent.id)
        .where(
            CalendarSyncedEvent.recording_id == recording.id,
            CalendarSyncedEvent.id != ev.id,
            CalendarSyncedEvent.status == "confirmed",
            CalendarSyncedEvent.auto_record.is_(True),
        )
        .limit(1)
    )
    if other_refs is None:
        request_cancellation(recording, now)
        recording.metadata_deleted_at = now
    return canonical


def _handle_unrecorded_event(
    db: Session,
    ev: CalendarSyncedEvent,
    recording: Recording | None,
    inviter_norm: str | None,
    now: datetime,
) -> Recording | None:
    if recording is not None:
        if recording.participation == "ended" and recording.cancelled_at is None:
            return recording
        if recording.participation != "ended":
            if inviter_norm and not other_active_event_shares_inviter(
                db, recording.id, inviter_norm, exclude_event_id=ev.id
            ):
                recording.protocol_meta = remove_inviter_email(
                    recording.protocol_meta, inviter_norm
                )
            other_active = db.scalar(
                select(CalendarSyncedEvent.id)
                .where(
                    CalendarSyncedEvent.recording_id == recording.id,
                    CalendarSyncedEvent.id != ev.id,
                    CalendarSyncedEvent.status == "confirmed",
                    CalendarSyncedEvent.auto_record.is_(True),
                )
                .limit(1)
            )
            if other_active is None:
                request_cancellation(recording, now)
    ev.recording_id = None
    return None


def _reconcile_synced_event_recording(
    db: Session,
    ev: CalendarSyncedEvent,
    now: datetime,
    attendee_emails: list[str] | None = None,
    attendee_names: list[str] | None = None,
    agenda: str | None = None,
    *,
    allow_reactivate: bool = False,
    conn: CalendarConnection | None = None,
) -> Recording | None:
    inviter_email = _resolve_event_inviter_email(db, ev, conn)
    inviter_norm = normalize_routable_email(inviter_email)
    should_record = ev.status == "confirmed" and ev.auto_record
    recording, canonical = _lock_reconcile_recordings(
        db, ev, should_record=should_record, is_future=(ev.ends_at > now)
    )

    if recording is not None and recording.metadata_deleted_at is not None:
        recording = None
        ev.recording_id = None

    all_emails = set(attendee_emails or [])
    all_names = set(attendee_names or [])
    for addr in (ev.owner_email, inviter_norm, ev.organizer_email):
        if addr:
            all_emails.add(addr.strip().lower())

    if not should_record:
        return _handle_unrecorded_event(db, ev, recording, inviter_norm, now)

    if ev.ends_at <= now:
        if recording is not None:
            _merge_recording_attendees(recording, all_emails, all_names, agenda=agenda)
        return recording

    if (
        recording is not None
        and canonical is not None
        and canonical.id != recording.id
        and recording.participation == "scheduled"
        and recording.active_attempt_id is None
        and recording.cancelled_at is None
    ):
        recording = _merge_superseded_recording(db, ev, recording, canonical, now, agenda)

    if recording is None:
        if canonical is not None:
            recording = canonical
        else:
            idemp_hash = hashlib.sha256(
                f"cal-oauth:{ev.connection_id}:{ev.external_event_id}".encode()
            ).hexdigest()
            idemp_key = f"cal-oauth-{idemp_hash[:48]}"
            recording = db.scalar(
                select(Recording).where(Recording.idempotency_key == idemp_key).with_for_update()
            )
            if recording is None:
                if capacity_reached(db):
                    return None
                init_meta: dict = {}
                if all_emails:
                    init_meta["attendee_emails"] = sorted(all_emails)
                if all_names:
                    init_meta["attendee_names"] = sorted(all_names)[:32]
                if agenda:
                    init_meta["calendar_agenda"] = agenda[:240]
                if ev.template_id:
                    init_meta["template_id"] = ev.template_id
                init_meta = add_inviter_email(init_meta, inviter_email)
                recording = Recording(
                    idempotency_key=idemp_key,
                    request_digest=idemp_hash,
                    owner_sub=ev.owner_sub,
                    owner_email=ev.owner_email,
                    provider=ev.meeting_provider,
                    meeting_url=ev.meeting_url,
                    title=ev.title,
                    starts_at=ev.starts_at,
                    ends_at=ev.ends_at,
                    protocol_meta=init_meta,
                )
                db.add(recording)
                db.flush()
        ev.recording_id = recording.id

    _merge_recording_attendees(recording, all_emails, all_names, agenda=agenda)
    updated_meta = add_inviter_email(recording.protocol_meta, inviter_email)
    if updated_meta != recording.protocol_meta:
        recording.protocol_meta = updated_meta

    can_reactivate = bool(ev.user_override is True or allow_reactivate)
    if (
        recording.participation != "ended"
        or (recording.cancelled_at is not None and can_reactivate)
    ) and recording.active_attempt_id is None:
        recording.starts_at = ev.starts_at
        recording.ends_at = ev.ends_at
        recording.title = ev.title
        recording.provider = ev.meeting_provider
        recording.meeting_url = ev.meeting_url
        if recording.cancelled_at is not None and can_reactivate:
            recording.cancelled_at = None
            recording.audio_closed_at = None
            recording.processing_finished_at = None
            recording.processing_error = None
            recording.participation_reason = None
            recording.participation = "scheduled"
            recording.processing = "pending"
            db.execute(
                delete(Delivery).where(
                    Delivery.recording_id == recording.id,
                    Delivery.status == "suppressed",
                )
            )
    if (
        ev.template_id
        and recording.participation == "scheduled"
        and recording.cancelled_at is None
        and recording.metadata_deleted_at is None
    ):
        cur_meta = dict(recording.protocol_meta or {})
        if not cur_meta.get("template_id"):
            cur_meta["template_id"] = ev.template_id
            recording.protocol_meta = cur_meta
    return recording


_SAFE_CALENDAR_ERROR_CODES: dict[str, str] = {
    "stored_oauth_token_invalid": "stored_oauth_token_invalid",
    "google_calendar_oauth_not_configured": "google_calendar_oauth_not_configured",
    "microsoft_calendar_oauth_not_configured": "microsoft_calendar_oauth_not_configured",
    "oauth_token_refresh_failed": "oauth_token_refresh_failed",
    "oauth_token_refresh_missing_access_token": "oauth_token_refresh_missing_access_token",
    "insufficient_calendar_write_scope": "insufficient_calendar_write_scope",
    "calendar_event_not_editable_by_guest": "calendar_event_not_editable_by_guest",
}


def _classify_calendar_error(exc: Exception, default: str) -> str:
    if isinstance(exc, ValueError):
        raw = str(exc)
        exact = _SAFE_CALENDAR_ERROR_CODES.get(raw)
        if exact is not None:
            return exact
        if raw.startswith("google_calendar_http_"):
            return "google_calendar_http_error"
        if raw.startswith("microsoft_calendar_http_"):
            return "microsoft_calendar_http_error"
        if raw.startswith(("google_event_get_http_", "google_event_patch_http_")):
            return "google_event_update_http_error"
        if raw.startswith(("microsoft_event_get_http_", "microsoft_event_patch_http_")):
            return "microsoft_event_update_http_error"
        if raw.startswith("calendar_network_"):
            return "calendar_network_error"
    if isinstance(exc, httpx.HTTPError):
        return "calendar_network_error"
    return default


def fetch_connection_events_unlocked(
    snap: ConnectionSnapshot, now: datetime
) -> tuple[list[dict] | None, ConnectionSnapshot, str | None]:
    settings = get_settings()
    window_start = now - timedelta(minutes=15)
    window_end = now + timedelta(days=settings.calendar_horizon_days)
    try:
        access_token = _ensure_access_token(snap, now)
        raw_events = _fetch_provider_events(snap, access_token, window_start, window_end)
        return raw_events, snap, None
    except Exception as exc:
        err = _classify_calendar_error(exc, "calendar_sync_failed")
        logging.getLogger("wortlaut.calendar_oauth").warning(
            "calendar_sync_fetch_failed connection=%s error=%s type=%s",
            snap.id,
            err,
            type(exc).__name__,
        )
        return None, snap, err


def apply_synced_events(
    db: Session,
    conn: CalendarConnection,
    raw_events: list[dict] | None,
    updated_snap: ConnectionSnapshot,
    sync_error: str | None,
    now: datetime,
) -> list[CalendarSyncedEvent]:
    if updated_snap.encrypted_access_token != conn.encrypted_access_token:
        conn.encrypted_access_token = updated_snap.encrypted_access_token
    if updated_snap.encrypted_refresh_token != conn.encrypted_refresh_token:
        conn.encrypted_refresh_token = updated_snap.encrypted_refresh_token
    if updated_snap.token_expires_at != conn.token_expires_at:
        conn.token_expires_at = updated_snap.token_expires_at

    if sync_error is not None or raw_events is None:
        conn.sync_error = sync_error or "calendar_sync_failed"
        conn.last_synced_at = now
        return []

    settings = get_settings()
    window_start = now - timedelta(minutes=15)
    window_end = now + timedelta(days=settings.calendar_horizon_days)

    series_rules = {
        r.series_id: r
        for r in db.scalars(
            select(CalendarSeriesRule).where(CalendarSeriesRule.connection_id == conn.id)
        ).all()
    }

    seen_ext_ids: set[str] = set()
    synced: list[CalendarSyncedEvent] = []
    for item in sorted(raw_ext_list(raw_events), key=lambda x: x["external_event_id"]):
        ext_id = item["external_event_id"]
        seen_ext_ids.add(ext_id)
        ev = db.scalar(
            select(CalendarSyncedEvent)
            .where(
                CalendarSyncedEvent.connection_id == conn.id,
                CalendarSyncedEvent.external_event_id == ext_id,
            )
            .with_for_update(key_share=True)
        )
        is_self = bool(item["is_self_organized"])
        default_auto = bool(item.get("default_auto_record", is_self))
        series_id = item.get("series_id")
        is_private = bool(item.get("is_private", False))
        attendee_count = item.get("attendee_count")
        series_rule = series_rules.get(series_id) if series_id else None
        if ev is None:
            effective_auto, _ = _compute_event_auto_record(
                conn,
                default_auto_record=default_auto,
                is_private=is_private,
                attendee_count=attendee_count,
                user_override=None,
                series_rule=series_rule,
                starts_at=item["starts_at"],
            )
            ev = CalendarSyncedEvent(
                connection_id=conn.id,
                owner_sub=conn.owner_sub,
                owner_email=conn.owner_email,
                calendar_provider=conn.provider,
                external_event_id=ext_id,
                ical_uid=item["ical_uid"],
                series_id=series_id,
                is_private=is_private,
                attendee_count=attendee_count,
                template_id=series_rule.template_id if series_rule else None,
                title=item["title"],
                starts_at=item["starts_at"],
                ends_at=item["ends_at"],
                organizer_email=item["organizer_email"],
                is_self_organized=is_self,
                meeting_provider=item["meeting_provider"],
                meeting_url=item["meeting_url"],
                status=item["status"],
                default_auto_record=default_auto,
                user_override=None,
                auto_record=effective_auto,
                updated_at=now,
            )
            db.add(ev)
            db.flush()
        else:
            ev.ical_uid = item["ical_uid"]
            ev.series_id = series_id
            ev.is_private = is_private
            ev.attendee_count = attendee_count
            if ev.template_id is None and series_rule is not None and series_rule.template_id:
                ev.template_id = series_rule.template_id
            ev.title = item["title"]
            ev.starts_at = item["starts_at"]
            ev.ends_at = item["ends_at"]
            ev.organizer_email = item["organizer_email"]
            ev.is_self_organized = is_self
            ev.meeting_provider = item["meeting_provider"]
            ev.meeting_url = item["meeting_url"]
            ev.status = item["status"]
            ev.default_auto_record = default_auto
            effective_auto, _ = _compute_event_auto_record(
                conn,
                default_auto_record=default_auto,
                is_private=is_private,
                attendee_count=attendee_count,
                user_override=ev.user_override,
                series_rule=series_rule,
                starts_at=item["starts_at"],
            )
            if (
                ev.status == "confirmed"
                and ev.auto_record
                and not effective_auto
                and ev.recording_id is not None
            ):
                active_rec = db.get(Recording, ev.recording_id)
                if (
                    active_rec is not None
                    and active_rec.cancelled_at is None
                    and (
                        active_rec.participation != "scheduled"
                        or active_rec.active_attempt_id is not None
                    )
                ):
                    effective_auto = True
            ev.auto_record = effective_auto
            ev.updated_at = now
        event_attendees = item.get("attendee_emails") or []
        event_attendee_names = item.get("attendee_names") or []
        event_agenda = item.get("agenda")
        _reconcile_synced_event_recording(
            db,
            ev,
            now,
            attendee_emails=event_attendees,
            attendee_names=event_attendee_names,
            agenda=event_agenda,
            allow_reactivate=bool(
                _series_rule_applies(series_rule, ev.starts_at)
                and series_rule is not None
                and series_rule.auto_record is True
            ),
            conn=conn,
        )
        if event_attendees or event_attendee_names or event_agenda:
            matching_recs = db.scalars(
                select(Recording)
                .where(
                    Recording.meeting_url == ev.meeting_url,
                    Recording.metadata_deleted_at.is_(None),
                    Recording.starts_at <= ev.ends_at + timedelta(hours=1),
                    Recording.ends_at >= ev.starts_at - timedelta(hours=1),
                )
                .order_by(Recording.id.asc())
                .with_for_update()
            ).all()
            for mrec in matching_recs:
                _merge_recording_attendees(
                    mrec, event_attendees, event_attendee_names, agenda=event_agenda
                )
        synced.append(ev)

    # Mark previously synced future events in this window that disappeared as cancelled
    # (skip when upstream pagination hit the safety page cap so valid events are never truncated).
    if not getattr(raw_events, "truncated", False):
        missing = db.scalars(
            select(CalendarSyncedEvent)
            .where(
                CalendarSyncedEvent.connection_id == conn.id,
                CalendarSyncedEvent.starts_at >= window_start,
                CalendarSyncedEvent.starts_at <= window_end,
            )
            .order_by(CalendarSyncedEvent.id.asc())
            .with_for_update(key_share=True)
        ).all()
        for ev in missing:
            if ev.external_event_id not in seen_ext_ids and ev.status != "cancelled":
                ev.status = "cancelled"
                ev.updated_at = now
                _reconcile_synced_event_recording(db, ev, now, conn=conn)

    conn.last_synced_at = now
    conn.sync_error = None
    synced.sort(
        key=lambda e: (
            e.ends_at < now,
            e.starts_at.timestamp() if e.ends_at >= now else -e.starts_at.timestamp(),
        )
    )
    return synced


def sync_connection(
    db: Session, conn: CalendarConnection, now: datetime | None = None
) -> list[CalendarSyncedEvent]:
    now = now or datetime.now(UTC)
    snap = snapshot_connection(conn)
    raw_events, updated_snap, sync_error = fetch_connection_events_unlocked(snap, now)
    return apply_synced_events(db, conn, raw_events, updated_snap, sync_error, now)


def raw_ext_list(items: list[dict]) -> list[dict]:
    dedup: dict[str, dict] = {}
    for item in items:
        dedup[item["external_event_id"]] = item
    return list(dedup.values())


def toggle_synced_event(
    db: Session,
    principal: Principal,
    event_id: uuid.UUID,
    enabled: bool,
    *,
    scope: CalendarToggleScope = "event",
) -> dict:
    ev_peek = db.get(CalendarSyncedEvent, event_id)
    if ev_peek is None:
        raise HTTPException(404, "Synced calendar event not found")
    owner_email = _effective_owner_email(principal)
    if not principal.is_admin and ev_peek.owner_email.lower() != owner_email:
        raise HTTPException(404, "Synced calendar event not found")
    conn_id = ev_peek.connection_id
    # Lock parent CalendarConnection before child CalendarSyncedEvent (FOR NO KEY UPDATE)
    # so concurrent sync_connection / calendar_oauth_pass never invert lock order.
    conn = db.scalar(
        select(CalendarConnection)
        .where(CalendarConnection.id == conn_id)
        .with_for_update(key_share=True)
    )
    if conn is None:
        raise HTTPException(404, "Synced calendar event not found")
    now = datetime.now(UTC)

    if scope == "series":
        target_snap = db.scalar(
            select(CalendarSyncedEvent)
            .where(CalendarSyncedEvent.id == event_id)
            .execution_options(populate_existing=True)
        )
        if target_snap is None or target_snap.connection_id != conn.id:
            raise HTTPException(404, "Synced calendar event not found")
        if not target_snap.series_id:
            raise HTTPException(400, "Event is not part of a recurring series")
        if target_snap.status == "cancelled":
            raise HTTPException(400, "Cannot toggle a cancelled calendar event")
        if target_snap.ends_at <= now:
            raise HTTPException(400, "Cannot toggle a past calendar event")
        series_id = target_snap.series_id
        target_starts_at = target_snap.starts_at

        db.execute(
            pg_insert(CalendarSeriesRule)
            .values(
                id=uuid.uuid4(),
                connection_id=conn.id,
                series_id=series_id,
                auto_record=enabled,
                effective_from=target_starts_at,
                updated_at=now,
            )
            .on_conflict_do_update(
                index_elements=["connection_id", "series_id"],
                set_={
                    "auto_record": enabled,
                    "effective_from": target_starts_at,
                    "updated_at": now,
                },
            )
        )
        rule = db.scalar(
            select(CalendarSeriesRule)
            .where(
                CalendarSeriesRule.connection_id == conn.id,
                CalendarSeriesRule.series_id == series_id,
            )
            .with_for_update()
        )

        # Lock all upcoming occurrences in canonical id ASC order to prevent deadlocks.
        # Because CalendarSeriesRule.effective_from scopes the rule to
        # starts_at >= target_starts_at, earlier occurrences are only pinned with
        # user_override if their current state came from a previous series rule and
        # would otherwise drift on the next sync.
        occurrences = db.scalars(
            select(CalendarSyncedEvent)
            .where(
                CalendarSyncedEvent.connection_id == conn.id,
                CalendarSyncedEvent.series_id == series_id,
                or_(
                    CalendarSyncedEvent.id == event_id,
                    CalendarSyncedEvent.ends_at > now,
                ),
            )
            .order_by(CalendarSyncedEvent.id.asc())
            .with_for_update(key_share=True)
            .execution_options(populate_existing=True)
        ).all()
        occ_rec_ids = sorted({occ.recording_id for occ in occurrences if occ.recording_id})
        locked_recs = (
            {
                rec.id: rec
                for rec in db.scalars(
                    select(Recording)
                    .where(Recording.id.in_(occ_rec_ids))
                    .order_by(Recording.id.asc())
                    .with_for_update()
                ).all()
            }
            if occ_rec_ids
            else {}
        )
        target_ev: CalendarSyncedEvent | None = None
        target_recording: Recording | None = None
        for occ in occurrences:
            if occ.id == event_id:
                target_ev = occ
                occ.user_override = None
                occ.auto_record = enabled
                occ.updated_at = now
                target_recording = _reconcile_synced_event_recording(
                    db, occ, now, allow_reactivate=enabled, conn=conn
                )
            elif (
                occ.status == "confirmed"
                and occ.user_override is None
                and occ.ends_at > now
                and occ.starts_at < target_starts_at
            ):
                effective_without_rule, _ = _compute_event_auto_record(
                    conn,
                    default_auto_record=occ.default_auto_record,
                    is_private=occ.is_private,
                    attendee_count=occ.attendee_count,
                    user_override=None,
                    series_rule=None,
                    starts_at=occ.starts_at,
                )
                if occ.auto_record != effective_without_rule:
                    occ.user_override = occ.auto_record
                    occ.updated_at = now
            elif (
                occ.status == "confirmed"
                and occ.user_override is None
                and occ.ends_at > now
                and occ.starts_at >= target_starts_at
            ):
                # Never disturb an already-active or ended recording on sibling occurrences.
                existing_rec = locked_recs.get(occ.recording_id) if occ.recording_id else None
                if existing_rec is not None and (
                    existing_rec.participation != "scheduled"
                    or existing_rec.active_attempt_id is not None
                ):
                    continue
                occ.auto_record = enabled
                occ.updated_at = now
                _reconcile_synced_event_recording(db, occ, now, allow_reactivate=enabled, conn=conn)
        if target_ev is None:
            raise HTTPException(404, "Synced calendar event not found")
        db.commit()
        return synced_event_json(target_ev, target_recording, conn=conn, series_rule=rule)

    ev = db.scalar(
        select(CalendarSyncedEvent)
        .where(CalendarSyncedEvent.id == event_id)
        .with_for_update(key_share=True)
        .execution_options(populate_existing=True)
    )
    if ev is None or ev.connection_id != conn.id:
        raise HTTPException(404, "Synced calendar event not found")
    if ev.status == "cancelled":
        raise HTTPException(400, "Cannot toggle a cancelled calendar event")
    if ev.ends_at <= now:
        raise HTTPException(400, "Cannot toggle a past calendar event")
    rule = (
        db.scalar(
            select(CalendarSeriesRule).where(
                CalendarSeriesRule.connection_id == conn.id,
                CalendarSeriesRule.series_id == ev.series_id,
            )
        )
        if ev.series_id
        else None
    )
    if ev.recording_id:
        db.scalar(select(Recording).where(Recording.id == ev.recording_id).with_for_update())
    ev.user_override = enabled
    ev.auto_record = enabled
    ev.updated_at = now
    recording = _reconcile_synced_event_recording(db, ev, now, conn=conn)
    db.commit()
    return synced_event_json(ev, recording, conn=conn, series_rule=rule)


def _propagate_template_to_scheduled_recordings(
    db: Session,
    rec_ids: list[uuid.UUID],
    clean_tpl_id: str | None,
) -> dict[uuid.UUID, Recording]:
    unique_ids = sorted(set(rec_ids))
    if not unique_ids:
        return {}
    locked_recs = db.scalars(
        select(Recording)
        .where(Recording.id.in_(unique_ids))
        .order_by(Recording.id.asc())
        .with_for_update()
    ).all()
    out: dict[uuid.UUID, Recording] = {}
    for rec in locked_recs:
        if rec.metadata_deleted_at is not None:
            continue
        if rec.participation != "ended" and rec.cancelled_at is None:
            meta = dict(rec.protocol_meta or {})
            if clean_tpl_id:
                meta["template_id"] = clean_tpl_id
            else:
                meta.pop("template_id", None)
            rec.protocol_meta = meta
        out[rec.id] = rec
    return out


def update_synced_event_template(
    db: Session,
    principal: Principal,
    event_id: uuid.UUID,
    template_id: str | None,
    *,
    scope: CalendarToggleScope = "event",
) -> dict:
    """Pin or clear a protocol summary template on a synced event or recurring calendar series."""
    ev_peek = db.get(CalendarSyncedEvent, event_id)
    if ev_peek is None:
        raise HTTPException(404, "Synced calendar event not found")
    owner_email = _effective_owner_email(principal)
    if not principal.is_admin and ev_peek.owner_email.lower() != owner_email:
        raise HTTPException(404, "Synced calendar event not found")

    clean_tpl_id: str | None = None
    if template_id is not None and str(template_id).strip():
        from wortlaut.templates import resolve_summary_template

        resolved_tpl = resolve_summary_template(db, template_id)
        if resolved_tpl is None:
            raise HTTPException(404, "Summary template not found")
        clean_tpl_id = resolved_tpl.id

    conn = db.scalar(
        select(CalendarConnection)
        .where(CalendarConnection.id == ev_peek.connection_id)
        .with_for_update(key_share=True)
    )
    if conn is None:
        raise HTTPException(404, "Synced calendar event not found")
    now = datetime.now(UTC)

    if scope == "series":
        target_snap = db.scalar(
            select(CalendarSyncedEvent)
            .where(CalendarSyncedEvent.id == event_id)
            .execution_options(populate_existing=True)
        )
        if target_snap is None or target_snap.connection_id != conn.id:
            raise HTTPException(404, "Synced calendar event not found")
        if not target_snap.series_id:
            raise HTTPException(400, "Event is not part of a recurring series")
        if target_snap.status == "cancelled":
            raise HTTPException(400, "Cannot update template on a cancelled calendar event")
        if target_snap.ends_at <= now:
            raise HTTPException(400, "Cannot update template on a past calendar event")
        series_id = target_snap.series_id

        db.execute(
            pg_insert(CalendarSeriesRule)
            .values(
                id=uuid.uuid4(),
                connection_id=conn.id,
                series_id=series_id,
                template_id=clean_tpl_id,
                updated_at=now,
            )
            .on_conflict_do_update(
                index_elements=["connection_id", "series_id"],
                set_={"template_id": clean_tpl_id, "updated_at": now},
            )
        )
        rule = db.scalar(
            select(CalendarSeriesRule)
            .where(
                CalendarSeriesRule.connection_id == conn.id,
                CalendarSeriesRule.series_id == series_id,
            )
            .with_for_update()
        )
        occurrences = db.scalars(
            select(CalendarSyncedEvent)
            .where(
                CalendarSyncedEvent.connection_id == conn.id,
                CalendarSyncedEvent.series_id == series_id,
                or_(
                    CalendarSyncedEvent.id == event_id,
                    CalendarSyncedEvent.ends_at > now,
                ),
            )
            .order_by(CalendarSyncedEvent.id.asc())
            .with_for_update(key_share=True)
            .execution_options(populate_existing=True)
        ).all()
        target_ev: CalendarSyncedEvent | None = None
        rec_ids_to_update: list[uuid.UUID] = []
        for occ in occurrences:
            if occ.id == event_id:
                target_ev = occ
                occ.template_id = clean_tpl_id
                occ.updated_at = now
                if occ.recording_id:
                    rec_ids_to_update.append(occ.recording_id)
            elif occ.status == "confirmed" and occ.ends_at > now:
                occ.template_id = clean_tpl_id
                occ.updated_at = now
                if occ.recording_id:
                    rec_ids_to_update.append(occ.recording_id)
        if target_ev is None:
            raise HTTPException(404, "Synced calendar event not found")
        rec_map = _propagate_template_to_scheduled_recordings(db, rec_ids_to_update, clean_tpl_id)
        target_rec = rec_map.get(target_ev.recording_id) if target_ev.recording_id else None
        db.commit()
        return synced_event_json(target_ev, target_rec, conn=conn, series_rule=rule)

    ev = db.scalar(
        select(CalendarSyncedEvent)
        .where(CalendarSyncedEvent.id == event_id)
        .with_for_update(key_share=True)
        .execution_options(populate_existing=True)
    )
    if ev is None or ev.connection_id != conn.id:
        raise HTTPException(404, "Synced calendar event not found")
    if ev.status == "cancelled":
        raise HTTPException(400, "Cannot update template on a cancelled calendar event")
    if ev.ends_at <= now:
        raise HTTPException(400, "Cannot update template on a past calendar event")
    rule = (
        db.scalar(
            select(CalendarSeriesRule).where(
                CalendarSeriesRule.connection_id == conn.id,
                CalendarSeriesRule.series_id == ev.series_id,
            )
        )
        if ev.series_id
        else None
    )
    ev.template_id = clean_tpl_id
    ev.updated_at = now
    rec_map = _propagate_template_to_scheduled_recordings(
        db, [ev.recording_id] if ev.recording_id else [], clean_tpl_id
    )
    rec = rec_map.get(ev.recording_id) if ev.recording_id else None
    db.commit()
    return synced_event_json(ev, rec, conn=conn, series_rule=rule)


def update_calendar_connection_settings(
    db: Session,
    principal: Principal,
    connection_id: uuid.UUID,
    *,
    skip_private_events: bool | None = None,
    skip_one_on_one: bool | None = None,
) -> dict:
    conn = db.scalar(
        select(CalendarConnection)
        .where(CalendarConnection.id == connection_id)
        .with_for_update(key_share=True)
    )
    if conn is None:
        raise HTTPException(404, "Calendar connection not found")
    owner_email = _effective_owner_email(principal)
    if not principal.is_admin and conn.owner_email.lower() != owner_email:
        raise HTTPException(404, "Calendar connection not found")

    if skip_private_events is not None:
        conn.skip_private_events = bool(skip_private_events)
    if skip_one_on_one is not None:
        conn.skip_one_on_one = bool(skip_one_on_one)

    now = datetime.now(UTC)
    series_rules = {
        r.series_id: r
        for r in db.scalars(
            select(CalendarSeriesRule).where(CalendarSeriesRule.connection_id == conn.id)
        ).all()
    }
    upcoming = db.scalars(
        select(CalendarSyncedEvent)
        .where(
            CalendarSyncedEvent.connection_id == conn.id,
            CalendarSyncedEvent.status == "confirmed",
            CalendarSyncedEvent.ends_at > now,
            CalendarSyncedEvent.user_override.is_(None),
        )
        .order_by(CalendarSyncedEvent.id.asc())
        .with_for_update(key_share=True)
    ).all()
    upcoming_rec_ids = sorted({ev.recording_id for ev in upcoming if ev.recording_id})
    locked_recs = (
        {
            rec.id: rec
            for rec in db.scalars(
                select(Recording)
                .where(Recording.id.in_(upcoming_rec_ids))
                .order_by(Recording.id.asc())
                .with_for_update()
            ).all()
        }
        if upcoming_rec_ids
        else {}
    )
    for ev in upcoming:
        rule = series_rules.get(ev.series_id) if ev.series_id else None
        if _series_rule_applies(rule, ev.starts_at):
            continue
        existing_rec = locked_recs.get(ev.recording_id) if ev.recording_id else None
        if existing_rec is not None and (
            existing_rec.participation != "scheduled" or existing_rec.active_attempt_id is not None
        ):
            continue
        desired_auto, _ = _compute_event_auto_record(
            conn,
            default_auto_record=ev.default_auto_record,
            is_private=ev.is_private,
            attendee_count=ev.attendee_count,
            user_override=ev.user_override,
            series_rule=rule,
            starts_at=ev.starts_at,
        )
        if desired_auto != ev.auto_record:
            ev.auto_record = desired_auto
            ev.updated_at = now
            _reconcile_synced_event_recording(db, ev, now, allow_reactivate=desired_auto, conn=conn)

    db.commit()
    return connection_json(conn)


def _format_previous_series_context(prior_ev: CalendarSyncedEvent, rec: Recording) -> dict:
    meta = rec.protocol_meta if isinstance(rec.protocol_meta, dict) else {}
    raw_summary_obj = meta.get("summary")
    summary_obj: dict = (
        sanitize_summary_payload(raw_summary_obj) if isinstance(raw_summary_obj, dict) else {}
    )
    raw_summary = summary_obj.get("summary")
    summary_text = (
        str(raw_summary).strip() if isinstance(raw_summary, str) and raw_summary.strip() else None
    )

    raw_decisions = summary_obj.get("decisions")
    decisions: list[dict] = []
    for item in (raw_decisions if isinstance(raw_decisions, list) else [])[:10]:
        if isinstance(item, dict):
            text_val = str(item.get("text") or "").strip()
            if not text_val:
                continue
            entry: dict = {"text": text_val}
            ts_val = item.get("timestamp")
            if isinstance(ts_val, str) and ts_val.strip():
                entry["timestamp"] = ts_val.strip()
            off_val = item.get("offset_seconds")
            if isinstance(off_val, (int, float)) and not isinstance(off_val, bool):
                entry["offset_seconds"] = float(off_val)
            decisions.append(entry)
        elif isinstance(item, str) and item.strip():
            decisions.append({"text": item.strip()})

    raw_actions = summary_obj.get("action_items")
    action_items: list[dict] = []
    for item in (raw_actions if isinstance(raw_actions, list) else [])[:15]:
        if not isinstance(item, dict):
            continue
        task_val = str(item.get("task") or "").strip()
        if not task_val:
            continue
        owner_val = str(item.get("owner") or "").strip()
        a_entry: dict = {"owner": owner_val, "task": task_val}
        due_val = item.get("due")
        if isinstance(due_val, str) and due_val.strip():
            a_entry["due"] = due_val.strip()
        ts_val = item.get("timestamp")
        if isinstance(ts_val, str) and ts_val.strip():
            a_entry["timestamp"] = ts_val.strip()
        off_val = item.get("offset_seconds")
        if isinstance(off_val, (int, float)) and not isinstance(off_val, bool):
            a_entry["offset_seconds"] = float(off_val)
        action_items.append(a_entry)

    return {
        "previous": {
            "previous_recording_id": str(rec.id),
            "title": rec.title or prior_ev.title,
            "starts_at": rec.starts_at.isoformat(),
            "summary": summary_text,
            "decisions": decisions,
            "action_items": action_items,
        }
    }


def get_previous_series_context(
    db: Session,
    principal: Principal,
    event_id: uuid.UUID,
) -> dict:
    """Return read-only summary, decisions, and action items from the latest prior session."""
    ev = db.get(CalendarSyncedEvent, event_id)
    if ev is None:
        raise HTTPException(404, "Synced calendar event not found")
    owner_email = _effective_owner_email(principal)
    if not principal.is_admin and ev.owner_email.lower() != owner_email:
        raise HTTPException(404, "Synced calendar event not found")
    if not ev.series_id:
        return {"previous": None}

    prior_events = db.scalars(
        select(CalendarSyncedEvent)
        .where(
            CalendarSyncedEvent.connection_id == ev.connection_id,
            CalendarSyncedEvent.series_id == ev.series_id,
            CalendarSyncedEvent.id != ev.id,
            CalendarSyncedEvent.status == "confirmed",
            CalendarSyncedEvent.starts_at < ev.starts_at,
        )
        .order_by(CalendarSyncedEvent.starts_at.desc(), CalendarSyncedEvent.id.desc())
        .limit(25)
    ).all()

    linked_ids = [
        pe.recording_id
        for pe in prior_events
        if pe.recording_id is not None and pe.recording_id != ev.recording_id
    ]
    rec_by_id: dict[uuid.UUID, Recording] = {}
    if linked_ids:
        for rec in db.scalars(
            select(Recording).where(
                Recording.id.in_(linked_ids),
                Recording.processing == "completed",
                Recording.cancelled_at.is_(None),
                Recording.metadata_deleted_at.is_(None),
                Recording.transcript_deleted_at.is_(None),
            )
        ).all():
            rec_by_id[rec.id] = rec

    unlinked_urls = {
        pe.meeting_url
        for pe in prior_events
        if (pe.recording_id is None or pe.recording_id not in rec_by_id) and pe.meeting_url
    }
    if ev.meeting_url:
        unlinked_urls.add(ev.meeting_url)
    url_candidates: dict[str, list[Recording]] = {}
    if unlinked_urls:
        url_stmt = (
            select(Recording)
            .where(
                Recording.meeting_url.in_(unlinked_urls),
                Recording.processing == "completed",
                Recording.cancelled_at.is_(None),
                Recording.metadata_deleted_at.is_(None),
                Recording.transcript_deleted_at.is_(None),
                Recording.starts_at < ev.starts_at,
            )
            .order_by(Recording.starts_at.desc(), Recording.id.desc())
            .limit(50)
        )
        if ev.recording_id is not None:
            url_stmt = url_stmt.where(Recording.id != ev.recording_id)
        for cand in db.scalars(url_stmt).all():
            url_candidates.setdefault(cand.meeting_url, []).append(cand)

    for prior_ev in prior_events:
        linked_rec = rec_by_id.get(prior_ev.recording_id) if prior_ev.recording_id else None
        if linked_rec is not None and can_access_recording(db, principal, linked_rec):
            return _format_previous_series_context(prior_ev, linked_rec)
        if prior_ev.meeting_url:
            for cand in url_candidates.get(prior_ev.meeting_url, ()):
                if (
                    cand.starts_at <= prior_ev.ends_at + timedelta(hours=1)
                    and cand.ends_at >= prior_ev.starts_at - timedelta(hours=1)
                    and can_access_recording(db, principal, cand)
                ):
                    return _format_previous_series_context(prior_ev, cand)

    # Fallback for newly connected calendars or manually/.ics-recorded prior sessions
    # sharing the series meeting URL, while excluding recordings explicitly linked to
    # another calendar series (e.g. a reused personal room URL).
    if ev.meeting_url:
        direct_candidates = url_candidates.get(ev.meeting_url, [])
        if direct_candidates:
            other_series_rec_ids = set(
                db.scalars(
                    select(CalendarSyncedEvent.recording_id).where(
                        CalendarSyncedEvent.recording_id.in_([c.id for c in direct_candidates]),
                        CalendarSyncedEvent.series_id.is_not(None),
                        CalendarSyncedEvent.series_id != ev.series_id,
                    )
                ).all()
            )
            for cand in direct_candidates:
                if cand.id in other_series_rec_ids:
                    continue
                if can_access_recording(db, principal, cand):
                    return _format_previous_series_context(ev, cand)

    return {"previous": None}


def calendar_oauth_pass(engine) -> bool:
    if not get_settings().enable_calendar_oauth_sync:
        return False
    now = datetime.now(UTC)
    with Session(engine) as db:
        snapshots = [
            snapshot_connection(c)
            for c in db.scalars(
                select(CalendarConnection).order_by(CalendarConnection.id.asc())
            ).all()
        ]
    if not snapshots:
        return False
    for snap in snapshots:
        raw_events, updated_snap, sync_error = fetch_connection_events_unlocked(snap, now)
        with Session(engine) as db:
            conn = db.scalar(
                select(CalendarConnection)
                .where(CalendarConnection.id == snap.id)
                .with_for_update(key_share=True, skip_locked=True)
            )
            if conn is None:
                continue
            apply_synced_events(db, conn, raw_events, updated_snap, sync_error, now)
            db.commit()
    return False


PROTOCOL_MARKER_START = "--- wortlaut Wortprotokoll ---"
PROTOCOL_MARKER_END = "--- Ende wortlaut Wortprotokoll ---"
HTML_MARKER_START = "<!-- wortlaut-protocol-start -->"
HTML_MARKER_END = "<!-- wortlaut-protocol-end -->"

_CALENDAR_SUMMARY_MAX_CHARS = 500


def _sanitize_calendar_summary_text(summary_text: str | None) -> str | None:
    """Sanitize LLM-generated summary text before writing to external calendar invites."""
    from wortlaut.llm import sanitize_llm_plain_text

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
        "📝 wortlaut Wortprotokoll",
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
        f"<p><strong>📝 wortlaut Wortprotokoll</strong><br>"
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
        r"(?:<hr\s*/?>\s*)?<p[^>]*>\s*<strong>📝 wortlaut Wortprotokoll</strong>.*?"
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


def _patch_provider_event_protocol_link(
    conn: CalendarConnection | ConnectionSnapshot,
    ev: CalendarSyncedEvent,
    protocol_url: str,
    summary_text: str | None,
    now: datetime,
) -> bool:
    access_token = _ensure_access_token(conn, now)
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
    encoded_id = quote(ev.external_event_id, safe="")

    try:
        if conn.provider == "google":
            org_email = (ev.organizer_email or "").strip().lower()
            if org_email.endswith("@group.calendar.google.com") and not ev.is_self_organized:
                group_event_url = (
                    f"{GOOGLE_CALENDARS_BASE_URL}/{quote(org_email, safe='')}/events/{encoded_id}"
                )
                group_get = httpx.get(group_event_url, headers=headers, timeout=10.0)
                if group_get.status_code == 200:
                    group_desc = str(group_get.json().get("description") or "")
                    updated_group_desc = _format_google_event_description(
                        group_desc, protocol_url, summary_text
                    )
                    group_patch = httpx.patch(
                        group_event_url,
                        params={"sendUpdates": "none"},
                        json={"description": updated_group_desc},
                        headers=headers,
                        timeout=10.0,
                    )
                    if group_patch.status_code in (200, 201):
                        return True

            event_url = f"{GOOGLE_CALENDAR_EVENTS_URL}/{encoded_id}"
            get_resp = httpx.get(event_url, headers=headers, timeout=10.0)
            if get_resp.status_code == 403:
                raise ValueError(
                    "insufficient_calendar_write_scope"
                    if _is_insufficient_scope_response(get_resp)
                    else "calendar_event_not_editable_by_guest"
                )
            if get_resp.status_code != 200:
                raise ValueError(f"google_event_get_http_{get_resp.status_code}")
            current_desc = str(get_resp.json().get("description") or "")
            updated_desc = _format_google_event_description(
                current_desc, protocol_url, summary_text
            )
            send_updates = "all" if ev.is_self_organized else "none"
            patch_resp = httpx.patch(
                event_url,
                params={"sendUpdates": send_updates},
                json={"description": updated_desc},
                headers=headers,
                timeout=10.0,
            )
            if patch_resp.status_code == 403:
                raise ValueError(
                    "insufficient_calendar_write_scope"
                    if _is_insufficient_scope_response(patch_resp)
                    else "calendar_event_not_editable_by_guest"
                )
            if patch_resp.status_code not in (200, 201):
                raise ValueError(f"google_event_patch_http_{patch_resp.status_code}")
            return bool(ev.is_self_organized)

        event_url = f"{MICROSOFT_EVENTS_URL}/{encoded_id}"
        get_resp = httpx.get(
            event_url,
            params={"$select": "id,body,isOrganizer"},
            headers=headers,
            timeout=10.0,
        )
        if get_resp.status_code == 403:
            raise ValueError("insufficient_calendar_write_scope")
        if get_resp.status_code != 200:
            raise ValueError(f"microsoft_event_get_http_{get_resp.status_code}")
        body_obj = get_resp.json().get("body") or {}
        ctype = str(body_obj.get("contentType") or "HTML")
        current_content = str(body_obj.get("content") or "")
        if ctype.lower() == "html":
            updated_content = _inject_protocol_block_html(
                current_content, protocol_url, summary_text
            )
            patch_ctype = "HTML"
        else:
            updated_content = _inject_protocol_block_plain(
                current_content, protocol_url, summary_text
            )
            patch_ctype = "Text"
        patch_resp = httpx.patch(
            event_url,
            json={"body": {"contentType": patch_ctype, "content": updated_content}},
            headers=headers,
            timeout=10.0,
        )
        if patch_resp.status_code == 403:
            raise ValueError("insufficient_calendar_write_scope")
        if patch_resp.status_code not in (200, 201, 204):
            raise ValueError(f"microsoft_event_patch_http_{patch_resp.status_code}")
        return bool(ev.is_self_organized)
    except httpx.HTTPError as exc:
        raise ValueError(f"calendar_network_{type(exc).__name__}") from None


def _retry_pending_protocol_writebacks(db: Session, connection_id: uuid.UUID) -> int:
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
            res = publish_protocol_link_to_calendar_events(db, rec)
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
    conn_snaps: dict[uuid.UUID, ConnectionSnapshot] = {}
    for ev in events:
        if ev.connection_id not in conn_snaps:
            conn_row = db.get(CalendarConnection, ev.connection_id)
            if conn_row is not None:
                conn_snaps[ev.connection_id] = snapshot_connection(conn_row)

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
            shared_updated = _patch_provider_event_protocol_link(
                snap, ev, protocol_url, summary_text, now
            )
            updated_count += 1
            if shared_updated or ev.is_self_organized:
                organizer_patched = True
        except Exception as exc:
            err_code = _classify_calendar_error(exc, "calendar_update_failed")
            last_error = err_code
            last_error_provider = snap.provider
            logging.getLogger("wortlaut").warning(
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
