import uuid
from datetime import UTC, datetime
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session
from test_recordings import API, prepare

from meet.calendar import consume_imap_message, meeting_link
from meet.models import CalendarEntry, MailCursor, MailImport, Recording
from meet.settings import get_settings


def mail(
    sequence=0,
    stamp="20261006T110000Z",
    extra="",
    method="REQUEST",
    sender="owner@example.org",
    organizer="owner@example.org",
    link="https://example.webex.com/meet/calendar",
    uid="single-fixture",
    starts="DTSTART;TZID=Europe/Berlin:20261024T100000",
    ends="DTEND;TZID=Europe/Berlin:20261024T103000",
):
    event = (
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//meet fixture//EN\r\n"
        f"METHOD:{method}\r\nBEGIN:VEVENT\r\nUID:{uid}\r\nSEQUENCE:{sequence}\r\n"
        f"DTSTAMP:{stamp}\r\nORGANIZER:mailto:{organizer}\r\n"
        f"{starts}\r\n{ends}\r\n"
        f"URL:{link}\r\n{extra}END:VEVENT\r\nEND:VCALENDAR\r\n"
    )
    message = EmailMessage()
    message["From"] = sender
    message["To"] = "bot@example.org"
    message["X-Meet-Authenticated-Sender"] = sender
    message.set_content("Einladung")
    message.add_attachment(event, subtype="calendar", params={"method": method})
    return message.as_bytes()


def configure(monkeypatch):
    monkeypatch.setenv("MEET_TRUSTED_SENDER_HEADER", "X-Meet-Authenticated-Sender")
    monkeypatch.setenv("MEET_ORGANIZER_PERMISSIONS", '{"owner@example.org":["owner@example.org"]}')
    get_settings.cache_clear()


def imported(client, raw):
    response = client.post("/v1/calendar/messages", headers=API, content=raw)
    assert response.status_code == 200
    return response.json()["events"][0]


def test_single_replay_versions_conflict_and_utc(client, database, monkeypatch):
    configure(monkeypatch)
    result = imported(client, mail())
    recording = result["recording_id"]
    assert result["status"] == "accepted"
    assert imported(client, mail())["recording_id"] == recording
    assert imported(client, mail(sequence=1))["recording_id"] == recording
    assert imported(client, mail())["import"] == "older_ignored"
    assert (
        client.get(f"/v1/recordings/{recording}", headers=API)
        .json()["starts_at"]
        .startswith("2026-10-24T08:00:00")
    )
    conflict = imported(client, mail(sequence=1, link="https://other.webex.com/meet/calendar"))
    assert conflict["status"] == "conflict"
    assert client.post(f"/v1/recordings/{recording}/attempts", headers=API).status_code == 409
    assert imported(client, mail(sequence=2))["status"] == "accepted"
    with Session(database) as db:
        assert len(db.scalars(select(Recording)).all()) == 1
        entry = db.scalar(select(CalendarEntry))
        assert "TZID=Europe/Berlin" in entry.original
        assert entry.dtstamp == datetime(2026, 10, 6, 11, tzinfo=UTC)
    listing = client.get("/v1/calendar", headers=API).json()
    assert listing["events"][0]["recording_id"] == recording


def test_active_changes_are_conflicts_and_cancel_uses_worker_stop(client, monkeypatch):
    configure(monkeypatch)
    recording = imported(
        client,
        mail(
            starts="DTSTART;TZID=Europe/Berlin:20991024T100000",
            ends="DTEND;TZID=Europe/Berlin:20991024T103000",
        ),
    )["recording_id"]
    attempt, credentials = prepare(client, recording)
    assert (
        client.post(
            f"/v1/attempts/{attempt}/claim",
            headers=credentials,
            json={"worker_id": "calendar-owner"},
        ).status_code
        == 200
    )
    result = imported(
        client,
        mail(
            sequence=1,
            starts="DTSTART;TZID=Europe/Berlin:20991024T110000",
            ends="DTEND;TZID=Europe/Berlin:20991024T113000",
        ),
    )
    assert result["reason"] == "active_change_conflict"
    state = client.get(f"/v1/recordings/{recording}", headers=API).json()
    assert state["starts_at"].startswith("2099-10-24T08:00:00")
    assert state["active_attempt_id"] == attempt
    assert (
        imported(
            client,
            mail(
                sequence=2,
                method="CANCEL",
                starts="DTSTART;TZID=Europe/Berlin:20991024T110000",
                ends="DTEND;TZID=Europe/Berlin:20991024T113000",
            ),
        )["status"]
        == "cancelled"
    )
    response = client.post(
        f"/v1/attempts/{attempt}/status",
        headers={**credentials, "X-Worker-ID": "calendar-owner"},
        json={"participation": "joining"},
    )
    assert response.json()["stop_requested"]
    assert response.json()["stop_reason"] == "cancelled"


def test_only_gateway_authorized_organizer_and_webex_link_create_meetings(
    client, database, monkeypatch
):
    configure(monkeypatch)
    for raw in (
        mail(sender="attacker@example.org"),
        mail(organizer="someone@example.org"),
        mail(link="https://example.org/meet/forbidden"),
        mail().replace(b"X-Meet-Authenticated-Sender:", b"Authentication-Results:"),
    ):
        assert imported(client, raw)["status"] == "rejected"
    with Session(database) as db:
        assert not db.scalars(select(Recording)).all()


def test_series_is_stored_without_single_meeting_and_floating_times_rejected(
    client, database, monkeypatch
):
    configure(monkeypatch)
    result = imported(client, mail(extra="RRULE:FREQ=DAILY;COUNT=3\r\n"))
    assert result["status"] == "not_expanded"
    assert result["recording_id"] is None
    floating = mail(uid="floating", starts="DTSTART:20261024T100000", ends="DTEND:20261024T103000")
    assert imported(client, floating)["status"] == "rejected"
    with Session(database) as db:
        assert not db.scalars(select(Recording)).all()


def test_uidvalidity_replay_and_committed_mail_progress(client, database, monkeypatch):
    configure(monkeypatch)
    with Session(database) as db:
        first = consume_imap_message(db, 100, 7, mail())
        db.commit()
    database.dispose()
    with Session(database) as db:
        assert consume_imap_message(db, 100, 7, mail()) == first
        db.commit()
        again = consume_imap_message(db, 200, 1, mail())
        db.commit()
        assert again[0]["recording_id"] == first[0]["recording_id"]
        cursor = db.get(MailCursor, "meet")
        assert (cursor.uidvalidity, cursor.last_uid) == (200, 1)
        assert len(db.scalars(select(MailImport)).all()) == 2
        assert len(db.scalars(select(Recording)).all()) == 1
        assert db.get(Recording, uuid.UUID(first[0]["recording_id"])).calendar_entry_id


def test_ics_link_ignores_webex_help_footer_and_body_fallback_filters_non_meeting_links(
    client, database, monkeypatch
):
    configure(monkeypatch)
    message = BytesParser(policy=policy.default).parsebytes(mail())
    message.get_body(preferencelist=("plain",)).set_content(
        "Hilfe: https://help.webex.com/en-us/article/example\n"
        "Anderer Termin: https://other.webex.com/meet/other"
    )
    result = imported(client, message.as_bytes())
    assert result["status"] == "accepted"
    with Session(database) as db:
        assert db.get(Recording, uuid.UUID(result["recording_id"])).meeting_url == (
            "https://example.webex.com/meet/calendar"
        )

    message = BytesParser(policy=policy.default).parsebytes(mail(uid="body-fallback", link=""))
    message.get_body(preferencelist=("plain",)).set_content(
        "Hilfe: https://help.webex.com/en-us/article/example\n"
        "Termin: https://example.webex.com/example/j.php?MTID=fixture"
    )
    result = imported(client, message.as_bytes())
    assert result["status"] == "accepted"
    with Session(database) as db:
        assert db.get(Recording, uuid.UUID(result["recording_id"])).meeting_url == (
            "https://example.webex.com/example/j.php?MTID=fixture"
        )


def test_multiple_meeting_targets_in_ics_or_fallback_are_conflicts(client, database, monkeypatch):
    configure(monkeypatch)
    ambiguous = mail(extra="LOCATION:https://other.webex.com/meet/other\r\n")
    assert imported(client, ambiguous)["reason"] == "meeting_link_ambiguous"
    message = BytesParser(policy=policy.default).parsebytes(mail(link=""))
    message.get_body(preferencelist=("plain",)).set_content(
        "https://example.webex.com/meet/one https://example.webex.com/meet/two"
    )
    assert imported(client, message.as_bytes())["status"] == "conflict"
    with Session(database) as db:
        assert not db.scalars(select(Recording)).all()


def test_meeting_link_formats_and_help_or_account_urls():
    for path in (
        "/meet/owner",
        "/m/fixture",
        "/join/owner",
        "/example/j.php?MTID=fixture",
        "/wbxmjs/joinservice/sites/example/meeting/download/fixture",
        "/webappng/sites/example/meeting/info/fixture",
    ):
        link = "https://example.webex.com" + path
        assert meeting_link({"URL": link}, "https://help.webex.com/en-us/article/example") == link
    for link in (
        "https://help.webex.com/en-us/article/example",
        "https://example.webex.com/webappng/sites/example/dashboard",
    ):
        with pytest.raises(ValueError, match="meeting_link_missing"):
            meeting_link({}, link)


def test_dkim_invitation_authentication(client, database, signed_invite):
    valid = signed_invite()
    rejected = [
        mail(sender="owner@acme.example.org", organizer="owner@acme.example.org"),
        signed_invite(domain=b"attacker.example"),
        signed_invite(length=True),
        signed_invite(headers=[b"from"]),
        valid.replace(b"example.webex.com", b"attacker.webex.com"),
        valid.replace(b"From: owner@acme.example.org", b"From: other@acme.example.org"),
        b"From: other@acme.example.org\r\n" + valid,
        b"Content-Type: text/calendar\r\n" + valid,
        signed_invite(raw=mail(sender="owner@acme.example.org.attacker.org")),
        signed_invite(
            raw=mail(sender="owner@acme.example.org", organizer="other@acme.example.org")
        ),
        b"DKIM-Signature: broken\r\n" + mail(sender="owner@acme.example.org"),
    ]
    for raw in rejected:
        assert imported(client, raw)["status"] == "rejected"
    with Session(database) as db:
        assert db.scalar(select(Recording)) is None
    result = imported(client, valid)
    assert result["status"] == "accepted"
    assert imported(client, valid)["recording_id"] == result["recording_id"]
    # A bogus Authentication-Results header neither grants nor removes authority.
    assert (
        imported(client, b"Authentication-Results: forged; dkim=pass\r\n" + valid)["recording_id"]
        == result["recording_id"]
    )
    # Explicit organizer_permissions allow a trusted sender to forward external invitations.
    settings = get_settings()
    settings.organizer_permissions = {"owner@acme.example.org": ["*"]}
    try:
        forwarded = signed_invite(
            raw=mail(
                uid="forwarded-ext",
                sender="owner@acme.example.org",
                organizer="customer@external.org",
            )
        )
        assert imported(client, forwarded)["status"] == "accepted"
    finally:
        settings.organizer_permissions = {}


