import io
import logging
import socket
import uuid
import zipfile
from datetime import UTC, datetime, timedelta
from email import policy
from email.parser import BytesParser
from email.utils import parseaddr

import pytest
from aiosmtpd.controller import Controller
from sqlalchemy import select
from sqlalchemy.orm import Session
from test_ingest import authenticate, begin, source
from test_processing import send_pcm
from test_recordings import API, create

from wortlaut.asr import commit_result, finalize_processing
from wortlaut.calendar_oauth import apply_synced_events, toggle_synced_event
from wortlaut.mail import (
    build_recipient_message,
    format_sender_header,
    render_recording_payload,
    resolve_delivery_recipients,
    smtp_pass,
)
from wortlaut.models import (
    AsrJob,
    Attempt,
    AudioStream,
    CalendarConnection,
    CalendarEntry,
    Delivery,
    DeliveryRecipient,
    McpOAuthClient,
    McpOAuthGrant,
    Recording,
    RecordingKeyframe,
    TranscriptSegment,
)
from wortlaut.oidc import is_internal_recipient, issue_user_session_token
from wortlaut.processing import segmentation_pass
from wortlaut.settings import get_settings


class Receiver:
    def __init__(self):
        self.mode = "accept"
        self.rcpt_responses: dict[str, str] = {}
        self.messages = []
        self.envelopes = []

    async def handle_RCPT(self, server, session, envelope, address, rcpt_options):
        custom = self.rcpt_responses.get(address.lower())
        if custom:
            return custom
        envelope.rcpt_tos.append(address)
        return "250 OK"

    async def handle_DATA(self, server, session, envelope):
        if self.mode == "refuse":
            return "451 Explicit temporary refusal"
        self.messages.append(
            BytesParser(policy=policy.default).parsebytes(envelope.original_content)
        )
        self.envelopes.append(list(envelope.rcpt_tos))
        if self.mode == "disconnect":
            server.transport.close()
            return "250 This reply cannot reach the client"
        return "250 Accepted"


@pytest.fixture
def smtp(monkeypatch):
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    receiver = Receiver()
    server = Controller(receiver, hostname="127.0.0.1", port=port)
    server.start()
    monkeypatch.setenv("WORTLAUT_ENABLE_SMTP", "true")
    monkeypatch.setenv("WORTLAUT_SMTP_HOST", "127.0.0.1")
    monkeypatch.setenv("WORTLAUT_SMTP_PORT", str(port))
    monkeypatch.setenv("WORTLAUT_SMTP_TLS", "none")
    monkeypatch.setenv("WORTLAUT_SMTP_FROM", "bot@example.org")
    monkeypatch.setenv("WORTLAUT_RESULT_RECIPIENTS", '{"default":["operator@example.org"]}')
    get_settings.cache_clear()
    try:
        yield receiver
    finally:
        server.stop()
        get_settings.cache_clear()


def _attach_fixture_segment(
    db: Session, recording_id: uuid.UUID, text: str = "Hallo Team."
) -> None:
    stream = db.scalar(
        select(AudioStream)
        .join(Attempt, Attempt.id == AudioStream.attempt_id)
        .where(Attempt.recording_id == recording_id)
        .limit(1)
    )
    assert stream is not None
    job_id = f"fixture-seg-{recording_id.hex[:12]}"
    if db.get(AsrJob, job_id) is None:
        db.add(
            AsrJob(
                id=job_id,
                stream_id=stream.id,
                start_sample=16000,
                end_sample=32000,
                core_start=16000,
                core_end=32000,
                binding={},
                status="completed",
            )
        )
        db.flush()
    if db.get(TranscriptSegment, job_id) is None:
        db.add(
            TranscriptSegment(
                id=job_id,
                result={
                    "id": job_id,
                    "stream_id": str(stream.stream_id),
                    "epoch": str(stream.epoch),
                    "source_kind": "speaker",
                    "speaker_id": "fixture-member",
                    "provider_source_id": "fixture:one",
                    "attribution_unknown": False,
                    "session_utc_origin": stream.contract["session_utc_origin"],
                    "start": 1.0,
                    "end": 2.0,
                    "text": text,
                    "words": [],
                },
            )
        )


def finished_capture(client, database, *, add_transcript: bool = True, key: str | None = None):
    attempt, credential, identity = source(client, key=key or f"cap-{uuid.uuid4().hex[:10]}")
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as ws:
        authenticate(ws, credential)
        ws.send_json(begin(identity))
        ws.receive_json()
        send_pcm(ws, identity, bytes(32000), 0, 0)
        ws.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": 16000,
                "last_sequence": 0,
            }
        )
        ws.receive_json()
    response = client.post(
        f"/v1/attempts/{attempt}/status",
        headers={"Authorization": "Bearer " + credential, "X-Worker-ID": "fixture-worker"},
        json={"participation": "ended", "reason": "fixture_done"},
    )
    assert response.status_code == 200
    segmentation_pass(database)
    finalize_processing(database)
    recording = uuid.UUID(identity["meeting_id"])
    with Session(database) as db:
        assert db.get(Recording, recording).processing == "completed"
        if add_transcript:
            _attach_fixture_segment(db, recording)
            db.commit()
    return recording


def _enable_oidc(monkeypatch, domains: list[str] | None = None, admins: list[str] | None = None):
    monkeypatch.setenv("WORTLAUT_OIDC_ISSUER", "https://idp.example.org")
    monkeypatch.setenv("WORTLAUT_OIDC_CLIENT_ID", "wortlaut")
    if domains is not None:
        import json

        monkeypatch.setenv("WORTLAUT_OIDC_ALLOWED_DOMAINS", json.dumps(domains))
    if admins is not None:
        import json

        monkeypatch.setenv("WORTLAUT_OIDC_ADMIN_EMAILS", json.dumps(admins))
    get_settings.cache_clear()


