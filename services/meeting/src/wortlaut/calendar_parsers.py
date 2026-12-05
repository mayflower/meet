"""Pure Google Calendar and Microsoft Graph event/conference parsers."""

import html
import re
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from wortlaut.validation import (
    extract_calendar_agenda,
    normalize_meeting_url,
    unwrap_conference_redirect,
)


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


class _EventPageList(list):
    """List of parsed calendar events carrying whether upstream pagination hit the page cap."""

    def __init__(self, iterable=(), *, truncated: bool = False):
        super().__init__(iterable)
        self.truncated = truncated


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


def _parse_google_items(conn: Any, items: list[dict]) -> list[dict]:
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


def _parse_microsoft_items(conn: Any, items: list[dict]) -> list[dict]:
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