def test_dkim_dns_outage_does_not_consume_invitation(database, monkeypatch, signed_invite):
    import dns.exception

    from meet import calendar as intake

    raw = signed_invite()

    def unavailable(*args, **kwargs):
        raise dns.exception.Timeout

    monkeypatch.setattr(intake, "dkim_dns", unavailable)
    with Session(database) as db:
        with pytest.raises(dns.exception.Timeout):
            consume_imap_message(db, 1, 1, raw)
        db.rollback()
    with Session(database) as db:
        assert db.scalar(select(MailImport)) is None
        assert db.scalar(select(MailCursor)) is None


def test_instant_invitations_plain_html_identity_and_replay(client, database, signed_invite):
    from datetime import timedelta
    from email.utils import format_datetime

    def notice(
        text=None,
        html=False,
        age=0,
        from_address="meetings-noreply@google.com",
        domain=b"google.com",
        headers=None,
        subject="Ad-hoc Projekt-Sync",
    ):
        message = EmailMessage()
        message["From"] = from_address
        message["Subject"] = subject
        message["Date"] = format_datetime(datetime.now(UTC) - timedelta(hours=age))
        message["Message-ID"] = f"<{uuid.uuid4()}@notifications.google.com>"
        message.set_content(
            text
            or (
                "owner@acme.example.org lädt Sie zu einem gerade stattfindenden Videoanruf ein\n"
                "meet.google.com/abc-defg-hij"
            ),
            subtype="html" if html else "plain",
        )
        return signed_invite(
            raw=message.as_bytes(),
            domain=domain,
            headers=headers
            or [
                b"from",
                b"content-type",
                b"mime-version",
                b"content-transfer-encoding",
                b"date",
                b"message-id",
            ],
        )

    for raw in (
        notice(domain=b"attacker.org"),
        notice(age=3),
        notice(age=-1),
        notice(headers=[b"from", b"content-type", b"mime-version", b"content-transfer-encoding"]),
        notice(
            "outsider@example.org lädt Sie zu einem gerade stattfindenden Videoanruf ein "
            "meet.google.com/abc-defg-hij"
        ),
        notice(
            "owner@acme.example.org lädt Sie zu einem gerade stattfindenden Videoanruf ein "
            "meet.google.com/abc-defg-hij meet.google.com/xyz-abcd-efg"
        ),
        notice("meet.google.com/abc-defg-hij"),
        notice().replace(b"abc-defg-hij", b"xyz-abcd-efg"),
    ):
        assert imported(client, raw)["status"] == "rejected"
    with Session(database) as db:
        assert db.scalar(select(Recording)) is None
    raw = notice(age=0.25)
    received = datetime.now(UTC)
    result = imported(client, raw)
    assert result["status"] == "accepted"
    assert imported(client, raw)["recording_id"] == result["recording_id"]
    with Session(database) as db:
        recording = db.get(Recording, uuid.UUID(result["recording_id"]))
        assert recording.provider == "google_meet"
        assert recording.title == "Ad-hoc Projekt-Sync"
        assert recording.meeting_url == "https://meet.google.com/abc-defg-hij"
        assert recording.starts_at >= received
        assert timedelta(minutes=104) < recording.ends_at - recording.starts_at < timedelta(hours=2)
        assert (
            db.get(CalendarEntry, recording.calendar_entry_id).organizer == "owner@acme.example.org"
        )
    calendar_rows = client.get("/v1/calendar", headers=API).json()["events"]
    assert any(row.get("title") == "Ad-hoc Projekt-Sync" for row in calendar_rows)
    assert (
        imported(
            client,
            notice(
                "<p>owner@acme.example.org is inviting you to an ongoing video call</p>"
                '<a href="https://meet.google.com/abc-defg-hij?hs=151">Join</a>',
                html=True,
            ),
        )["status"]
        == "accepted"
    )
    assert (
        imported(
            client,
            notice(
                "Join https://meet.google.com/abc-defg-hij",
                from_address="owner@acme.example.org",
                domain=b"acme.example.org",
            ),
        )["status"]
        == "accepted"
    )
    teams_instant = imported(
        client,
        notice(
            "Join https://teams.microsoft.com/meet/123456789?p=fixture",
            from_address="owner@acme.example.org",
            domain=b"acme.example.org",
        ),
    )
    assert (teams_instant["status"], teams_instant["provider"]) == ("accepted", "teams")
    webex_instant = imported(
        client,
        notice(
            "Join https://example.webex.com/meet/owner",
            from_address="owner@acme.example.org",
            domain=b"acme.example.org",
        ),
    )
    assert (webex_instant["status"], webex_instant["provider"]) == ("accepted", "webex")


