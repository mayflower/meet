"""CalendarProvider seam and concrete Google Calendar / Microsoft Graph adapters."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal, Protocol
from urllib.parse import quote, urlsplit

import httpx
from fastapi import HTTPException

from meet.calendar_parsers import (
    _EventPageList,
    _parse_google_items,
    _parse_microsoft_items,
)
from meet.calendar_writeback import (
    _format_google_event_description,
    _inject_protocol_block_html,
    _inject_protocol_block_plain,
    _is_insufficient_scope_response,
)
from meet.models import CalendarSyncedEvent
from meet.settings import get_settings

CalendarOAuthProvider = Literal["google", "microsoft"]

GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"  # noqa: S105
GOOGLE_CALENDARS_BASE_URL = "https://www.googleapis.com/calendar/v3/calendars"
GOOGLE_CALENDAR_EVENTS_URL = f"{GOOGLE_CALENDARS_BASE_URL}/primary/events"
GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo"

MICROSOFT_CALENDAR_VIEW_URL = "https://graph.microsoft.com/v1.0/me/calendarView"
MICROSOFT_EVENTS_URL = "https://graph.microsoft.com/v1.0/me/events"
MICROSOFT_ME_URL = "https://graph.microsoft.com/v1.0/me"

_MAX_CALENDAR_SYNC_PAGES = 20


def _microsoft_token_url(tenant_id: str) -> str:
    tenant = (tenant_id or "common").strip()
    return f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"


class CalendarProviderError(ValueError):
    """Typed domain error raised at the CalendarProvider seam with a safe persistable code."""

    def __init__(self, code: str, *, http_status: int | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.http_status = http_status


@dataclass(frozen=True)
class OAuthTokenResult:
    access_token: str
    refresh_token: str | None
    expires_in: int
    id_token: str | None = None


class CalendarProvider(Protocol):
    provider_id: CalendarOAuthProvider

    def exchange_code(
        self, code: str, code_verifier: str, redirect_uri: str
    ) -> OAuthTokenResult: ...

    def refresh_access_token(self, refresh_token: str) -> OAuthTokenResult: ...

    def fetch_account_email(self, access_token: str) -> str | None: ...

    def list_events(
        self,
        conn: Any,
        access_token: str,
        window_start: datetime,
        window_end: datetime,
    ) -> _EventPageList: ...

    def write_protocol_link(
        self,
        ev: CalendarSyncedEvent,
        access_token: str,
        protocol_url: str,
        summary_text: str | None,
    ) -> bool: ...


def _post_oauth_code_exchange(
    token_url: str,
    form: dict[str, str],
    headers: dict[str, str],
) -> OAuthTokenResult:
    try:
        resp = httpx.post(token_url, data=form, headers=headers, timeout=10.0)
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
            logging.getLogger("meet.calendar_providers").debug(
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

    return OAuthTokenResult(
        access_token=access_token,
        refresh_token=new_refresh,
        expires_in=int(token_data.get("expires_in", 3600)),
        id_token=token_data.get("id_token")
        if isinstance(token_data.get("id_token"), str)
        else None,
    )


def _post_oauth_refresh(token_url: str, form: dict[str, str]) -> OAuthTokenResult:
    try:
        resp = httpx.post(
            token_url,
            data=form,
            headers={"Accept": "application/json"},
            timeout=10.0,
        )
    except httpx.HTTPError:
        raise CalendarProviderError("calendar_network_error") from None
    if resp.status_code != 200:
        raise CalendarProviderError("oauth_token_refresh_failed", http_status=resp.status_code)
    body = resp.json()
    access_token = body.get("access_token")
    if not access_token or not isinstance(access_token, str):
        raise CalendarProviderError("oauth_token_refresh_missing_access_token")
    raw_refresh = body.get("refresh_token")
    new_refresh = (
        raw_refresh.strip() if isinstance(raw_refresh, str) and raw_refresh.strip() else None
    )
    return OAuthTokenResult(
        access_token=access_token,
        refresh_token=new_refresh,
        expires_in=int(body.get("expires_in", 3600)),
    )


class GoogleCalendarAdapter:
    provider_id: CalendarOAuthProvider = "google"

    def exchange_code(self, code: str, code_verifier: str, redirect_uri: str) -> OAuthTokenResult:
        settings = get_settings()
        if not settings.google_calendar_client_id or not settings.google_calendar_client_secret:
            raise HTTPException(503, "google_calendar_oauth_not_configured")
        form = {
            "grant_type": "authorization_code",
            "client_id": settings.google_calendar_client_id,
            "client_secret": settings.google_calendar_client_secret.get_secret_value(),
            "code": code,
            "code_verifier": code_verifier,
            "redirect_uri": redirect_uri,
        }
        return _post_oauth_code_exchange(GOOGLE_TOKEN_URL, form, {"Accept": "application/json"})

    def refresh_access_token(self, refresh_token: str) -> OAuthTokenResult:
        settings = get_settings()
        if not settings.google_calendar_client_id or not settings.google_calendar_client_secret:
            raise CalendarProviderError("google_calendar_oauth_not_configured")
        form = {
            "grant_type": "refresh_token",
            "client_id": settings.google_calendar_client_id,
            "client_secret": settings.google_calendar_client_secret.get_secret_value(),
            "refresh_token": refresh_token,
        }
        return _post_oauth_refresh(GOOGLE_TOKEN_URL, form)

    def fetch_account_email(self, access_token: str) -> str | None:
        headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
        try:
            r = httpx.get(GOOGLE_USERINFO_URL, headers=headers, timeout=8.0)
            if r.status_code == 200:
                email = r.json().get("email")
                if isinstance(email, str) and "@" in email:
                    return email.strip().lower()
        except httpx.HTTPError:
            pass
        return None

    def list_events(
        self,
        conn: Any,
        access_token: str,
        window_start: datetime,
        window_end: datetime,
    ) -> _EventPageList:
        headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
        all_items: list[dict] = []
        page_token: str | None = None
        truncated = False
        try:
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
                    raise CalendarProviderError(
                        "google_calendar_http_error", http_status=resp.status_code
                    )
                body = resp.json()
                all_items.extend(body.get("items") or [])
                next_tok = body.get("nextPageToken")
                if not isinstance(next_tok, str) or not next_tok.strip():
                    break
                page_token = next_tok.strip()
                if page_idx == _MAX_CALENDAR_SYNC_PAGES - 1:
                    truncated = True
        except httpx.HTTPError:
            raise CalendarProviderError("calendar_network_error") from None
        out = _EventPageList(_parse_google_items(conn, all_items))
        out.truncated = truncated
        return out

    def write_protocol_link(
        self,
        ev: CalendarSyncedEvent,
        access_token: str,
        protocol_url: str,
        summary_text: str | None,
    ) -> bool:
        headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
        encoded_id = quote(ev.external_event_id, safe="")
        try:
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
                raise CalendarProviderError(
                    "insufficient_calendar_write_scope"
                    if _is_insufficient_scope_response(get_resp)
                    else "calendar_event_not_editable_by_guest",
                    http_status=403,
                )
            if get_resp.status_code != 200:
                raise CalendarProviderError(
                    "google_event_update_http_error", http_status=get_resp.status_code
                )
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
                raise CalendarProviderError(
                    "insufficient_calendar_write_scope"
                    if _is_insufficient_scope_response(patch_resp)
                    else "calendar_event_not_editable_by_guest",
                    http_status=403,
                )
            if patch_resp.status_code not in (200, 201):
                raise CalendarProviderError(
                    "google_event_update_http_error", http_status=patch_resp.status_code
                )
            return bool(ev.is_self_organized)
        except httpx.HTTPError:
            raise CalendarProviderError("calendar_network_error") from None


class MicrosoftGraphAdapter:
    provider_id: CalendarOAuthProvider = "microsoft"

    def exchange_code(self, code: str, code_verifier: str, redirect_uri: str) -> OAuthTokenResult:
        settings = get_settings()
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
        headers = {"Accept": "application/json"}
        if settings.microsoft_calendar_client_secret:
            form["client_secret"] = settings.microsoft_calendar_client_secret.get_secret_value()
        else:
            origin = f"{urlsplit(redirect_uri).scheme}://{urlsplit(redirect_uri).netloc}"
            headers["Origin"] = origin
        return _post_oauth_code_exchange(token_url, form, headers)

    def refresh_access_token(self, refresh_token: str) -> OAuthTokenResult:
        settings = get_settings()
        if not settings.microsoft_calendar_client_id:
            raise CalendarProviderError("microsoft_calendar_oauth_not_configured")
        token_url = _microsoft_token_url(settings.microsoft_calendar_tenant_id)
        form = {
            "grant_type": "refresh_token",
            "client_id": settings.microsoft_calendar_client_id,
            "refresh_token": refresh_token,
        }
        if settings.microsoft_calendar_client_secret:
            form["client_secret"] = settings.microsoft_calendar_client_secret.get_secret_value()
        return _post_oauth_refresh(token_url, form)

    def fetch_account_email(self, access_token: str) -> str | None:
        headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
        try:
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

    def list_events(
        self,
        conn: Any,
        access_token: str,
        window_start: datetime,
        window_end: datetime,
    ) -> _EventPageList:
        headers = {
            "Authorization": f"Bearer {access_token}",
            "Accept": "application/json",
            "Prefer": 'outlook.timezone="UTC"',
        }
        all_ms_items: list[dict] = []
        next_url: str = MICROSOFT_CALENDAR_VIEW_URL
        ms_params: dict[str, str] | None = {
            "startDateTime": window_start.isoformat(),
            "endDateTime": window_end.isoformat(),
            "$top": "250",
        }
        truncated = False
        try:
            for page_idx in range(_MAX_CALENDAR_SYNC_PAGES):
                resp = httpx.get(next_url, params=ms_params, headers=headers, timeout=12.0)
                if resp.status_code != 200:
                    raise CalendarProviderError(
                        "microsoft_calendar_http_error", http_status=resp.status_code
                    )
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
        except httpx.HTTPError:
            raise CalendarProviderError("calendar_network_error") from None
        out = _EventPageList(_parse_microsoft_items(conn, all_ms_items))
        out.truncated = truncated
        return out

    def write_protocol_link(
        self,
        ev: CalendarSyncedEvent,
        access_token: str,
        protocol_url: str,
        summary_text: str | None,
    ) -> bool:
        headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
        encoded_id = quote(ev.external_event_id, safe="")
        event_url = f"{MICROSOFT_EVENTS_URL}/{encoded_id}"
        try:
            get_resp = httpx.get(
                event_url,
                params={"$select": "id,body,isOrganizer"},
                headers=headers,
                timeout=10.0,
            )
            if get_resp.status_code == 403:
                raise CalendarProviderError("insufficient_calendar_write_scope", http_status=403)
            if get_resp.status_code != 200:
                raise CalendarProviderError(
                    "microsoft_event_update_http_error", http_status=get_resp.status_code
                )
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
                raise CalendarProviderError("insufficient_calendar_write_scope", http_status=403)
            if patch_resp.status_code not in (200, 201, 204):
                raise CalendarProviderError(
                    "microsoft_event_update_http_error", http_status=patch_resp.status_code
                )
            return bool(ev.is_self_organized)
        except httpx.HTTPError:
            raise CalendarProviderError("calendar_network_error") from None


_DEFAULT_PROVIDERS: dict[str, CalendarProvider] = {
    "google": GoogleCalendarAdapter(),
    "microsoft": MicrosoftGraphAdapter(),
}


def get_calendar_provider(provider: str) -> CalendarProvider:
    adapter = _DEFAULT_PROVIDERS.get(provider)
    if adapter is None:
        raise HTTPException(400, "Unsupported calendar OAuth provider")
    return adapter