def _user_headers(email: str, *, sub: str | None = None, is_admin: bool = False) -> dict[str, str]:
    tok, _ = issue_user_session_token(
        sub=sub or f"sub-{email}",
        email=email,
        name=email.split("@")[0],
        exp=int((datetime.now(UTC) + timedelta(hours=1)).timestamp()),
    )
    return {"Authorization": f"Bearer {tok}"}


def test_successful_real_smtp_has_four_exports_and_suppresses_without_transcript(
    client,
    database,
    storage,
    smtp,
    monkeypatch,
):
    _enable_oidc(monkeypatch, domains=["example.org"])
    recording = finished_capture(client, database)
    with Session(database) as db:
        rec = db.get(Recording, recording)
        att = db.scalar(select(Attempt).where(Attempt.recording_id == recording))
        p_t0 = datetime.now(UTC)
        att.diagnostics = {
            **(att.diagnostics or {}),
            "participant_sources": {
                "pause_windows": [
                    {
                        "started_at": p_t0.isoformat(),
                        "ended_at": (p_t0 + timedelta(seconds=12)).isoformat(),
                        "by": "Elena Rostova",
                    }
                ]
            },
        }
        rec.participation_reason = "room_empty"
        rec.protocol_meta = {
            **(rec.protocol_meta or {}),
            "summary": {
                "summary": "Kurzer Überblick.",
                "decisions": [{"text": "Release freigegeben.", "timestamp": "10:15:00"}],
                "topics": [{"title": "Architekturfreigabe", "details": ""}],
                "action_items": [],
            },
        }
        db.commit()
    smtp_pass(database)
    assert len(smtp.messages) == 1
    message = smtp.messages[0]
    assert {part.get_filename().rsplit(".", 1)[-1] for part in message.iter_attachments()} == {
        "md",
        "txt",
        "vtt",
        "json",
    }
    assert smtp.envelopes == [["operator@example.org"]]
    assert parseaddr(message["From"]) == ("Wortlaut.Cloud Robot", "bot@example.org")
    assert format_sender_header("robot@wortlaut.cloud") == (
        '"Wortlaut.Cloud Robot" <robot@wortlaut.cloud>'
    )
    assert format_sender_header("Custom Name <bot@example.org>") == (
        "Custom Name <bot@example.org>"
    )
    assert str(recording) not in message["Subject"]
    assert "Wortprotokoll" in message["Subject"]
    body = message.get_body(preferencelist=("plain",)).get_content()
    html_body = message.get_body(preferencelist=("html",)).get_content()
    assert "WORTPROTOKOLL" in body
    assert f"/ui#view=meetings&id={recording}" in body
    assert "wortlaut-read-" not in body
    assert "wortlaut-read-" not in html_body
    assert "Entscheidungen:" in body
    assert "• Release freigegeben. [10:15:00]" in body
    assert "• Architekturfreigabe" in body.splitlines()
    assert "• Architekturfreigabe:" not in body
    assert "TO-DO-LISTE" in body
    assert "Keine offenen Aufgaben vereinbart." in body
    assert "konfigurierter Protokoll-Empfänger" in body
    assert "<!DOCTYPE html>" in html_body
    assert "Wortlaut.cloud" in html_body
    assert "Protokoll im Browser öffnen" in html_body
    assert "Entscheidungen" in html_body
    assert "Release freigegeben." in html_body
    assert "10:15:00" in html_body
    assert "<strong>Architekturfreigabe</strong></li>" in html_body
    assert "To-Do-Liste" in html_body
    assert "Keine offenen Aufgaben vereinbart." in html_body
    assert "Off-the-Record-Pause" in html_body
    assert "Off-the-Record-Pause (Elena Rostova)" in body
    assert "Hinweis zur Sitzung" not in html_body
    assert "Hinweise zur Sitzung" not in body
    with Session(database) as db:
        delivery = db.get(Delivery, recording)
        child = db.scalar(
            select(DeliveryRecipient).where(DeliveryRecipient.recording_id == recording)
        )
        assert delivery.status == "delivered"
        assert child is not None
        assert child.status == "delivered"
        assert child.recipient_class == "internal"
        assert child.source == "result_recipient"
        assert child.message_id == message["Message-ID"]
        assert db.get(Recording, recording).processing == "completed"
    smtp_pass(database)
    assert len(smtp.messages) == 1

    # Recording without transcript segments persists terminal suppressed row
    empty = uuid.UUID(create(client, key="mail-without-audio"))
    with Session(database) as db:
        rec_empty = db.get(Recording, empty)
        rec_empty.processing = "completed"
        rec_empty.processing_finished_at = datetime.now(UTC)
        db.commit()
    smtp_pass(database)
    assert len(smtp.messages) == 1
    with Session(database) as db:
        empty_del = db.get(Delivery, empty)
        assert empty_del is not None
        assert empty_del.status == "suppressed"
        assert empty_del.error == "empty_transcript"


def test_definitive_data_refusal_retries_with_stable_message_id(client, database, storage, smtp):
    recording = finished_capture(client, database)
    smtp.mode = "refuse"
    smtp_pass(database)
    with Session(database) as db:
        delivery = db.get(Delivery, recording)
        child = db.scalar(
            select(DeliveryRecipient).where(DeliveryRecipient.recording_id == recording)
        )
        assert child is not None
        identifier = child.message_id
        assert (delivery.status, delivery.error, delivery.attempts) == ("pending", None, 1)
        assert (child.status, child.error, child.smtp_code, child.attempts) == (
            "pending",
            "smtp_4xx",
            451,
            1,
        )
        child.retry_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    assert not smtp.messages
    smtp.mode = "accept"
    smtp_pass(database)
    assert smtp.messages[0]["Message-ID"] == identifier
    with Session(database) as db:
        assert db.get(Delivery, recording).status == "delivered"
        assert db.get(Delivery, recording).attempts == 2