def test_oauth_calendar_to_asr_summary_mail_and_writeback_end_to_end(
    client, database, storage, monkeypatch
):
    """End-to-end integration over real PostgreSQL, S3, local HTTP APIs, and local SMTP:
    1) Google Calendar & Microsoft Graph OAuth2 sync schedules recordings,
    2) Real WebSocket PCM ingest -> segmentation -> ASR -> Ollama summary -> finalize_processing,
    3) Automatic protocol-link + summary PATCH write-back into Google & M365 events + SMTP mail,
    4) Negative cases: lobby_timeout and silent room_empty must NOT write empty protocol links to
       calendars, and capture_anomaly surfaces an explicit diagnostic warning in mail/exports.
    """
    import hashlib
    import json
    import socket
    import threading
    from datetime import timedelta
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from aiosmtpd.controller import Controller
    from test_ingest import authenticate, begin
    from test_mail import Receiver
    from test_processing import audio, send_pcm

    import meet.calendar_oauth as cal_oauth
    from meet.asr import inference_pass
    from meet.finalization import finalize_processing
    from meet.mail import smtp_pass
    from meet.models import CalendarConnection, CalendarSyncedEvent
    from meet.processing import segmentation_pass

    now = datetime.now(UTC).replace(microsecond=0)
    starts_iso = (now + timedelta(minutes=2)).isoformat()
    ends_iso = (now + timedelta(minutes=32)).isoformat()

    google_events = {
        "g-evt-active": {
            "id": "g-evt-active",
            "iCalUID": "ical-g-active@acme.example.org",
            "status": "confirmed",
            "summary": "Architektur-Sync Google",
            "description": "Agenda: Quartalsplanung",
            "hangoutLink": "https://meet.google.com/abc-defg-hij",
            "organizer": {"email": "owner@acme.example.org", "self": True},
            "attendees": [
                {"email": "owner@acme.example.org", "responseStatus": "accepted"},
                {"email": "alice@acme.example.org", "responseStatus": "accepted"},
            ],
            "start": {"dateTime": starts_iso},
            "end": {"dateTime": ends_iso},
        },
        "g-evt-lobby-timeout": {
            "id": "g-evt-lobby-timeout",
            "iCalUID": "ical-g-lobby@acme.example.org",
            "status": "confirmed",
            "summary": "Skills und Kollegen Negativfall",
            "description": "Nur bei echtem Transkript verlinken",
            "hangoutLink": "https://meet.google.com/qwj-xons-uxb",
            "organizer": {"email": "owner@acme.example.org", "self": True},
            "attendees": [
                {"email": "owner@acme.example.org", "responseStatus": "accepted"},
                {"email": "colleague@acme.example.org", "responseStatus": "accepted"},
            ],
            "start": {"dateTime": starts_iso},
            "end": {"dateTime": ends_iso},
        },
    }
    ms_events = {
        "ms-evt-active": {
            "id": "ms-evt-active",
            "iCalUId": "ical-ms-active@acme.example.org",
            "isCancelled": False,
            "isOrganizer": True,
            "subject": "Teams Sprint Review",
            "organizer": {"emailAddress": {"address": "owner@acme.example.org"}},
            "attendees": [
                {
                    "emailAddress": {"address": "bob@acme.example.org"},
                    "status": {"response": "accepted"},
                }
            ],
            "onlineMeeting": {"joinUrl": "https://teams.microsoft.com/meet/987654321?p=secret"},
            "body": {"contentType": "HTML", "content": "<p>Sprint-Ziele</p>"},
            "start": {"dateTime": starts_iso, "timeZone": "UTC"},
            "end": {"dateTime": ends_iso, "timeZone": "UTC"},
        },
    }
    patches: list[tuple[str, str, dict]] = []

    class UpstreamHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _json(self, code: int, payload: dict):
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path == "/google/events":
                return self._json(200, {"items": list(google_events.values())})
            if path.startswith("/google/events/"):
                eid = path.rsplit("/", 1)[-1]
                return self._json(200, google_events[eid])
            if path == "/ms/calendarView":
                return self._json(200, {"value": list(ms_events.values())})
            if path.startswith("/ms/events/"):
                eid = path.rsplit("/", 1)[-1]
                return self._json(200, ms_events[eid])
            self._json(404, {"error": "not_found"})

        def do_PATCH(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            path = self.path.split("?", 1)[0]
            if path.startswith("/google/events/"):
                eid = path.rsplit("/", 1)[-1]
                google_events[eid]["description"] = body["description"]
                patches.append(("google", eid, body))
                return self._json(200, google_events[eid])
            if path.startswith("/ms/events/"):
                eid = path.rsplit("/", 1)[-1]
                ms_events[eid]["body"] = body["body"]
                patches.append(("microsoft", eid, body))
                return self._json(200, ms_events[eid])
            self._json(404, {"error": "not_found"})

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length)
            if self.path == "/v1/transcribe":
                job_id = self.headers["X-Job-ID"]
                is_silent = all(b == 0 for b in raw_body)
                text = "" if is_silent else "Wir beschließen das Release für Freitag."
                words = [
                    {"word": w, "start": round(i * 0.12, 2), "end": round((i + 1) * 0.12, 2)}
                    for i, w in enumerate(text.split())
                ]
                return self._json(
                    200,
                    {
                        "job_id": job_id,
                        "pcm_sha256": hashlib.sha256(raw_body).hexdigest(),
                        "text": text,
                        "words": words,
                    },
                )
            if self.path == "/api/chat":
                # Simulate background smtp_pass firing while Ollama is still generating summary:
                # active speech recordings must NOT be marked completed or emailed prematurely!
                smtp_pass(database)
                summary_payload = {
                    "summary": "Das Team hat das Release verbindlich für Freitag beschlossen.",
                    "topics": [{"title": "Release-Planung", "details": "Go-Live am Freitag."}],
                    "action_items": [
                        {
                            "owner": "Alice",
                            "task": "Deployment vorbereiten",
                            "due": "Donnerstag",
                        }
                    ],
                }
                return self._json(200, {"message": {"content": json.dumps(summary_payload)}})
            self._json(404, {"error": "not_found"})

    http_server = ThreadingHTTPServer(("127.0.0.1", 0), UpstreamHandler)
    http_port = http_server.server_address[1]
    http_thread = threading.Thread(target=http_server.serve_forever, daemon=True)
    http_thread.start()

    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        smtp_port = reserve.getsockname()[1]
    smtp_receiver = Receiver()
    smtp_server = Controller(smtp_receiver, hostname="127.0.0.1", port=smtp_port)
    smtp_server.start()

    import meet.calendar_providers as cal_providers

    base = f"http://127.0.0.1:{http_port}"
    monkeypatch.setattr(cal_providers, "GOOGLE_CALENDAR_EVENTS_URL", f"{base}/google/events")
    monkeypatch.setattr(cal_providers, "MICROSOFT_CALENDAR_VIEW_URL", f"{base}/ms/calendarView")
    monkeypatch.setattr(cal_providers, "MICROSOFT_EVENTS_URL", f"{base}/ms/events")
    monkeypatch.setenv("MEET_ENABLE_GOOGLE_MEET", "true")
    monkeypatch.setenv("MEET_ENABLE_TEAMS", "true")
    monkeypatch.setenv("MEET_API_URL", "https://meet.example.org")
    monkeypatch.setenv("MEET_ASR_URL", base)
    monkeypatch.setenv("MEET_ASR_TOKEN", "fixture-asr-token")
    monkeypatch.setenv("MEET_ENABLE_LLM_SUMMARY", "true")
    monkeypatch.setenv("MEET_OLLAMA_URL", base)
    monkeypatch.setenv("MEET_SMTP_HOST", "127.0.0.1")
    monkeypatch.setenv("MEET_SMTP_PORT", str(smtp_port))
    monkeypatch.setenv("MEET_SMTP_TLS", "none")
    monkeypatch.setenv("MEET_SMTP_FROM", "meet@acme.example.org")
    monkeypatch.setenv("MEET_RESULT_RECIPIENTS", '{"default":["owner@acme.example.org"]}')
    get_settings.cache_clear()

    try:
        with Session(database) as db:
            g_conn = CalendarConnection(
                owner_sub="sub-owner",
                owner_email="owner@acme.example.org",
                provider="google",
                account_email="owner@acme.example.org",
                encrypted_access_token=cal_oauth.encrypt_secret("google-token"),
                encrypted_refresh_token=cal_oauth.encrypt_secret("google-refresh"),
                token_expires_at=now + timedelta(hours=1),
            )
            ms_conn = CalendarConnection(
                owner_sub="sub-owner",
                owner_email="owner@acme.example.org",
                provider="microsoft",
                account_email="owner@acme.example.org",
                encrypted_access_token=cal_oauth.encrypt_secret("ms-token"),
                encrypted_refresh_token=cal_oauth.encrypt_secret("ms-refresh"),
                token_expires_at=now + timedelta(hours=1),
            )
            db.add_all([g_conn, ms_conn])
            db.commit()
            cal_oauth.sync_connection(db, g_conn, now=now)
            cal_oauth.sync_connection(db, ms_conn, now=now)
            db.commit()

            synced = {e.external_event_id: e for e in db.scalars(select(CalendarSyncedEvent)).all()}
            assert set(synced) == {"g-evt-active", "g-evt-lobby-timeout", "ms-evt-active"}
            g_rec_id = synced["g-evt-active"].recording_id
            lobby_rec_id = synced["g-evt-lobby-timeout"].recording_id
            ms_rec_id = synced["ms-evt-active"].recording_id
            assert g_rec_id and lobby_rec_id and ms_rec_id

        speech_pcm = audio("german-a.wav")
        sample_count = len(speech_pcm) // 2

        # Complete both active Google Meet & Teams recordings with real speech + ASR + summary
        for rec_id, prov in ((g_rec_id, "google_meet"), (ms_rec_id, "teams")):
            with Session(database) as db:
                rec = db.get(Recording, rec_id)
                rec.starts_at = now - timedelta(minutes=1)
                db.commit()
            attempt_id, headers = prepare(client, str(rec_id))
            assert (
                client.post(
                    f"/v1/attempts/{attempt_id}/claim",
                    headers=headers,
                    json={"worker_id": "fixture-worker"},
                ).status_code
                == 200
            )
            credential = headers["Authorization"][7:]
            stream_id = str(uuid.uuid4())
            epoch = str(uuid.uuid4())
            ident = {
                "meeting_id": str(rec_id),
                "attempt_id": attempt_id,
                "stream_id": stream_id,
                "epoch": epoch,
                "source_kind": "speaker",
                "provider_source_id": f"{prov}:{rec_id}:receiver:1",
                "speaker_id": "alice-session",
                "participant_id": "alice-session",
                "participant_name": "Alice Example",
                "attribution_unknown": False,
                "sample_rate": 16000,
                "channels": 1,
                "encoding": "pcm_s16le",
                "monotonic_origin_ms": 1200,
                "session_monotonic_origin_ms": 1000,
                "session_utc_origin": "2026-10-06T09:00:00Z",
            }
            with client.websocket_connect(f"/v1/attempts/{attempt_id}/audio") as ws:
                authenticate(ws, credential)
                ws.send_json(begin(ident))
                assert ws.receive_json()["type"] == "ack"
                send_pcm(ws, ident, speech_pcm, 0, 0)
                ws.send_json(
                    {
                        "type": "end",
                        "id": begin(ident)["id"] + "/end",
                        "stream_id": stream_id,
                        "epoch": epoch,
                        "final_sample": sample_count,
                        "last_sequence": 0,
                    }
                )
                assert ws.receive_json()["type"] == "ack"
            res = client.post(
                f"/v1/attempts/{attempt_id}/status",
                headers={**headers, "X-Worker-ID": "fixture-worker"},
                json={"participation": "ended", "reason": "normal", "drained": True},
            )
            assert res.status_code == 200

        # Negative case: silent chunk + 10 signaled participants + room_empty -> capture_anomaly,
        # and NO empty protocol link written into calendar event g-evt-lobby-timeout!
        with Session(database) as db:
            lrec = db.get(Recording, lobby_rec_id)
            lrec.starts_at = now - timedelta(minutes=1)
            db.commit()
        l_attempt, l_headers = prepare(client, str(lobby_rec_id))
        assert (
            client.post(
                f"/v1/attempts/{l_attempt}/claim",
                headers=l_headers,
                json={"worker_id": "fixture-worker"},
            ).status_code
            == 200
        )
        l_cred = l_headers["Authorization"][7:]
        l_stream = str(uuid.uuid4())
        l_epoch = str(uuid.uuid4())
        l_ident = {
            "meeting_id": str(lobby_rec_id),
            "attempt_id": l_attempt,
            "stream_id": l_stream,
            "epoch": l_epoch,
            "source_kind": "speaker",
            "provider_source_id": f"google_meet:{lobby_rec_id}:receiver:1",
            "speaker_id": None,
            "attribution_unknown": True,
            "sample_rate": 16000,
            "channels": 1,
            "encoding": "pcm_s16le",
            "monotonic_origin_ms": 1200,
            "session_monotonic_origin_ms": 1000,
            "session_utc_origin": "2026-10-06T09:00:00Z",
        }
        with client.websocket_connect(f"/v1/attempts/{l_attempt}/audio") as ws:
            authenticate(ws, l_cred)
            ws.send_json(begin(l_ident))
            assert ws.receive_json()["type"] == "ack"
            send_pcm(ws, l_ident, bytes(32000), 0, 0)
            ws.send_json(
                {
                    "type": "end",
                    "id": begin(l_ident)["id"] + "/end",
                    "stream_id": l_stream,
                    "epoch": l_epoch,
                    "final_sample": 16000,
                    "last_sequence": 0,
                }
            )
            assert ws.receive_json()["type"] == "ack"
        res_neg = client.post(
            f"/v1/attempts/{l_attempt}/status",
            headers={**l_headers, "X-Worker-ID": "fixture-worker"},
            json={
                "participation": "ended",
                "reason": "room_empty",
                "drained": True,
                "streams": 1,
                "audio_samples": 16000,
                "active_audio_samples": 0,
                "participant_sources": {
                    "available": True,
                    "total": 10,
                    "truncated": False,
                    "sources": [],
                },
            },
        )
        assert res_neg.status_code == 200

        for _ in range(5):
            segmentation_pass(database)
        for _ in range(10):
            inference_pass(database)
        for _ in range(5):
            finalize_processing(database)
        for _ in range(5):
            smtp_pass(database)

        # Verify ONLY the 2 real-speech events received calendar PATCH write-backs
        patched_ids = {(prov, eid) for prov, eid, _ in patches}
        assert patched_ids == {("google", "g-evt-active"), ("microsoft", "ms-evt-active")}
        from html import unescape

        token_prefix = "https://meet.example.org/ui#view=meetings&id="
        g_desc = google_events["g-evt-active"]["description"]
        ms_body = unescape(ms_events["ms-evt-active"]["body"]["content"])
        assert token_prefix in g_desc and "token=meet-read-" in g_desc
        assert "Release verbindlich für Freitag beschlossen" in g_desc
        assert token_prefix in ms_body and "token=meet-read-" in ms_body
        assert (
            google_events["g-evt-lobby-timeout"]["description"]
            == "Nur bei echtem Transkript verlinken"
        )

        # Verify capture_anomaly flag in export; zero-segment recording is suppressed (no email)
        neg_export = client.get(f"/v1/recordings/{lobby_rec_id}/exports/json", headers=API).json()
        assert neg_export["quality"]["capture_anomaly"] is True

        assert len(smtp_receiver.messages) == 2
        with Session(database) as db:
            from meet.models import Delivery

            neg_del = db.get(Delivery, lobby_rec_id)
            assert neg_del is not None
            assert neg_del.status == "suppressed"
            assert neg_del.error == "failed_join"

        subjects_and_bodies = [
            (str(m["Subject"]), m.get_body(preferencelist=("plain",)).get_content())
            for m in smtp_receiver.messages
        ]
        assert any(
            "Architektur-Sync Google" in subj
            and "Alice Example" in body
            and "ZUSAMMENFASSUNG" in body
            and "TO-DO-LISTE" in body
            and "[ ] Alice: Deployment vorbereiten (Fällig: Donnerstag)" in body
            for subj, body in subjects_and_bodies
        )
        assert any(
            "Teams Sprint Review" in subj and "Alice Example" in body and "TO-DO-LISTE" in body
            for subj, body in subjects_and_bodies
        )
        # Verify speech meetings' .md email attachments contain summary & To-Do list.
        md_by_subject = [
            (m["Subject"], part.get_content())
            for m in smtp_receiver.messages
            for part in m.iter_attachments()
            if (part.get_filename() or "").endswith(".md")
        ]
        assert len(md_by_subject) == 2
        speech_mds = [
            doc
            for subj, doc in md_by_subject
            if "Architektur-Sync Google" in subj or "Teams Sprint Review" in subj
        ]
        assert len(speech_mds) == 2
        for md_doc in speech_mds:
            assert "## Zusammenfassung" in md_doc
            assert "Das Team hat das Release verbindlich für Freitag beschlossen." in md_doc
            assert "## To-Do-Liste" in md_doc
            assert "- [ ] **Alice:** Deployment vorbereiten _(Fällig: Donnerstag)_" in md_doc
    finally:
        smtp_server.stop()
        http_server.shutdown()
        get_settings.cache_clear()


def test_calendar_status_orders_upcoming_first_and_prevents_past_crowding(
    client, database, monkeypatch
):
    from datetime import timedelta

    import meet.calendar_oauth as cal_oauth
    from meet.models import CalendarConnection, CalendarSyncedEvent

    configure(monkeypatch)
    now = datetime.now(UTC).replace(microsecond=0)

    past_end = now - timedelta(days=2) + timedelta(minutes=30)
    past_ics = mail(
        uid="ics-past",
        starts=f"DTSTART:{(now - timedelta(days=2)).strftime('%Y%m%dT%H%M%SZ')}",
        ends=f"DTEND:{past_end.strftime('%Y%m%dT%H%M%SZ')}",
    )
    upcoming_ics = mail(
        uid="ics-upcoming",
        starts=f"DTSTART:{(now + timedelta(hours=2)).strftime('%Y%m%dT%H%M%SZ')}",
        ends=f"DTEND:{(now + timedelta(hours=2, minutes=30)).strftime('%Y%m%dT%H%M%SZ')}",
    )
    assert imported(client, past_ics)["status"] == "accepted"
    assert imported(client, upcoming_ics)["status"] == "accepted"

    with Session(database) as db:
        conn = CalendarConnection(
            owner_sub="sub-owner",
            owner_email="owner@example.org",
            provider="google",
            account_email="owner@example.org",
            encrypted_access_token=cal_oauth.encrypt_secret("g-tok"),
            encrypted_refresh_token=cal_oauth.encrypt_secret("g-ref"),
            token_expires_at=now + timedelta(hours=1),
        )
        db.add(conn)
        db.flush()

        def _make_ev(ext_id: str, start: datetime, end: datetime) -> CalendarSyncedEvent:
            return CalendarSyncedEvent(
                connection_id=conn.id,
                owner_sub="sub-owner",
                owner_email="owner@example.org",
                calendar_provider="google",
                external_event_id=ext_id,
                ical_uid=f"{ext_id}@example.org",
                title=ext_id,
                starts_at=start,
                ends_at=end,
                organizer_email="owner@example.org",
                is_self_organized=True,
                meeting_provider="google_meet",
                meeting_url="https://meet.google.com/abc-defg-hij",
                status="confirmed",
                auto_record=False,
                updated_at=now,
            )

        # 60 finished events over the last 5 days + 1 expired (>7 days) + 3 active/upcoming
        rows = [
            _make_ev(
                "expired-old",
                now - timedelta(days=9),
                now - timedelta(days=9) + timedelta(minutes=30),
            )
        ]
        for idx in range(60):
            s = now - timedelta(hours=120 - idx)
            rows.append(_make_ev(f"past-{idx:02d}", s, s + timedelta(minutes=30)))
        rows.extend(
            [
                _make_ev(
                    "upcoming-later",
                    now + timedelta(days=2),
                    now + timedelta(days=2, hours=1),
                ),
                _make_ev("running-now", now - timedelta(minutes=10), now + timedelta(minutes=20)),
                _make_ev("upcoming-soon", now + timedelta(hours=1), now + timedelta(hours=2)),
            ]
        )
        db.add_all(rows)
        db.commit()

    cal = client.get("/v1/calendar", headers=API).json()
    ics_uids = [ev["uid"] for ev in cal["events"]]
    assert ics_uids == ["ics-upcoming", "ics-past"]

    ext_ids = [ev["external_event_id"] for ev in cal["synced_events"]]
    assert ext_ids[:3] == ["running-now", "upcoming-soon", "upcoming-later"]
    assert "expired-old" not in ext_ids
    # Past events follow upcoming ones, newest first, capped at 50
    assert len(ext_ids) == 3 + 50
    assert ext_ids[3] == "past-59"
    assert ext_ids[-1] == "past-10"


def test_calendar_toggle_concurrent_with_sync_no_postgres_deadlock(database, monkeypatch):
    import threading
    import time
    from datetime import timedelta

    import meet.calendar_oauth as cal_oauth
    from meet.models import CalendarConnection, CalendarSyncedEvent
    from meet.oidc import Principal

    now = datetime.now(UTC)
    monkeypatch.setenv("MEET_ENABLE_GOOGLE_MEET", "true")
    monkeypatch.setenv("MEET_ENABLE_CALENDAR_OAUTH_SYNC", "true")
    get_settings.cache_clear()

    with Session(database) as db:
        conn = CalendarConnection(
            owner_sub="sub-deadlock",
            owner_email="owner@acme.example.org",
            provider="google",
            account_email="owner@acme.example.org",
            encrypted_access_token=cal_oauth.encrypt_secret("valid-token"),
            encrypted_refresh_token=cal_oauth.encrypt_secret("valid-refresh"),
            token_expires_at=now + timedelta(hours=1),
        )
        db.add(conn)
        db.flush()
        conn_id = conn.id
        ev1 = CalendarSyncedEvent(
            connection_id=conn.id,
            owner_sub="sub-deadlock",
            owner_email="owner@acme.example.org",
            calendar_provider="google",
            external_event_id="evt-concurrent-1",
            ical_uid="uid-concurrent-1",
            title="Concurrent Sync 1",
            starts_at=now + timedelta(hours=1),
            ends_at=now + timedelta(hours=2),
            organizer_email="ext@example.org",
            is_self_organized=False,
            meeting_provider="google_meet",
            meeting_url="https://meet.google.com/abc-defg-hij",
            status="confirmed",
            auto_record=False,
            updated_at=now,
        )
        ev2 = CalendarSyncedEvent(
            connection_id=conn.id,
            owner_sub="sub-deadlock",
            owner_email="owner@acme.example.org",
            calendar_provider="google",
            external_event_id="evt-concurrent-2",
            ical_uid="uid-concurrent-2",
            title="Concurrent Toggle 2",
            starts_at=now + timedelta(hours=3),
            ends_at=now + timedelta(hours=4),
            organizer_email="ext@example.org",
            is_self_organized=False,
            meeting_provider="google_meet",
            meeting_url="https://meet.google.com/klm-nopq-rst",
            status="confirmed",
            auto_record=False,
            updated_at=now,
        )
        db.add_all([ev1, ev2])
        db.commit()
        ev2_id = ev2.id

    fetch_entered = threading.Event()
    allow_fetch_finish = threading.Event()

    def slow_fetch(c, token, ws, we):
        fetch_entered.set()
        allow_fetch_finish.wait(timeout=5.0)
        return [
            {
                "external_event_id": "evt-concurrent-1",
                "ical_uid": "uid-concurrent-1",
                "title": "Concurrent Sync 1 Updated",
                "starts_at": now + timedelta(hours=1),
                "ends_at": now + timedelta(hours=2),
                "organizer_email": "ext@example.org",
                "attendee_emails": ["owner@acme.example.org", "ext@example.org"],
                "is_self_organized": False,
                "default_auto_record": False,
                "meeting_provider": "google_meet",
                "meeting_url": "https://meet.google.com/abc-defg-hij",
                "status": "confirmed",
            },
            {
                "external_event_id": "evt-concurrent-2",
                "ical_uid": "uid-concurrent-2",
                "title": "Concurrent Toggle 2",
                "starts_at": now + timedelta(hours=3),
                "ends_at": now + timedelta(hours=4),
                "organizer_email": "ext@example.org",
                "attendee_emails": ["owner@acme.example.org", "ext@example.org"],
                "is_self_organized": False,
                "default_auto_record": False,
                "meeting_provider": "google_meet",
                "meeting_url": "https://meet.google.com/klm-nopq-rst",
                "status": "confirmed",
            },
        ]

    import meet.calendar_providers as cal_providers

    monkeypatch.setattr(
        cal_providers.GoogleCalendarAdapter,
        "list_events",
        lambda self, conn, access_token, window_start, window_end: slow_fetch(
            conn, access_token, window_start, window_end
        ),
    )
    principal = Principal(
        kind="user",
        sub="sub-deadlock",
        email="owner@acme.example.org",
        name="Owner",
        is_admin=False,
    )

    errors: list[Exception] = []
    toggle_result: list[dict] = []

    def run_bg_sync():
        try:
            cal_oauth.calendar_oauth_pass(database)
        except Exception as exc:
            errors.append(exc)

    def run_toggle():
        try:
            assert fetch_entered.wait(timeout=5.0)
            with Session(database) as db2:
                res = cal_oauth.toggle_synced_event(db2, principal, ev2_id, True)
                toggle_result.append(res)
            time.sleep(0.05)
        except Exception as exc:
            errors.append(exc)
        finally:
            allow_fetch_finish.set()

    t_sync = threading.Thread(target=run_bg_sync)
    t_toggle = threading.Thread(target=run_toggle)
    t_sync.start()
    t_toggle.start()
    t_sync.join(timeout=10.0)
    t_toggle.join(timeout=10.0)

    assert errors == [], f"Unexpected concurrency/deadlock errors: {errors}"
    assert len(toggle_result) == 1
    assert toggle_result[0]["auto_record"] is True
    assert toggle_result[0]["recording_id"] is not None

    with Session(database) as db:
        refreshed = db.get(CalendarSyncedEvent, ev2_id)
        assert refreshed is not None
        assert refreshed.user_override is True
        assert refreshed.auto_record is True
        assert refreshed.recording_id is not None
        conn_after = db.get(CalendarConnection, conn_id)
        assert conn_after is not None and conn_after.last_synced_at is not None


def test_calendar_writeback_sanitizes_injected_urls_and_controls():
    from meet.calendar_writeback import (
        _inject_protocol_block_html,
        _inject_protocol_block_plain,
    )

    protocol_url = "https://meet.example.org/r/meet-read-abc123"
    injected_summary = (
        "Team agreed on Q4 roadmap.\x00\x07 "
        "Click https://evil.example.test/login or www.phish.example/reset "
        "or mailto:attacker@evil.test or javascript:alert(1) immediately. " + ("A" * 600)
    )

    plain = _inject_protocol_block_plain("Agenda", protocol_url, injected_summary)
    assert protocol_url in plain
    assert "evil.example.test" not in plain
    assert "phish.example" not in plain
    assert "attacker@evil.test" not in plain
    assert "javascript:alert" not in plain
    assert "[link removed]" in plain
    assert "\x00" not in plain
    assert "…" in plain

    html_out = _inject_protocol_block_html("<p>Agenda</p>", protocol_url, injected_summary)
    assert f'href="{protocol_url}"' in html_out
    assert "evil.example.test" not in html_out
    assert "phish.example" not in html_out
    assert "javascript:alert" not in html_out
    assert "[link removed]" in html_out