def test_unknown_acceptance_requires_explicit_retry_and_reader_token_endpoint_is_scoped(
    client,
    database,
    storage,
    smtp,
):
    recording = finished_capture(client, database)
    smtp.mode = "disconnect"
    smtp_pass(database)
    assert len(smtp.messages) == 1
    state = client.get(f"/v1/recordings/{recording}", headers=API).json()
    assert state["delivery"]["status"] == "delivery_unknown"
    assert state["processing"] == "completed"

    # Must not auto-retry
    smtp_pass(database)
    assert len(smtp.messages) == 1

    # Explicit reader-token API remains recording-scoped & read-only
    tok_resp = client.post(f"/v1/recordings/{recording}/reader-token", headers=API)
    assert tok_resp.status_code == 200
    reader = tok_resp.json()["reader_token"]
    access = {"Authorization": "Bearer " + reader}
    for fmt in ("txt", "vtt", "json", "md"):
        endpoint = f"/v1/recordings/{recording}/exports/{fmt}"
        response = client.get(endpoint, headers=access)
        assert response.status_code == 200
        assert response.content == client.get(endpoint, headers=API).content
    other = create(client, key="reader-other")
    assert client.get(f"/v1/recordings/{other}/exports/json", headers=access).status_code == 401
    assert client.get(f"/v1/recordings/{other}", headers=access).status_code == 401
    assert client.get("/v1/recordings", headers=access).status_code == 401
    scoped = client.get(f"/v1/recordings/{recording}", headers=access)
    assert scoped.status_code == 200
    assert "recipients" not in (scoped.json().get("delivery") or {})
    assert "recipient_counts" not in (scoped.json().get("delivery") or {})
    assert "diagnostics" not in scoped.json()["attempts"][0]
    for endpoint in (
        f"/v1/recordings/{recording}/cancel",
        f"/v1/recordings/{recording}/attempts",
        f"/v1/recordings/{recording}/delivery/retry",
    ):
        assert client.post(endpoint, headers=access).status_code == 401

    # Even after >24h, explicit admin retry still works (freshness guard is new-delivery only)
    with Session(database) as db:
        db.get(Recording, recording).processing_finished_at = datetime.now(UTC) - timedelta(
            hours=48
        )
        db.commit()
    response = client.post(f"/v1/recordings/{recording}/delivery/retry", headers=API)
    assert response.status_code == 200
    smtp.mode = "accept"
    smtp_pass(database)
    assert len(smtp.messages) == 2
    assert smtp.messages[0]["Message-ID"] == smtp.messages[1]["Message-ID"]

    # Reader token expires past transcript retention
    with Session(database) as db:
        db.get(Recording, recording).processing_finished_at = datetime.now(UTC) - timedelta(days=31)
        db.commit()
    assert client.get(f"/v1/recordings/{recording}/exports/json", headers=access).status_code == 401
    with Session(database) as db:
        db.get(Recording, recording).transcript_deleted_at = datetime.now(UTC)
        db.commit()
    assert client.get(f"/v1/recordings/{recording}/exports/json", headers=access).status_code == 401
    assert client.get(f"/v1/recordings/{recording}/exports/json", headers=API).status_code == 410


def test_three_tier_attachment_fallback_internal_and_external_zero_urls(
    client, database, storage, smtp, monkeypatch
):
    _enable_oidc(monkeypatch, domains=["acme.example.org"])
    recording = finished_capture(client, database)
    with Session(database) as db:
        rec = db.get(Recording, recording)
        rec.title = "Customer Sync"
        rec.protocol_meta = {
            "inviter_emails": ["alice@acme.example.org", "guest@partner.example.org"],
            "summary": {
                "summary": "Kurze Zusammenfassung.",
                "decisions": [
                    {"text": "Entscheidung A", "timestamp": "00:00:01", "offset_seconds": 1.0}
                ],
                "topics": [],
                "action_items": [],
            },
        }
        att = db.scalar(select(Attempt).where(Attempt.recording_id == recording))
        assert att is not None
        db.add(
            RecordingKeyframe(
                recording_id=recording,
                attempt_id=att.id,
                sequence=1,
                captured_at=datetime.now(UTC),
                participant_name="Alice",
                participant_id="p-alice",
                provider_source_id="src:alice",
                object_key=f"keyframes/{recording}/kf1.png",
                byte_size=128,
                sha256="0" * 64,
                width=640,
                height=360,
            )
        )
        db.commit()

        payload = render_recording_payload(db, rec)
        int_row = DeliveryRecipient(
            id=uuid.uuid4(),
            recording_id=recording,
            recipient_email="alice@acme.example.org",
            recipient_class="internal",
            source="inviter",
            message_id=f"<wortlaut.{recording.hex}.int@example.org>",
        )
        ext_row = DeliveryRecipient(
            id=uuid.uuid4(),
            recording_id=recording,
            recipient_email="guest@partner.example.org",
            recipient_class="external",
            source="inviter",
            message_id=f"<wortlaut.{recording.hex}.ext@example.org>",
        )

        # Tier 1: raw
        msg_int, tier_int = build_recipient_message(payload, rec, int_row)
        msg_ext, tier_ext = build_recipient_message(payload, rec, ext_row)
        assert tier_int == "raw" and tier_ext == "raw"
        int_plain = msg_int.get_body(preferencelist=("plain",)).get_content()
        ext_plain = msg_ext.get_body(preferencelist=("plain",)).get_content()
        ext_html = msg_ext.get_body(preferencelist=("html",)).get_content()
        assert f"/ui#view=meetings&id={recording}" in int_plain
        assert "wortlaut-read-" not in int_plain
        assert "wortlaut.example.org" not in ext_plain
        assert "wortlaut.example.org" not in ext_html
        assert "/ui#view=meetings" not in ext_plain
        assert "/ui#view=meetings" not in ext_html
        assert "Bildschirm-Folie" not in ext_html
        ext_md = next(
            p.get_content() for p in msg_ext.iter_attachments() if p.get_filename().endswith(".md")
        )
        int_md = next(
            p.get_content() for p in msg_int.iter_attachments() if p.get_filename().endswith(".md")
        )
        assert "/ui#view=meetings" in int_md
        assert "/ui#view=meetings" not in ext_md
        assert "wortlaut.example.org" not in ext_md

        # Tier 3: body_only (sized to reject raw & zip_all, accept body_only)
        body_only_limit = len(msg_ext.as_bytes()) - 500
        monkeypatch.setenv("WORTLAUT_MAIL_ATTACHMENT_LIMIT_BYTES", str(max(1, body_only_limit)))
        get_settings.cache_clear()
        # Make payload exports larger than limit so zip_all also exceeds
        payload.zip_external = b"x" * (body_only_limit + 1000)
        payload.zip_internal = b"x" * (body_only_limit + 1000)
        msg_ext_t3, tier_ext_t3 = build_recipient_message(payload, rec, ext_row)
        msg_int_t3, tier_int_t3 = build_recipient_message(payload, rec, int_row)
        assert tier_ext_t3 == "body_only" and tier_int_t3 == "body_only"
        assert not list(msg_ext_t3.iter_attachments())
        assert "Meeting-Organisator" in msg_ext_t3.get_body(preferencelist=("plain",)).get_content()
        assert (
            "wortlaut.example.org"
            not in msg_ext_t3.get_body(preferencelist=("plain",)).get_content()
        )
        assert (
            f"/ui#view=meetings&id={recording}"
            in msg_int_t3.get_body(preferencelist=("plain",)).get_content()
        )
        assert rec.export_reader_nonce is None

    # Tiny limit fails terminal with message_too_large without sending
    monkeypatch.setenv("WORTLAUT_MAIL_ATTACHMENT_LIMIT_BYTES", "50")
    get_settings.cache_clear()
    smtp_pass(database)
    assert len(smtp.messages) == 0
    with Session(database) as db:
        deliv = db.get(Delivery, recording)
        assert deliv.status == "failed"
        assert deliv.error == "message_too_large"