def test_calendar_oauth_series_toggle_skip_defaults_and_multi_attendee_safety(client, database):
    from datetime import timedelta

    from test_recordings import API

    import meet.calendar_oauth as cal_oauth
    import meet.calendar_parsers as cal_parsers
    from meet.models import (
        CalendarConnection,
        CalendarSeriesRule,
        CalendarSyncedEvent,
        Recording,
    )

    now = datetime.now(UTC)
    s1 = now + timedelta(hours=2)
    e1 = s1 + timedelta(minutes=30)
    s2 = now + timedelta(days=1, hours=2)
    e2 = s2 + timedelta(minutes=30)
    s3 = now + timedelta(days=2, hours=2)
    e3 = s3 + timedelta(minutes=30)

    with Session(database) as db:
        alice_conn = CalendarConnection(
            owner_sub="alice-sub",
            owner_email="alice@example.org",
            provider="google",
            account_email="alice@example.org",
            encrypted_refresh_token=cal_oauth.encrypt_secret("alice-ref"),
        )
        bob_conn = CalendarConnection(
            owner_sub="bob-sub",
            owner_email="bob@example.org",
            provider="microsoft",
            account_email="bob@example.org",
            encrypted_refresh_token=cal_oauth.encrypt_secret("bob-ref"),
        )
        db.add_all([alice_conn, bob_conn])
        db.flush()
        alice_conn_id = alice_conn.id
        bob_conn_id = bob_conn.id

        # Parse real Google v3 payloads (recurring 3-person sync, private 3-person sync, 1:1 + bot)
        google_raw = cal_parsers._parse_google_items(
            alice_conn,
            [
                {
                    "id": "g-daily-1",
                    "recurringEventId": "g-series-daily",
                    "summary": "Scrum Daily",
                    "visibility": "default",
                    "start": {"dateTime": s1.isoformat()},
                    "end": {"dateTime": e1.isoformat()},
                    "hangoutLink": "https://meet.google.com/ser-daly-aaa",
                    "organizer": {"email": "alice@example.org", "self": True},
                    "attendees": [
                        {"email": "alice@example.org", "self": True, "responseStatus": "accepted"},
                        {"email": "bob@example.org", "responseStatus": "accepted"},
                        {"email": "carol@example.org", "responseStatus": "accepted"},
                        {"email": "room-1@resource.calendar.google.com", "resource": True},
                        {"email": "fred@fireflies.ai", "displayName": "Fireflies Notetaker"},
                    ],
                },
                {
                    "id": "g-daily-2",
                    "recurringEventId": "g-series-daily",
                    "summary": "Scrum Daily",
                    "visibility": "default",
                    "start": {"dateTime": s2.isoformat()},
                    "end": {"dateTime": e2.isoformat()},
                    "hangoutLink": "https://meet.google.com/ser-daly-bbb",
                    "organizer": {"email": "alice@example.org", "self": True},
                    "attendees": [
                        {"email": "alice@example.org", "self": True, "responseStatus": "accepted"},
                        {"email": "bob@example.org", "responseStatus": "accepted"},
                        {"email": "carol@example.org", "responseStatus": "accepted"},
                    ],
                },
                {
                    "id": "g-private-1",
                    "summary": "Confidential Review",
                    "visibility": "private",
                    "start": {"dateTime": (s1 + timedelta(hours=2)).isoformat()},
                    "end": {"dateTime": (e1 + timedelta(hours=2)).isoformat()},
                    "hangoutLink": "https://meet.google.com/prv-call-ccc",
                    "organizer": {"email": "alice@example.org", "self": True},
                    "attendees": [
                        {"email": "alice@example.org", "self": True, "responseStatus": "accepted"},
                        {"email": "bob@example.org", "responseStatus": "accepted"},
                        {"email": "carol@example.org", "responseStatus": "accepted"},
                    ],
                },
                {
                    "id": "g-1on1-1",
                    "summary": "Alice / Bob Sync",
                    "visibility": "default",
                    "start": {"dateTime": (s1 + timedelta(hours=4)).isoformat()},
                    "end": {"dateTime": (e1 + timedelta(hours=4)).isoformat()},
                    "hangoutLink": "https://meet.google.com/one-sync-ddd",
                    "organizer": {"email": "alice@example.org", "self": True},
                    "attendees": [
                        {"email": "alice@example.org", "self": True, "responseStatus": "accepted"},
                        {"email": "bob@example.org", "responseStatus": "accepted"},
                        {"email": "bot@meet", "displayName": "meet"},
                    ],
                },
            ],
        )
        # Verify Google parsing extracted series_id, visibility, and filtered attendee_count
        by_ext = {item["external_event_id"]: item for item in google_raw}
        assert by_ext["g-daily-1"]["series_id"] == "g-series-daily"
        assert by_ext["g-daily-1"]["is_private"] is False
        assert by_ext["g-daily-1"]["attendee_count"] == 3
        assert by_ext["g-private-1"]["series_id"] is None
        assert by_ext["g-private-1"]["is_private"] is True
        assert by_ext["g-1on1-1"]["attendee_count"] == 2

        cal_oauth.apply_synced_events(
            db, alice_conn, google_raw, cal_oauth.snapshot_connection(alice_conn), None, now
        )

        # Parse real Microsoft Graph payload sharing g-daily-1's meeting URL so Bob also records it
        ms_raw = cal_parsers._parse_microsoft_items(
            bob_conn,
            [
                {
                    "id": "ms-daily-1",
                    "seriesMasterId": "ms-master-daily",
                    "subject": "Scrum Daily",
                    "sensitivity": "confidential",
                    "start": {"dateTime": s1.isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": e1.isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/ser-daly-aaa"},
                    "organizer": {"emailAddress": {"address": "bob@example.org", "name": "Bob"}},
                    "isOrganizer": True,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "alice@example.org", "name": "Alice"},
                            "status": {"response": "accepted"},
                        },
                        {
                            "type": "resource",
                            "emailAddress": {"address": "conf-room@example.org", "name": "Room"},
                            "status": {"response": "accepted"},
                        },
                    ],
                }
            ],
        )
        assert ms_raw[0]["series_id"] == "ms-master-daily"
        assert ms_raw[0]["is_private"] is True
        assert ms_raw[0]["attendee_count"] == 2
        cal_oauth.apply_synced_events(
            db, bob_conn, ms_raw, cal_oauth.snapshot_connection(bob_conn), None, now
        )
        db.commit()

        alice_evs = {
            e.external_event_id: e
            for e in db.scalars(
                select(CalendarSyncedEvent).where(
                    CalendarSyncedEvent.connection_id == alice_conn_id
                )
            ).all()
        }
        daily1_id = alice_evs["g-daily-1"].id
        daily2_id = alice_evs["g-daily-2"].id
        private1_id = alice_evs["g-private-1"].id
        one1_id = alice_evs["g-1on1-1"].id
        shared_rec_id = alice_evs["g-daily-1"].recording_id
        assert shared_rec_id is not None

    # 1. Toggling non-recurring event with scope=series returns 400
    bad_scope = client.post(
        f"/v1/calendar/oauth/events/{private1_id}/toggle",
        headers=API,
        json={"enabled": False, "scope": "series"},
    )
    assert bad_scope.status_code == 400

    # 2. Toggling recurring event with scope=series mutes both g-daily-1 and g-daily-2
    #    while preserving the shared canonical recording because Bob still records g-daily-1!
    mute_resp = client.post(
        f"/v1/calendar/oauth/events/{daily1_id}/toggle",
        headers=API,
        json={"enabled": False, "scope": "series"},
    )
    assert mute_resp.status_code == 200
    mute_body = mute_resp.json()
    assert mute_body["auto_record"] is False
    assert mute_body["series_auto_record"] is False
    assert mute_body["skip_reason"] == "series_muted"

    with Session(database) as db:
        ev2 = db.get(CalendarSyncedEvent, daily2_id)
        assert ev2 is not None and ev2.auto_record is False
        assert ev2.recording_id is None
        shared_rec = db.get(Recording, shared_rec_id)
        assert shared_rec is not None and shared_rec.cancelled_at is None
        rule = db.scalar(
            select(CalendarSeriesRule).where(
                CalendarSeriesRule.connection_id == alice_conn_id,
                CalendarSeriesRule.series_id == "g-series-daily",
            )
        )
        assert rule is not None and rule.auto_record is False

        # 3. Newly synced future occurrence (g-daily-3) automatically inherits muted series rule
        alice_conn_row = db.get(CalendarConnection, alice_conn_id)
        assert alice_conn_row is not None
        future_raw = cal_parsers._parse_google_items(
            alice_conn_row,
            [
                {
                    "id": "g-daily-3",
                    "recurringEventId": "g-series-daily",
                    "summary": "Scrum Daily",
                    "start": {"dateTime": s3.isoformat()},
                    "end": {"dateTime": e3.isoformat()},
                    "hangoutLink": "https://meet.google.com/ser-daly-eee",
                    "organizer": {"email": "alice@example.org", "self": True},
                    "attendees": [
                        {"email": "alice@example.org", "self": True, "responseStatus": "accepted"},
                        {"email": "bob@example.org", "responseStatus": "accepted"},
                        {"email": "carol@example.org", "responseStatus": "accepted"},
                    ],
                }
            ],
        )
        # Keep existing events in sync payload so they aren't marked cancelled
        full_sync = [*google_raw, *future_raw]
        cal_oauth.apply_synced_events(
            db,
            alice_conn_row,
            full_sync,
            cal_oauth.snapshot_connection(alice_conn_row),
            None,
            now,
        )
        db.commit()
        ev3 = db.scalar(
            select(CalendarSyncedEvent).where(
                CalendarSyncedEvent.connection_id == alice_conn_id,
                CalendarSyncedEvent.external_event_id == "g-daily-3",
            )
        )
        assert ev3 is not None
        assert ev3.auto_record is False
        assert ev3.recording_id is None

    # 4. PATCH connection skip defaults skips private & 1:1 events immediately
    patch_conn = client.patch(
        f"/v1/calendar/oauth/connections/{alice_conn_id}",
        headers=API,
        json={"skip_private_events": True, "skip_one_on_one": True},
    )
    assert patch_conn.status_code == 200
    assert patch_conn.json()["skip_private_events"] is True
    assert patch_conn.json()["skip_one_on_one"] is True

    cal_overview = client.get("/v1/calendar", headers=API)
    assert cal_overview.status_code == 200
    synced_by_id = {ev["id"]: ev for ev in cal_overview.json()["synced_events"]}
    assert synced_by_id[str(private1_id)]["auto_record"] is False
    assert synced_by_id[str(private1_id)]["skip_reason"] == "private"
    assert synced_by_id[str(one1_id)]["auto_record"] is False
    assert synced_by_id[str(one1_id)]["skip_reason"] == "one_on_one"
    assert synced_by_id[str(daily1_id)]["skip_reason"] == "series_muted"

    # 5. Explicit single-event override wins over connection skip_private_events
    override_priv = client.post(
        f"/v1/calendar/oauth/events/{private1_id}/toggle",
        headers=API,
        json={"enabled": True, "scope": "event"},
    )
    assert override_priv.status_code == 200
    assert override_priv.json()["auto_record"] is True
    assert override_priv.json()["skip_reason"] is None

    # 6. Re-enable series on daily1, then mute "this & future" starting at daily2:
    #    daily1 (earlier) must stay auto_record=True even after a subsequent sync pass!
    reenable = client.post(
        f"/v1/calendar/oauth/events/{daily1_id}/toggle",
        headers=API,
        json={"enabled": True, "scope": "series"},
    )
    assert reenable.status_code == 200
    assert reenable.json()["auto_record"] is True

    mute_from_daily2 = client.post(
        f"/v1/calendar/oauth/events/{daily2_id}/toggle",
        headers=API,
        json={"enabled": False, "scope": "series"},
    )
    assert mute_from_daily2.status_code == 200
    assert mute_from_daily2.json()["auto_record"] is False

    with Session(database) as db:
        alice_conn_row = db.get(CalendarConnection, alice_conn_id)
        assert alice_conn_row is not None
        cal_oauth.apply_synced_events(
            db,
            alice_conn_row,
            full_sync,
            cal_oauth.snapshot_connection(alice_conn_row),
            None,
            now,
        )
        db.commit()
        ev1_after = db.get(CalendarSyncedEvent, daily1_id)
        ev2_after = db.get(CalendarSyncedEvent, daily2_id)
        ev3_after = db.scalar(
            select(CalendarSyncedEvent).where(
                CalendarSyncedEvent.connection_id == alice_conn_id,
                CalendarSyncedEvent.external_event_id == "g-daily-3",
            )
        )
        assert ev1_after is not None and ev1_after.auto_record is True
        assert ev2_after is not None and ev2_after.auto_record is False
        assert ev3_after is not None and ev3_after.auto_record is False

    # Clean up unused variable warning check
    assert bob_conn_id != alice_conn_id


def test_calendar_series_effective_from_ms_guest_count_unconfirmed_and_authz(client, database):
    from datetime import timedelta

    from fastapi import HTTPException
    from test_recordings import API

    import meet.calendar_oauth as cal_oauth
    import meet.calendar_parsers as cal_parsers
    from meet.models import CalendarConnection, CalendarSeriesRule, CalendarSyncedEvent
    from meet.oidc import Principal

    now = datetime.now(UTC)
    s1 = now + timedelta(hours=2)
    e1 = s1 + timedelta(minutes=30)
    s2 = now + timedelta(days=1, hours=2)
    e2 = s2 + timedelta(minutes=30)
    s3 = now + timedelta(days=2, hours=2)
    e3 = s3 + timedelta(minutes=30)

    with Session(database) as db:
        alice_ms = CalendarConnection(
            owner_sub="alice-ms-sub",
            owner_email="alice@example.org",
            provider="microsoft",
            account_email="alice@example.org",
            encrypted_refresh_token=cal_oauth.encrypt_secret("alice-ms-ref"),
            skip_private_events=True,
        )
        db.add(alice_ms)
        db.flush()
        conn_id = alice_ms.id

        # Microsoft Graph guest invites omit organizer from attendees array:
        # 1) 3-person guest invite (organizer Bob + Alice + Carol) -> attendee_count == 3 (NOT 1:1!)
        # 2) 1:1 guest invite (organizer Bob + Alice) -> attendee_count == 2
        # 3) Self-organized private event with UNCONFIRMED attendee (needsAction)
        # 4) Self-organized private event with CONFIRMED attendee (accepted)
        # 5) 3-occurrence recurring series (#1, #2, #3)
        ms_items = cal_parsers._parse_microsoft_items(
            alice_ms,
            [
                {
                    "id": "ms-guest-3p",
                    "subject": "Architecture Triad",
                    "sensitivity": "normal",
                    "start": {"dateTime": s1.isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": e1.isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/tri-adms-aaa"},
                    "organizer": {"emailAddress": {"address": "bob@example.org", "name": "Bob"}},
                    "isOrganizer": False,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "alice@example.org", "name": "Alice"},
                            "status": {"response": "accepted"},
                        },
                        {
                            "type": "required",
                            "emailAddress": {"address": "carol@example.org", "name": "Carol"},
                            "status": {"response": "accepted"},
                        },
                    ],
                },
                {
                    "id": "ms-guest-1on1",
                    "subject": "Bob / Alice 1:1",
                    "sensitivity": "normal",
                    "start": {"dateTime": (s1 + timedelta(hours=1)).isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": (e1 + timedelta(hours=1)).isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/one-onms-bbb"},
                    "organizer": {"emailAddress": {"address": "bob@example.org", "name": "Bob"}},
                    "isOrganizer": False,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "alice@example.org", "name": "Alice"},
                            "status": {"response": "accepted"},
                        },
                    ],
                },
                {
                    "id": "ms-priv-unconfirmed",
                    "subject": "Private Unconfirmed",
                    "sensitivity": "private",
                    "start": {"dateTime": (s1 + timedelta(hours=2)).isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": (e1 + timedelta(hours=2)).isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/prv-uncf-ccc"},
                    "organizer": {
                        "emailAddress": {"address": "alice@example.org", "name": "Alice"}
                    },
                    "isOrganizer": True,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "bob@example.org", "name": "Bob"},
                            "status": {"response": "none"},
                        },
                        {
                            "type": "required",
                            "emailAddress": {"address": "carol@example.org", "name": "Carol"},
                            "status": {"response": "notResponded"},
                        },
                    ],
                },
                {
                    "id": "ms-priv-confirmed",
                    "subject": "Private Confirmed",
                    "sensitivity": "private",
                    "start": {"dateTime": (s1 + timedelta(hours=3)).isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": (e1 + timedelta(hours=3)).isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/prv-conf-ddd"},
                    "organizer": {
                        "emailAddress": {"address": "alice@example.org", "name": "Alice"}
                    },
                    "isOrganizer": True,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "bob@example.org", "name": "Bob"},
                            "status": {"response": "accepted"},
                        },
                        {
                            "type": "required",
                            "emailAddress": {"address": "carol@example.org", "name": "Carol"},
                            "status": {"response": "accepted"},
                        },
                    ],
                },
                {
                    "id": "ms-ser-1",
                    "seriesMasterId": "ms-series-weekly",
                    "subject": "Weekly Sync",
                    "sensitivity": "normal",
                    "start": {"dateTime": s1.isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": e1.isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/ser-wkly-aaa"},
                    "organizer": {
                        "emailAddress": {"address": "alice@example.org", "name": "Alice"}
                    },
                    "isOrganizer": True,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "bob@example.org", "name": "Bob"},
                            "status": {"response": "accepted"},
                        },
                        {
                            "type": "required",
                            "emailAddress": {"address": "carol@example.org", "name": "Carol"},
                            "status": {"response": "accepted"},
                        },
                    ],
                },
                {
                    "id": "ms-ser-2",
                    "seriesMasterId": "ms-series-weekly",
                    "subject": "Weekly Sync",
                    "sensitivity": "normal",
                    "start": {"dateTime": s2.isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": e2.isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/ser-wkly-bbb"},
                    "organizer": {
                        "emailAddress": {"address": "alice@example.org", "name": "Alice"}
                    },
                    "isOrganizer": True,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "bob@example.org", "name": "Bob"},
                            "status": {"response": "accepted"},
                        },
                        {
                            "type": "required",
                            "emailAddress": {"address": "carol@example.org", "name": "Carol"},
                            "status": {"response": "accepted"},
                        },
                    ],
                },
                {
                    "id": "ms-ser-3",
                    "seriesMasterId": "ms-series-weekly",
                    "subject": "Weekly Sync",
                    "sensitivity": "normal",
                    "start": {"dateTime": s3.isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": e3.isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/ser-wkly-ccc"},
                    "organizer": {
                        "emailAddress": {"address": "alice@example.org", "name": "Alice"}
                    },
                    "isOrganizer": True,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "bob@example.org", "name": "Bob"},
                            "status": {"response": "accepted"},
                        },
                        {
                            "type": "required",
                            "emailAddress": {"address": "carol@example.org", "name": "Carol"},
                            "status": {"response": "accepted"},
                        },
                    ],
                },
                {
                    "id": "ms-ser-cancelled",
                    "seriesMasterId": "ms-series-weekly",
                    "subject": "Weekly Sync",
                    "isCancelled": True,
                    "start": {"dateTime": (s3 + timedelta(days=1)).isoformat(), "timeZone": "UTC"},
                    "end": {"dateTime": (e3 + timedelta(days=1)).isoformat(), "timeZone": "UTC"},
                    "onlineMeeting": {"joinUrl": "https://meet.google.com/ser-wkly-ddd"},
                    "organizer": {
                        "emailAddress": {"address": "alice@example.org", "name": "Alice"}
                    },
                    "isOrganizer": True,
                    "attendees": [
                        {
                            "type": "required",
                            "emailAddress": {"address": "bob@example.org", "name": "Bob"},
                            "status": {"response": "accepted"},
                        },
                    ],
                },
            ],
        )
        by_ext = {item["external_event_id"]: item for item in ms_items}
        assert by_ext["ms-guest-3p"]["attendee_count"] == 3
        assert by_ext["ms-guest-1on1"]["attendee_count"] == 2
        assert by_ext["ms-priv-unconfirmed"]["default_auto_record"] is False
        assert by_ext["ms-priv-confirmed"]["default_auto_record"] is True

        cal_oauth.apply_synced_events(
            db, alice_ms, ms_items, cal_oauth.snapshot_connection(alice_ms), None, now
        )
        db.commit()

        evs = {
            e.external_event_id: e
            for e in db.scalars(
                select(CalendarSyncedEvent).where(CalendarSyncedEvent.connection_id == conn_id)
            ).all()
        }
        unconf_id = evs["ms-priv-unconfirmed"].id
        conf_id = evs["ms-priv-confirmed"].id
        ser1_id = evs["ms-ser-1"].id
        ser2_id = evs["ms-ser-2"].id
        ser3_id = evs["ms-ser-3"].id
        ser_cancelled_id = evs["ms-ser-cancelled"].id

    # 1. Turning OFF skip_private_events must NOT enable unconfirmed self-organized event,
    #    while confirmed private event DOES turn back ON.
    resp = client.patch(
        f"/v1/calendar/oauth/connections/{conn_id}",
        headers=API,
        json={"skip_private_events": False},
    )
    assert resp.status_code == 200
    with Session(database) as db:
        ev_unconf = db.get(CalendarSyncedEvent, unconf_id)
        ev_conf = db.get(CalendarSyncedEvent, conf_id)
        assert ev_unconf is not None and ev_unconf.auto_record is False
        assert ev_unconf.recording_id is None
        assert ev_conf is not None and ev_conf.auto_record is True
        assert ev_conf.recording_id is not None

    # 2. Mute "this & future" from #3, then change mind and mute "this & future" from #1:
    #    #1 and #2 were NOT polluted with user_override, so #1, #2, #3 ALL become False!
    mute_from_3 = client.post(
        f"/v1/calendar/oauth/events/{ser3_id}/toggle",
        headers=API,
        json={"enabled": False, "scope": "series"},
    )
    assert mute_from_3.status_code == 200
    with Session(database) as db:
        assert db.get(CalendarSyncedEvent, ser1_id).user_override is None
        assert db.get(CalendarSyncedEvent, ser2_id).user_override is None
        assert db.get(CalendarSyncedEvent, ser3_id).auto_record is False
        rule = db.scalar(
            select(CalendarSeriesRule).where(
                CalendarSeriesRule.connection_id == conn_id,
                CalendarSeriesRule.series_id == "ms-series-weekly",
            )
        )
        assert rule is not None and rule.effective_from == s3

    mute_from_1 = client.post(
        f"/v1/calendar/oauth/events/{ser1_id}/toggle",
        headers=API,
        json={"enabled": False, "scope": "series"},
    )
    assert mute_from_1.status_code == 200
    with Session(database) as db:
        assert db.get(CalendarSyncedEvent, ser1_id).auto_record is False
        assert db.get(CalendarSyncedEvent, ser2_id).auto_record is False
        assert db.get(CalendarSyncedEvent, ser3_id).auto_record is False

    # 3. Re-enable "this & future" from #2: #1 stays False (pinned),
    #    #2 & #3 become True even after a subsequent sync.
    reenable_from_2 = client.post(
        f"/v1/calendar/oauth/events/{ser2_id}/toggle",
        headers=API,
        json={"enabled": True, "scope": "series"},
    )
    assert reenable_from_2.status_code == 200
    with Session(database) as db:
        conn_row = db.get(CalendarConnection, conn_id)
        assert conn_row is not None
        cal_oauth.apply_synced_events(
            db, conn_row, ms_items, cal_oauth.snapshot_connection(conn_row), None, now
        )
        db.commit()
        assert db.get(CalendarSyncedEvent, ser1_id).auto_record is False
        assert db.get(CalendarSyncedEvent, ser2_id).auto_record is True
        assert db.get(CalendarSyncedEvent, ser3_id).auto_record is True

    # 4. Cancelled occurrence with scope="series" returns 400
    cancelled_resp = client.post(
        f"/v1/calendar/oauth/events/{ser_cancelled_id}/toggle",
        headers=API,
        json={"enabled": False, "scope": "series"},
    )
    assert cancelled_resp.status_code == 400

    # 5. Non-admin other user receives 404 on PATCH connection & series toggle
    bob_principal = Principal(
        kind="user",
        sub="bob-sub",
        email="bob@example.org",
        name="Bob",
        is_admin=False,
    )
    with Session(database) as db:
        with pytest.raises(HTTPException) as exc_conn:
            cal_oauth.update_calendar_connection_settings(
                db, bob_principal, conn_id, skip_one_on_one=True
            )
        assert exc_conn.value.status_code == 404
        with pytest.raises(HTTPException) as exc_toggle:
            cal_oauth.toggle_synced_event(db, bob_principal, ser1_id, False, scope="series")
        assert exc_toggle.value.status_code == 404