def test_large_repetitive_exports_are_losslessly_zipped_before_real_smtp(
    client, database, storage, smtp, monkeypatch
):
    recording = finished_capture(client, database, add_transcript=False)
    text = "Vollständiger protokollierter Gesprächsinhalt. " * 5000
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        job = AsrJob(
            id="large-mail",
            stream_id=stream.id,
            start_sample=0,
            end_sample=16000,
            core_start=0,
            core_end=16000,
            binding={},
        )
        db.add(job)
        db.flush()
        commit_result(
            db,
            job.id,
            {
                "id": job.id,
                "stream_id": str(stream.stream_id),
                "epoch": str(stream.epoch),
                "source_kind": "speaker",
                "speaker_id": "fixture-member",
                "provider_source_id": "fixture:one",
                "attribution_unknown": False,
                "session_utc_origin": stream.contract["session_utc_origin"],
                "start": 0,
                "end": 1,
                "text": text,
                "words": [],
            },
        )
    monkeypatch.setenv("WORTLAUT_MAIL_ATTACHMENT_LIMIT_BYTES", "20000")
    get_settings.cache_clear()
    expected_txt = client.get(f"/v1/recordings/{recording}/exports/txt", headers=API).content
    assert len(expected_txt) > 20000
    smtp_pass(database)
    assert len(smtp.messages) == 1
    message = smtp.messages[0]
    assert len(message.as_bytes()) < 20000
    (attachment,) = message.iter_attachments()
    assert attachment.get_filename() == f"wortlaut-{recording}.zip"
    with zipfile.ZipFile(io.BytesIO(attachment.get_payload(decode=True))) as archive:
        assert set(archive.namelist()) == {
            f"wortlaut-{recording}.{fmt}" for fmt in ("md", "txt", "vtt", "json")
        }
        assert archive.read(f"wortlaut-{recording}.txt") == expected_txt
    assert "wortlaut-read-" not in message.get_body(preferencelist=("plain",)).get_content()
    with Session(database) as db:
        assert db.get(Delivery, recording).status == "delivered"
        assert db.get(Recording, recording).export_reader_nonce is None


def test_dkim_calendar_result_goes_to_authenticated_sender(
    client,
    database,
    storage,
    smtp,
    signed_invite,
):
    from test_calendar import imported

    invitation = imported(
        client,
        signed_invite(
            starts="DTSTART;TZID=Europe/Berlin:20991024T100000",
            ends="DTEND;TZID=Europe/Berlin:20991024T103000",
        ),
    )
    assert invitation["status"] == "accepted"
    recording = finished_capture(client, database)
    with Session(database) as db:
        entry = db.scalar(select(CalendarEntry))
        rec = db.get(Recording, recording)
        rec.calendar_entry_id = entry.id
        rec.protocol_meta = {"inviter_emails": [entry.organizer]}
        db.commit()
    smtp_pass(database)
    assert smtp.envelopes == [["owner@acme.example.org"]]
    assert len(list(smtp.messages[0].iter_attachments())) == 4