def test_calendar_previous_series_context_lookup_filtering_and_access_control(
    client, database, monkeypatch
):
    from datetime import timedelta

    from fastapi import HTTPException

    import meet.calendar_oauth as cal_oauth
    from meet.models import CalendarConnection, CalendarSyncedEvent
    from meet.oidc import Principal

    now = datetime.now(UTC)

    with Session(database) as db:
        conn = CalendarConnection(
            owner_sub="alice-ctx-sub",
            owner_email="alice@example.org",
            provider="google",
            account_email="alice@example.org",
            encrypted_refresh_token=cal_oauth.encrypt_secret("alice-ctx-ref"),
        )
        db.add(conn)
        db.flush()

        def make_rec(
            key: str,
            starts: datetime,
            *,
            processing: str = "completed",
            cancelled: bool = False,
            expired: bool = False,
            deleted: bool = False,
            summary: dict | None = None,
            title: str = "Weekly Architecture",
        ) -> Recording:
            rec = Recording(
                idempotency_key=f"prev-ctx-{key}-{uuid.uuid4().hex[:8]}",
                request_digest=f"digest-{key}-{uuid.uuid4().hex[:8]}",
                owner_sub="alice-ctx-sub",
                owner_email="alice@example.org",
                provider="google_meet",
                meeting_url="https://meet.google.com/ctx-prev-aaa",
                title=title,
                starts_at=starts,
                ends_at=starts + timedelta(minutes=30),
                participation="ended",
                processing=processing,
                cancelled_at=(starts + timedelta(minutes=5)) if cancelled else None,
                transcript_deleted_at=now if expired else None,
                metadata_deleted_at=now if deleted else None,
                protocol_meta={"summary": summary} if summary else {},
            )
            db.add(rec)
            db.flush()
            return rec

        rec_valid_older = make_rec(
            "valid-older",
            now - timedelta(days=21),
            summary={
                "summary": "Aligned on migration 0033 rollout.",
                "decisions": [
                    {"text": "Keep series rules zero-extra-table for context", "timestamp": "02:10"}
                ],
                "action_items": [
                    {
                        "owner": "Alice",
                        "task": "Verify M365 guest attendee count",
                        "due": "Friday",
                    }
                ],
            },
        )
        rec_cancelled = make_rec(
            "cancelled",
            now - timedelta(days=14),
            cancelled=True,
            summary={"summary": "Cancelled session must be ignored."},
        )
        rec_expired = make_rec(
            "expired",
            now - timedelta(days=7),
            expired=True,
            summary={"summary": "Expired transcript must be ignored."},
        )
        rec_pending = make_rec(
            "pending",
            now - timedelta(days=3),
            processing="pending",
            summary={"summary": "Incomplete session must be ignored."},
        )

        def make_ev(
            ext_id: str,
            starts: datetime,
            *,
            series_id: str | None = "g-series-arch",
            recording_id: uuid.UUID | None = None,
            title: str = "Weekly Architecture",
        ) -> CalendarSyncedEvent:
            ev = CalendarSyncedEvent(
                connection_id=conn.id,
                owner_sub="alice-ctx-sub",
                owner_email="alice@example.org",
                calendar_provider="google",
                external_event_id=ext_id,
                series_id=series_id,
                title=title,
                starts_at=starts,
                ends_at=starts + timedelta(minutes=30),
                organizer_email="alice@example.org",
                is_self_organized=True,
                meeting_provider="google_meet",
                meeting_url="https://meet.google.com/ctx-prev-aaa",
                status="confirmed",
                default_auto_record=True,
                auto_record=True,
                recording_id=recording_id,
            )
            db.add(ev)
            db.flush()
            return ev

        make_ev("arch-1", now - timedelta(days=21), recording_id=rec_valid_older.id)
        make_ev("arch-2", now - timedelta(days=14), recording_id=rec_cancelled.id)
        make_ev("arch-3", now - timedelta(days=7), recording_id=rec_expired.id)
        make_ev("arch-4", now - timedelta(days=3), recording_id=rec_pending.id)
        ev_upcoming = make_ev("arch-5", now + timedelta(hours=2), recording_id=None)
        ev_single = make_ev("single-1", now + timedelta(hours=4), series_id=None)
        ev_fresh_series = make_ev("fresh-1", now + timedelta(hours=6), series_id="g-series-fresh")

        upcoming_id = ev_upcoming.id
        single_id = ev_single.id
        fresh_id = ev_fresh_series.id
        valid_rec_id = rec_valid_older.id
        db.commit()

    # 1. Upcoming recurring event skips cancelled, expired, and pending recordings
    #    and returns the latest completed recording's summary, decisions, and action items.
    resp = client.get(f"/v1/calendar/oauth/events/{upcoming_id}/previous-context", headers=API)
    assert resp.status_code == 200
    body = resp.json()
    prev = body["previous"]
    assert prev is not None
    assert prev["previous_recording_id"] == str(valid_rec_id)
    assert prev["title"] == "Weekly Architecture"
    assert prev["summary"] == "Aligned on migration 0033 rollout."
    assert len(prev["decisions"]) == 1
    assert prev["decisions"][0]["text"] == "Keep series rules zero-extra-table for context"
    assert len(prev["action_items"]) == 1
    assert prev["action_items"][0]["owner"] == "Alice"
    assert prev["action_items"][0]["task"] == "Verify M365 guest attendee count"
    assert prev["action_items"][0]["due"] == "Friday"

    # 2. Non-recurring event & recurring series with no prior recordings return {"previous": null}
    resp_single = client.get(f"/v1/calendar/oauth/events/{single_id}/previous-context", headers=API)
    assert resp_single.status_code == 200
    assert resp_single.json() == {"previous": None}

    resp_fresh = client.get(f"/v1/calendar/oauth/events/{fresh_id}/previous-context", headers=API)
    assert resp_fresh.status_code == 200
    assert resp_fresh.json() == {"previous": None}

    # 3. Cross-user non-admin receives 404; inaccessible recordings are skipped
    #    by can_access_recording.
    bob = Principal(kind="user", sub="bob-ctx", email="bob@example.org", name="Bob", is_admin=False)
    alice = Principal(
        kind="user", sub="alice-ctx-sub", email="alice@example.org", name="Alice", is_admin=False
    )
    with Session(database) as db:
        with pytest.raises(HTTPException) as exc_404:
            cal_oauth.get_previous_series_context(db, bob, upcoming_id)
        assert exc_404.value.status_code == 404

        with monkeypatch.context() as mp:
            mp.setattr(cal_oauth, "can_access_recording", lambda _db, _p, _r: False)
            denied_res = cal_oauth.get_previous_series_context(db, alice, upcoming_id)
            assert denied_res == {"previous": None}

    # 4. Unlinked prior occurrence (recording_id=None, e.g. recorded via Quick-Join or colleague)
    #    falls back to (meeting_url, +-1h) match and tolerates malformed non-list summary fields.
    with Session(database) as db:
        unlinked_start = now - timedelta(days=2)
        unlinked_rec = Recording(
            idempotency_key=f"prev-ctx-unlinked-{uuid.uuid4().hex[:8]}",
            request_digest=f"digest-unlinked-{uuid.uuid4().hex[:8]}",
            owner_sub="alice-ctx-sub",
            owner_email="alice@example.org",
            provider="google_meet",
            meeting_url="https://meet.google.com/ctx-prev-aaa",
            title="Weekly Architecture (Quick-Join)",
            starts_at=unlinked_start,
            ends_at=unlinked_start + timedelta(minutes=30),
            participation="ended",
            processing="completed",
            protocol_meta={
                "summary": {
                    "summary": "Matched via URL window.",
                    "decisions": "not-a-list",
                    "action_items": {"bad": "shape"},
                }
            },
        )
        db.add(unlinked_rec)
        db.flush()
        unlinked_rec_id = unlinked_rec.id
        conn_row = db.scalar(
            select(CalendarConnection).where(CalendarConnection.owner_sub == "alice-ctx-sub")
        )
        assert conn_row is not None
        db.add(
            CalendarSyncedEvent(
                connection_id=conn_row.id,
                owner_sub="alice-ctx-sub",
                owner_email="alice@example.org",
                calendar_provider="google",
                external_event_id="arch-4b-unlinked",
                series_id="g-series-arch",
                title="Weekly Architecture",
                starts_at=unlinked_start,
                ends_at=unlinked_start + timedelta(minutes=30),
                organizer_email="alice@example.org",
                is_self_organized=False,
                meeting_provider="google_meet",
                meeting_url="https://meet.google.com/ctx-prev-aaa",
                status="confirmed",
                default_auto_record=False,
                auto_record=False,
                recording_id=None,
            )
        )
        db.commit()

    resp_unlinked = client.get(
        f"/v1/calendar/oauth/events/{upcoming_id}/previous-context", headers=API
    )
    assert resp_unlinked.status_code == 200
    prev_u = resp_unlinked.json()["previous"]
    assert prev_u is not None
    assert prev_u["previous_recording_id"] == str(unlinked_rec_id)
    assert prev_u["summary"] == "Matched via URL window."
    assert prev_u["decisions"] == []
    assert prev_u["action_items"] == []

    # 5. Direct meeting_url fallback when calendar was newly connected (no prior synced event)
    #    finds an unlinked completed recording on that URL, without leaking across series.
    with Session(database) as db:
        conn_row2 = db.scalar(
            select(CalendarConnection).where(CalendarConnection.owner_sub == "alice-ctx-sub")
        )
        assert conn_row2 is not None
        direct_rec = Recording(
            idempotency_key=f"ctx-direct-{uuid.uuid4().hex[:10]}",
            request_digest=f"ctx-direct-dig-{uuid.uuid4().hex[:10]}",
            owner_sub="alice-ctx-sub",
            owner_email="alice@example.org",
            provider="google_meet",
            meeting_url="https://meet.google.com/ctx-direct-only",
            title="New OAuth Series",
            starts_at=now - timedelta(days=5),
            ends_at=now - timedelta(days=5) + timedelta(minutes=30),
            participation="ended",
            processing="completed",
            protocol_meta={
                "summary": {"summary": "Prior manual session.", "decisions": [], "action_items": []}
            },
        )
        db.add(direct_rec)
        db.flush()
        ev_newly_synced = CalendarSyncedEvent(
            connection_id=conn_row2.id,
            owner_sub="alice-ctx-sub",
            owner_email="alice@example.org",
            calendar_provider="google",
            external_event_id="new-oauth-ser-1",
            series_id="g-series-new-oauth",
            title="New OAuth Series",
            starts_at=now + timedelta(hours=3),
            ends_at=now + timedelta(hours=4),
            organizer_email="alice@example.org",
            is_self_organized=True,
            meeting_provider="google_meet",
            meeting_url="https://meet.google.com/ctx-direct-only",
            status="confirmed",
            default_auto_record=True,
            auto_record=True,
        )
        db.add(ev_newly_synced)
        db.flush()
        newly_synced_id = ev_newly_synced.id
        direct_rec_id = direct_rec.id
        db.commit()

    resp_direct = client.get(
        f"/v1/calendar/oauth/events/{newly_synced_id}/previous-context", headers=API
    )
    assert resp_direct.status_code == 200
    prev_d = resp_direct.json()["previous"]
    assert prev_d is not None
    assert prev_d["previous_recording_id"] == str(direct_rec_id)
    assert prev_d["summary"] == "Prior manual session."

    # 6. Historical completed recording stays linked if its past event is later marked cancelled,
    #    and single-event toggles reject past events with 400.
    with Session(database) as db:
        past_ev = db.scalar(
            select(CalendarSyncedEvent).where(CalendarSyncedEvent.external_event_id == "arch-1")
        )
        assert past_ev is not None
        past_ev_id = past_ev.id
        past_ev.status = "cancelled"
        cal_oauth._reconcile_synced_event_recording(db, past_ev, now)
        assert past_ev.recording_id == valid_rec_id
        db.rollback()

    past_toggle = client.post(
        f"/v1/calendar/oauth/events/{past_ev_id}/toggle",
        headers=API,
        json={"enabled": False, "scope": "event"},
    )
    assert past_toggle.status_code == 400

    # 7. Disconnecting one user's calendar must NOT cancel a shared team recording
    #    still linked by another user's active calendar connection, and mid-meeting sync
    #    must NOT kill an already-capturing recording when is_private flips on a confirmed event.
    with Session(database) as db:
        conn_a = CalendarConnection(
            owner_sub="sub-a",
            owner_email="a@example.org",
            provider="google",
            account_email="a@example.org",
            encrypted_refresh_token=cal_oauth.encrypt_secret("ref-a"),
            skip_private_events=True,
        )
        conn_b = CalendarConnection(
            owner_sub="sub-b",
            owner_email="b@example.org",
            provider="google",
            account_email="b@example.org",
            encrypted_refresh_token=cal_oauth.encrypt_secret("ref-b"),
        )
        db.add_all([conn_a, conn_b])
        db.flush()
        shared_rec = Recording(
            idempotency_key=f"shared-disc-{uuid.uuid4().hex[:10]}",
            request_digest=f"shared-disc-dig-{uuid.uuid4().hex[:10]}",
            owner_sub="sub-a",
            owner_email="a@example.org",
            provider="google_meet",
            meeting_url="https://meet.google.com/shared-team-call",
            title="Shared Team Call",
            starts_at=now + timedelta(hours=1),
            ends_at=now + timedelta(hours=2),
            participation="scheduled",
            processing="pending",
        )
        live_rec = Recording(
            idempotency_key=f"live-sync-{uuid.uuid4().hex[:10]}",
            request_digest=f"live-sync-dig-{uuid.uuid4().hex[:10]}",
            owner_sub="sub-a",
            owner_email="a@example.org",
            provider="google_meet",
            meeting_url="https://meet.google.com/live-capturing-call",
            title="Live Call",
            starts_at=now - timedelta(minutes=5),
            ends_at=now + timedelta(minutes=25),
            participation="capturing",
            processing="pending",
        )
        db.add_all([shared_rec, live_rec])
        db.flush()
        db.add_all(
            [
                CalendarSyncedEvent(
                    connection_id=conn_a.id,
                    owner_sub="sub-a",
                    owner_email="a@example.org",
                    calendar_provider="google",
                    external_event_id="shared-a",
                    title="Shared Team Call",
                    starts_at=shared_rec.starts_at,
                    ends_at=shared_rec.ends_at,
                    organizer_email="a@example.org",
                    is_self_organized=True,
                    meeting_provider="google_meet",
                    meeting_url=shared_rec.meeting_url,
                    status="confirmed",
                    default_auto_record=True,
                    auto_record=True,
                    recording_id=shared_rec.id,
                ),
                CalendarSyncedEvent(
                    connection_id=conn_b.id,
                    owner_sub="sub-b",
                    owner_email="b@example.org",
                    calendar_provider="google",
                    external_event_id="shared-b",
                    title="Shared Team Call",
                    starts_at=shared_rec.starts_at,
                    ends_at=shared_rec.ends_at,
                    organizer_email="a@example.org",
                    is_self_organized=False,
                    meeting_provider="google_meet",
                    meeting_url=shared_rec.meeting_url,
                    status="confirmed",
                    default_auto_record=False,
                    auto_record=True,
                    user_override=True,
                    recording_id=shared_rec.id,
                ),
                CalendarSyncedEvent(
                    connection_id=conn_a.id,
                    owner_sub="sub-a",
                    owner_email="a@example.org",
                    calendar_provider="google",
                    external_event_id="live-a",
                    title="Live Call",
                    starts_at=live_rec.starts_at,
                    ends_at=live_rec.ends_at,
                    organizer_email="a@example.org",
                    is_self_organized=True,
                    meeting_provider="google_meet",
                    meeting_url=live_rec.meeting_url,
                    status="confirmed",
                    default_auto_record=True,
                    auto_record=True,
                    recording_id=live_rec.id,
                ),
            ]
        )
        conn_a_id = conn_a.id
        shared_rec_id = shared_rec.id
        live_rec_id = live_rec.id
        db.commit()

        # Mid-meeting sync flips is_private=True -> live capturing recording stays untouched!
        snap_a = cal_oauth.snapshot_connection(conn_a)
        cal_oauth.apply_synced_events(
            db,
            conn_a,
            [
                {
                    "external_event_id": "live-a",
                    "ical_uid": None,
                    "series_id": None,
                    "is_private": True,
                    "attendee_count": 3,
                    "title": "Live Call",
                    "agenda": None,
                    "starts_at": live_rec.starts_at,
                    "ends_at": live_rec.ends_at,
                    "organizer_email": "a@example.org",
                    "attendee_emails": ["a@example.org"],
                    "attendee_names": ["A"],
                    "is_self_organized": True,
                    "default_auto_record": True,
                    "meeting_provider": "google_meet",
                    "meeting_url": live_rec.meeting_url,
                    "status": "confirmed",
                }
            ],
            snap_a,
            None,
            now,
        )
        db.commit()
        live_after = db.get(Recording, live_rec_id)
        assert live_after is not None
        assert live_after.cancelled_at is None
        assert live_after.participation == "capturing"

    # Disconnecting conn_a must keep shared_rec scheduled because conn_b still references it
    disc_resp = client.delete(f"/v1/calendar/oauth/connections/{conn_a_id}", headers=API)
    assert disc_resp.status_code == 200
    with Session(database) as db:
        shared_after = db.get(Recording, shared_rec_id)
        assert shared_after is not None
        assert shared_after.cancelled_at is None
        assert shared_after.participation == "scheduled"


def test_calendar_provider_seam_supports_injected_fake_adapter_for_sync_and_writeback(database):
    from datetime import timedelta

    from meet import calendar_oauth as cal_oauth
    from meet.calendar_parsers import _EventPageList
    from meet.calendar_providers import CalendarProviderError, OAuthTokenResult
    from meet.models import Recording
    from meet.oidc import Principal

    now = datetime.now(UTC)

    class _FakeCalendarAdapter:
        provider_id = "google"

        def __init__(self) -> None:
            self.write_calls: list[tuple[str, str]] = []
            self.fail_write_scope = True

        def exchange_code(self, code: str, code_verifier: str, redirect_uri: str):
            assert code == "fake-code"
            return OAuthTokenResult(
                access_token="fake-access",
                refresh_token="fake-refresh",
                expires_in=3600,
                id_token=None,
            )

        def refresh_access_token(self, refresh_token: str):
            return OAuthTokenResult(
                access_token="fake-access-2",
                refresh_token=None,
                expires_in=3600,
            )

        def fetch_account_email(self, access_token: str) -> str | None:
            return "seam.tester@example.org"

        def list_events(self, conn, access_token, window_start, window_end):
            return _EventPageList(
                [
                    {
                        "external_event_id": "seam-ev-1",
                        "ical_uid": "seam-uid-1",
                        "series_id": None,
                        "is_private": False,
                        "attendee_count": 3,
                        "title": "Seam Sync Meeting",
                        "agenda": "Verify CalendarProvider adapter seam",
                        "starts_at": now + timedelta(hours=1),
                        "ends_at": now + timedelta(hours=2),
                        "organizer_email": "seam.tester@example.org",
                        "attendee_emails": ["seam.tester@example.org", "peer@example.org"],
                        "attendee_names": ["Seam Tester", "Peer"],
                        "is_self_organized": True,
                        "default_auto_record": True,
                        "meeting_provider": "google_meet",
                        "meeting_url": "https://meet.google.com/sea-mtes-t01",
                        "status": "confirmed",
                    }
                ]
            )

        def write_protocol_link(self, ev, access_token, protocol_url, summary_text) -> bool:
            self.write_calls.append((ev.external_event_id, protocol_url))
            if self.fail_write_scope:
                raise CalendarProviderError("insufficient_calendar_write_scope", http_status=403)
            return True

    fake = _FakeCalendarAdapter()
    principal = Principal(
        kind="user",
        sub="seam-sub",
        email="seam.tester@example.org",
        name="Seam Tester",
        is_admin=False,
    )
    with Session(database) as db:
        exchanged = cal_oauth.exchange_calendar_oauth_code(
            db,
            principal=principal,
            provider="google",
            code="fake-code",
            code_verifier="v" * 44,
            redirect_uri="https://meet.example.org/auth/callback",
            provider_client=fake,
        )
        assert exchanged["connection"]["account_email"] == "seam.tester@example.org"
        assert len(exchanged["synced_events"]) == 1
        rec_id = uuid.UUID(exchanged["synced_events"][0]["recording_id"])
        rec = db.get(Recording, rec_id)
        assert rec is not None
        rec.processing = "completed"
        rec.protocol_meta = {"summary": {"summary": "Agreed on CalendarProvider seam."}}
        db.commit()

        res_err = cal_oauth.publish_protocol_link_to_calendar_events(
            db, rec, provider_factory=lambda _p: fake
        )
        db.commit()
        assert res_err["status"] == "error"
        assert res_err["error"] == "insufficient_calendar_write_scope"

        fake.fail_write_scope = False
        res_ok = cal_oauth.publish_protocol_link_to_calendar_events(
            db, rec, provider_factory=lambda _p: fake
        )
        db.commit()
        assert res_ok["status"] == "linked"
        assert len(fake.write_calls) == 2