def test_failed_join_and_cancelled_suppression_vs_manual_early_stop(
    client, database, storage, smtp, signed_invite
):
    from test_calendar import imported
    from test_recordings import prepare

    # 1. Failed join without transcript -> suppressed (failed_join), zero emails
    invitation = imported(
        client,
        signed_invite(
            starts="DTSTART;TZID=Europe/Berlin:20991024T100000",
            ends="DTEND;TZID=Europe/Berlin:20991024T103000",
        ),
    )
    assert invitation["status"] == "accepted"
    failed_rec = uuid.UUID(invitation["recording_id"])
    attempt, headers = prepare(client, str(failed_rec))
    client.post(f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"})
    response = client.post(
        f"/v1/attempts/{attempt}/status",
        headers={**headers, "X-Worker-ID": "owner"},
        json={"participation": "ended", "reason": "lobby_timeout", "drained": True},
    )
    assert response.status_code == 200
    smtp_pass(database)
    assert len(smtp.messages) == 0
    with Session(database) as db:
        d = db.get(Delivery, failed_rec)
        assert d is not None
        assert (d.status, d.error) == ("suppressed", "failed_join")

    # 2. Cancelled with empty transcript -> suppressed (cancelled)
    cancelled_empty = uuid.UUID(create(client, key="cancelled-empty"))
    with Session(database) as db:
        r = db.get(Recording, cancelled_empty)
        r.participation = "ended"
        r.processing = "completed"
        r.cancelled_at = datetime.now(UTC)
        r.processing_finished_at = datetime.now(UTC)
        db.commit()
    smtp_pass(database)
    assert len(smtp.messages) == 0
    with Session(database) as db:
        d = db.get(Delivery, cancelled_empty)
        assert (d.status, d.error) == ("suppressed", "cancelled")

    # 3. Processing failed -> suppressed (processing_failed)
    proc_failed = uuid.UUID(create(client, key="processing-failed"))
    with Session(database) as db:
        r = db.get(Recording, proc_failed)
        r.participation = "ended"
        r.processing = "failed"
        r.processing_finished_at = datetime.now(UTC)
        db.commit()
    smtp_pass(database)
    assert len(smtp.messages) == 0
    with Session(database) as db:
        d = db.get(Delivery, proc_failed)
        assert (d.status, d.error) == ("suppressed", "processing_failed")

    # 4. Manually stopped early (cancelled_at set) WITH non-empty transcript -> delivers normally!
    early_stop = finished_capture(client, database)
    with Session(database) as db:
        r = db.get(Recording, early_stop)
        r.cancelled_at = datetime.now(UTC)
        db.commit()
    smtp_pass(database)
    assert len(smtp.messages) == 1
    with Session(database) as db:
        assert db.get(Delivery, early_stop).status == "delivered"


def test_multi_inviter_oauth_dedup_toggle_off_operator_resolution_and_reactivation(
    client, database, storage, smtp, monkeypatch
):
    from wortlaut.calendar_oauth import encrypt_secret, snapshot_connection
    from wortlaut.oidc import Principal

    _enable_oidc(monkeypatch, domains=["acme.example.org"])
    now = datetime.now(UTC)
    t_start = now + timedelta(hours=1)
    t_end = now + timedelta(hours=2)
    meet_url = "https://meet.google.com/abc-defg-hij"

    with Session(database) as db:
        c1 = CalendarConnection(
            owner_sub="sub-alice",
            owner_email="alice@acme.example.org",
            provider="google",
            account_email="alice@acme.example.org",
            encrypted_access_token=encrypt_secret("tok1"),
            encrypted_refresh_token=encrypt_secret("ref1"),
            token_expires_at=now + timedelta(hours=1),
        )
        c2 = CalendarConnection(
            owner_sub=None,
            owner_email="operator@local",
            provider="google",
            account_email="bob@acme.example.org",
            encrypted_access_token=encrypt_secret("tok2"),
            encrypted_refresh_token=encrypt_secret("ref2"),
            token_expires_at=now + timedelta(hours=1),
        )
        c3 = CalendarConnection(
            owner_sub="sub-carol",
            owner_email="carol@acme.example.org",
            provider="google",
            account_email="carol@acme.example.org",
            encrypted_access_token=encrypt_secret("tok3"),
            encrypted_refresh_token=encrypt_secret("ref3"),
            token_expires_at=now + timedelta(hours=1),
        )
        db.add_all([c1, c2, c3])
        db.flush()
        base_ev = {
            "external_event_id": "shared-ev-1",
            "ical_uid": "ical-shared-ev-1@acme.example.org",
            "title": "Team Sync",
            "meeting_url": meet_url,
            "meeting_provider": "google_meet",
            "starts_at": t_start,
            "ends_at": t_end,
            "status": "confirmed",
            "organizer_email": "alice@acme.example.org",
            "attendee_emails": [
                "alice@acme.example.org",
                "bob@acme.example.org",
                "carol@acme.example.org",
            ],
            "attendee_names": ["Alice", "Bob", "Carol"],
            "attendee_count": 3,
            "is_private": False,
        }
        s1 = apply_synced_events(
            db, c1, [{**base_ev, "is_self_organized": True}], snapshot_connection(c1), None, now
        )
        s2 = apply_synced_events(
            db, c2, [{**base_ev, "is_self_organized": True}], snapshot_connection(c2), None, now
        )
        s3 = apply_synced_events(
            db, c3, [{**base_ev, "is_self_organized": False}], snapshot_connection(c3), None, now
        )
        db.commit()

        rec_id = s1[0].recording_id
        assert rec_id is not None
        assert s2[0].recording_id == rec_id
        assert s3[0].recording_id is None
        rec = db.get(Recording, rec_id)
        # Alice + Bob (resolved from operator@local -> account_email); Carol excluded!
        assert rec.protocol_meta["inviter_emails"] == [
            "alice@acme.example.org",
            "bob@acme.example.org",
        ]

        # Toggle Bob off -> Bob removed, Alice remains
        toggle_synced_event(
            db,
            Principal(kind="operator", is_admin=True),
            s2[0].id,
            enabled=False,
        )
        db.refresh(rec)
        assert rec.protocol_meta["inviter_emails"] == ["alice@acme.example.org"]

        # Toggle Bob back on -> Bob re-added
        toggle_synced_event(
            db,
            Principal(kind="operator", is_admin=True),
            s2[0].id,
            enabled=True,
        )
        db.refresh(rec)
        assert rec.protocol_meta["inviter_emails"] == [
            "alice@acme.example.org",
            "bob@acme.example.org",
        ]

        # Cancelled recording with suppressed Delivery: reactivation deletes suppressed Delivery
        rec.cancelled_at = now
        rec.participation = "ended"
        rec.processing = "completed"
        db.add(
            Delivery(
                recording_id=rec_id,
                message_id=f"<wortlaut.{rec_id.hex}@example.org>",
                status="suppressed",
                error="cancelled",
                recipients=[],
                accepted_recipients=[],
                refused_codes={},
            )
        )
        db.commit()
        toggle_synced_event(
            db,
            Principal(kind="user", sub="sub-alice", email="alice@acme.example.org"),
            s1[0].id,
            enabled=True,
        )
        assert db.get(Delivery, rec_id) is None
        assert db.get(Recording, rec_id).participation == "scheduled"


def test_pre_deploy_fallback_result_recipients_rules_and_25_recipient_cap(
    client, database, monkeypatch
):
    import json

    _enable_oidc(monkeypatch, domains=["acme.example.org"])
    monkeypatch.setenv(
        "WORTLAUT_RESULT_RECIPIENTS",
        json.dumps(
            {
                "default": ["fallback@acme.example.org"],
                "Alice@Acme.Example.Org": ["archive@acme.example.org"],
            }
        ),
    )
    get_settings.cache_clear()

    # 1. Pre-deploy recording without inviter_emails falls back to owner_email + explicit rules
    rec1 = uuid.UUID(create(client, key="predeploy-fallback"))
    with Session(database) as db:
        r1 = db.get(Recording, rec1)
        r1.owner_email = "alice@acme.example.org"
        r1.protocol_meta = {}
        db.commit()
        resolved = resolve_delivery_recipients(db, r1, get_settings())
        assert resolved == [
            ("alice@acme.example.org", "internal", "inviter"),
            ("archive@acme.example.org", "internal", "result_recipient"),
        ]

    # 2. Zero routable inviters -> default fallback used
    rec2 = uuid.UUID(create(client, key="zero-inviters-default"))
    with Session(database) as db:
        r2 = db.get(Recording, rec2)
        r2.owner_email = None
        r2.protocol_meta = {"inviter_emails": []}
        db.commit()
        resolved2 = resolve_delivery_recipients(db, r2, get_settings())
        assert resolved2 == [("fallback@acme.example.org", "internal", "result_recipient")]

    # 3. 25-recipient cap prioritizes sorted inviters over result_recipients
    rec3 = uuid.UUID(create(client, key="recipient-cap-25"))
    with Session(database) as db:
        r3 = db.get(Recording, rec3)
        r3.protocol_meta = {
            "inviter_emails": [f"inv{i:02d}@acme.example.org" for i in range(20)],
        }
        monkeypatch.setenv(
            "WORTLAUT_RESULT_RECIPIENTS",
            json.dumps(
                {"inv00@acme.example.org": [f"cc{i:02d}@acme.example.org" for i in range(10)]}
            ),
        )
        get_settings.cache_clear()
        db.commit()
        resolved3 = resolve_delivery_recipients(db, r3, get_settings())
        assert len(resolved3) == 25
        assert [src for _, _, src in resolved3[:20]] == ["inviter"] * 20
        assert [src for _, _, src in resolved3[20:]] == ["result_recipient"] * 5


def test_fail_closed_is_internal_recipient_with_empty_allowed_domains_and_revoked_mcp(
    client, database, monkeypatch
):
    from wortlaut.calendar_oauth import encrypt_secret

    with Session(database) as db:
        # 1. No OIDC provider -> always False
        monkeypatch.delenv("WORTLAUT_OIDC_ISSUER", raising=False)
        monkeypatch.delenv("WORTLAUT_ENTRA_AUTH_CLIENT_ID", raising=False)
        monkeypatch.delenv("WORTLAUT_GOOGLE_AUTH_CLIENT_ID", raising=False)
        get_settings.cache_clear()
        assert is_internal_recipient(db, "alice@acme.example.org") is False

        # 2. OIDC enabled, empty allowed_domains -> fail closed unless verified owner_sub exists
        _enable_oidc(monkeypatch, domains=[], admins=["admin@acme.example.org"])
        assert is_internal_recipient(db, "admin@acme.example.org") is True
        assert is_internal_recipient(db, "unknown@acme.example.org") is False

        # Verified CalendarConnection with owner_sub
        db.add(
            CalendarConnection(
                owner_sub="sub-cal",
                owner_email="caluser@acme.example.org",
                provider="google",
                account_email="caluser@acme.example.org",
                encrypted_access_token=encrypt_secret("t"),
                encrypted_refresh_token=encrypt_secret("r"),
                token_expires_at=datetime.now(UTC) + timedelta(hours=1),
            )
        )
        # Active and revoked McpOAuthGrant
        mcp_client = McpOAuthClient(
            client_id="mcp-test-client",
            client_name="Test",
            redirect_uris=["http://127.0.0.1/cb"],
        )
        db.add(mcp_client)
        db.flush()
        db.add(
            McpOAuthGrant(
                client_id=mcp_client.client_id,
                client_name="Test",
                owner_sub="sub-active-mcp",
                owner_email="mcp-active@acme.example.org",
                scopes=["mcp:read"],
                access_token_hash="1" * 64,
                access_expires_at=datetime.now(UTC) + timedelta(hours=1),
                refresh_token_hash="a" * 64,
                refresh_expires_at=datetime.now(UTC) + timedelta(days=1),
                revoked_at=None,
            )
        )
        db.add(
            McpOAuthGrant(
                client_id=mcp_client.client_id,
                client_name="Test",
                owner_sub="sub-revoked-mcp",
                owner_email="mcp-revoked@acme.example.org",
                scopes=["mcp:read"],
                access_token_hash="2" * 64,
                access_expires_at=datetime.now(UTC) + timedelta(hours=1),
                refresh_token_hash="b" * 64,
                refresh_expires_at=datetime.now(UTC) + timedelta(days=1),
                revoked_at=datetime.now(UTC),
            )
        )
        db.commit()

        assert is_internal_recipient(db, "caluser@acme.example.org") is True
        assert is_internal_recipient(db, "mcp-active@acme.example.org") is True
        assert is_internal_recipient(db, "mcp-revoked@acme.example.org") is False


def test_partial_5xx_role_scoped_visibility_and_admin_only_retry(
    client, database, storage, smtp, monkeypatch
):
    _enable_oidc(monkeypatch, domains=["acme.example.org"], admins=["admin@acme.example.org"])
    recording = finished_capture(client, database)
    with Session(database) as db:
        rec = db.get(Recording, recording)
        rec.owner_email = "alice@acme.example.org"
        rec.protocol_meta = {
            "inviter_emails": ["alice@acme.example.org", "bob@acme.example.org"],
            "attendee_emails": ["alice@acme.example.org", "bob@acme.example.org"],
        }
        db.commit()

    # Inviter 1 accepted (250), Inviter 2 permanent bounce (550)
    smtp.rcpt_responses["bob@acme.example.org"] = "550 5.1.1 User unknown"
    smtp_pass(database)
    assert smtp.envelopes == [["alice@acme.example.org"]]

    with Session(database) as db:
        deliv = db.get(Delivery, recording)
        assert deliv.status == "partial"
        assert deliv.error == "smtp_5xx"
        children = {
            c.recipient_email: c
            for c in db.scalars(
                select(DeliveryRecipient).where(DeliveryRecipient.recording_id == recording)
            ).all()
        }
        assert children["alice@acme.example.org"].status == "delivered"
        assert children["bob@acme.example.org"].status == "failed"
        assert children["bob@acme.example.org"].smtp_code == 550
        assert children["bob@acme.example.org"].attempts == 1
        assert children["bob@acme.example.org"].retry_at is None

    # Non-admin OIDC user visibility & 403 retry check
    alice_hdrs = _user_headers("alice@acme.example.org")
    list_resp = client.get("/v1/recordings", headers=alice_hdrs)
    assert list_resp.status_code == 200
    listed = next(i for i in list_resp.json()["items"] if i["id"] == str(recording))
    assert "recipients" not in listed["delivery"]
    assert "recipient_counts" not in listed["delivery"]

    detail_alice = client.get(f"/v1/recordings/{recording}", headers=alice_hdrs)
    assert detail_alice.status_code == 200
    del_alice = detail_alice.json()["delivery"]
    assert "recipient_counts" not in del_alice
    assert [r["recipient_email"] for r in del_alice["recipients"]] == ["alice@acme.example.org"]
    assert (
        client.post(f"/v1/recordings/{recording}/delivery/retry", headers=alice_hdrs).status_code
        == 403
    )

    # Admin sees full counts + all recipients and retries ONLY Bob
    admin_hdrs = _user_headers("admin@acme.example.org", is_admin=True)
    detail_admin = client.get(f"/v1/recordings/{recording}", headers=admin_hdrs).json()
    assert detail_admin["delivery"]["recipient_counts"] == {
        "total": 2,
        "pending": 0,
        "sending": 0,
        "delivered": 1,
        "failed": 1,
        "delivery_unknown": 0,
    }
    smtp.rcpt_responses.clear()
    retry_resp = client.post(f"/v1/recordings/{recording}/delivery/retry", headers=admin_hdrs)
    assert retry_resp.status_code == 200
    smtp_pass(database)
    # Alice was NOT resent; only Bob was sent on retry
    assert smtp.envelopes == [["alice@acme.example.org"], ["bob@acme.example.org"]]
    with Session(database) as db:
        assert db.get(Delivery, recording).status == "delivered"

    # Legacy pre-migration Delivery row with zero children returns 409 on retry
    legacy_id = uuid.UUID(create(client, key="legacy-no-children"))
    with Session(database) as db:
        db.add(
            Delivery(
                recording_id=legacy_id,
                message_id=f"<wortlaut.{legacy_id.hex}@example.org>",
                status="failed",
                error="smtp_550",
                recipients=["old@acme.example.org"],
                accepted_recipients=[],
                refused_codes={},
            )
        )
        db.commit()
    assert client.post(f"/v1/recordings/{legacy_id}/delivery/retry", headers=API).status_code == 409


def test_stale_lease_freshness_guard_rejoin_metrics_and_pii_free_logs(
    client, database, storage, smtp, caplog
):
    # 1. Stale >2m sending lease transitions to delivery_unknown
    stale_rec = finished_capture(client, database)
    with Session(database) as db:
        db.add(
            Delivery(
                recording_id=stale_rec,
                message_id=f"<wortlaut.{stale_rec.hex}@example.org>",
                status="sending",
                recipients=[],
                accepted_recipients=[],
                refused_codes={},
            )
        )
        db.flush()
        db.add(
            DeliveryRecipient(
                recording_id=stale_rec,
                recipient_email="stale@example.org",
                recipient_class="external",
                source="inviter",
                message_id=f"<wortlaut.{stale_rec.hex}.stale@example.org>",
                status="sending",
                sending_started_at=datetime.now(UTC) - timedelta(minutes=5),
            )
        )
        db.commit()

    # 2. Recording older than 24h suppresses with delivery_window_expired
    old_rec = finished_capture(client, database)
    with Session(database) as db:
        r_old = db.get(Recording, old_rec)
        r_old.processing_finished_at = datetime.now(UTC) - timedelta(hours=30)
        db.commit()

    # 3. Fresh recording dispatches and logs PII-free
    fresh_rec = finished_capture(client, database)
    secret_email = "secret-inviter-99@example.org"
    with Session(database) as db:
        r_fresh = db.get(Recording, fresh_rec)
        r_fresh.protocol_meta = {"inviter_emails": [secret_email]}
        db.commit()

    with caplog.at_level(logging.INFO):
        smtp_pass(database)

    with Session(database) as db:
        assert db.get(Delivery, stale_rec).status == "delivery_unknown"
        assert db.get(Delivery, stale_rec).error == "process_interrupted"
        assert db.get(Delivery, old_rec).status == "suppressed"
        assert db.get(Delivery, old_rec).error == "delivery_window_expired"
        assert db.get(Delivery, fresh_rec).status == "delivered"

    mail_logs = [r.getMessage() for r in caplog.records if r.name == "wortlaut.mail"]
    audit_logs = [r.getMessage() for r in caplog.records if r.name == "wortlaut.audit"]
    assert any("mail_delivery_dispatch" in m for m in mail_logs)
    assert any("audit_event=mail.delivery.dispatch" in m for m in audit_logs)
    assert all(secret_email not in m for m in mail_logs + audit_logs)

    # 4. Rejoin preserves delivered Delivery, deletes suppressed Delivery
    assert client.post(f"/v1/recordings/{fresh_rec}/rejoin", headers=API).status_code == 200
    assert client.post(f"/v1/recordings/{old_rec}/rejoin", headers=API).status_code == 200
    with Session(database) as db:
        assert db.get(Delivery, fresh_rec) is not None
        assert db.get(Delivery, fresh_rec).status == "delivered"
        assert db.get(Delivery, old_rec) is None

    # 5. /metrics exposes both delivery gauges
    metrics = client.get("/metrics", headers=API)
    assert metrics.status_code == 200
    assert "wortlaut_mail_deliveries_total{" in metrics.text
    assert "wortlaut_mail_delivery_recipients_total{" in metrics.text


def test_rcpt_450_retry_opt_out_before_retry_and_not_configured_without_host(
    client, database, storage, smtp, monkeypatch
):
    from wortlaut.mail import delivery_json

    # 1. enable_smtp=True without smtp_host reports not_configured
    monkeypatch.delenv("WORTLAUT_SMTP_HOST", raising=False)
    get_settings.cache_clear()
    assert delivery_json(None) == {"status": "not_configured"}
    monkeypatch.setenv("WORTLAUT_SMTP_HOST", "127.0.0.1")
    get_settings.cache_clear()
    assert delivery_json(None)["status"] == "pending"

    # 2. RCPT TO 450 is retryable (smtp_4xx) with backoff, unlike terminal 550
    rec_450 = finished_capture(client, database)
    with Session(database) as db:
        r = db.get(Recording, rec_450)
        r.protocol_meta = {"inviter_emails": ["temp@example.org"]}
        db.commit()
    smtp.rcpt_responses["temp@example.org"] = "450 4.2.0 Mailbox temporarily unavailable"
    smtp_pass(database)
    with Session(database) as db:
        child = db.scalar(
            select(DeliveryRecipient).where(DeliveryRecipient.recording_id == rec_450)
        )
        assert child is not None
        assert (child.status, child.smtp_code, child.error, child.attempts) == (
            "pending",
            450,
            "smtp_4xx",
            1,
        )
        assert child.retry_at is not None

        # 3. Speaker opts out before retry -> has_transcript=False must NOT crash smtp_pass
        #    and must NOT block a subsequent recording in the same tick
        r = db.get(Recording, rec_450)
        r.protocol_meta = {
            **(r.protocol_meta or {}),
            "opted_out_speakers": ["fixture-member"],
        }
        child.retry_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()

    rec_next = finished_capture(client, database)
    with Session(database) as db:
        r_next = db.get(Recording, rec_next)
        r_next.protocol_meta = {"inviter_emails": ["ok@example.org"]}
        db.commit()
    smtp.rcpt_responses.clear()
    smtp_pass(database)

    with Session(database) as db:
        child = db.scalar(
            select(DeliveryRecipient).where(DeliveryRecipient.recording_id == rec_450)
        )
        assert child is not None
        assert (child.status, child.error, child.retry_at) == ("failed", "transcript_deleted", None)
        assert db.get(Delivery, rec_450).status == "failed"
        assert db.get(Delivery, rec_next).status == "delivered"
    assert smtp.envelopes == [["ok@example.org"]]


def test_meeting_ended_is_normal_completion_and_removed_label_is_neutral():
    from wortlaut.mail import FAILURE_REASONS, NORMAL_COMPLETED_REASONS
    from wortlaut.mcp_server import _NON_FAILURE_END_REASONS, _human_status_label

    assert "meeting_ended" in NORMAL_COMPLETED_REASONS
    assert "meeting_ended" in _NON_FAILURE_END_REASONS
    assert "Bot wurde aus der Besprechung entfernt" not in FAILURE_REASONS["removed"]
    assert "Anruf für alle beendet" in FAILURE_REASONS["removed"]

    rec = Recording(
        idempotency_key="meeting-ended-status-check",
        request_digest="0" * 64,
        meeting_url="https://meet.google.com/end-chk-tst",
        provider="google_meet",
        starts_at=datetime.now(UTC) - timedelta(minutes=30),
        ends_at=datetime.now(UTC),
        participation="ended",
        processing="completed",
        participation_reason="meeting_ended",
    )
    assert _human_status_label(rec) == "completed"
