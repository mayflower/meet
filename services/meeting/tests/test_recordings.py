import hashlib
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from urllib.parse import urlsplit

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from wortlaut.models import (
    AsrJob,
    Attempt,
    AudioControl,
    AudioStream,
    Recording,
    TranscriptSegment,
)

API = {"Authorization": "Bearer fixture-api-token"}


def request_body():
    now = datetime.now(UTC)
    return {
        "meeting_url": "https://example.webex.com/meet/example",
        "starts_at": now.isoformat(),
        "ends_at": (now + timedelta(minutes=30)).isoformat(),
    }


def create(client, key="one", body=None):
    response = client.post(
        "/v1/recordings", json=body or request_body(), headers={**API, "Idempotency-Key": key}
    )
    assert response.status_code == 200, response.text
    return response.json()["id"]


def prepare(client, recording):
    response = client.post(f"/v1/recordings/{recording}/attempts", headers=API)
    assert response.status_code == 200
    result = response.json()
    return result["attempt_id"], {"Authorization": f"Bearer {result['bootstrap_credential']}"}


def test_replay_is_same_recording_and_conflicting_payload_is_rejected(client, database):
    body = request_body()
    first = create(client, body=body)
    assert create(client, body=body) == first
    body["meeting_url"] = "https://other.webex.com/meet/example"
    assert (
        client.post(
            "/v1/recordings", json=body, headers={**API, "Idempotency-Key": "one"}
        ).status_code
        == 409
    )
    with Session(database) as db:
        assert len(db.scalars(select(Recording)).all()) == 1


def test_concurrent_preparation_and_claim_have_one_owner(client, database):
    recording = create(client)
    with ThreadPoolExecutor(2) as pool:
        results = list(
            pool.map(
                lambda _: client.post(f"/v1/recordings/{recording}/attempts", headers=API), range(2)
            )
        )
    assert sorted(r.status_code for r in results) == [200, 409]
    prepared = next(r.json() for r in results if r.status_code == 200)
    attempt = prepared["attempt_id"]
    headers = {"Authorization": f"Bearer {prepared['bootstrap_credential']}"}
    with ThreadPoolExecutor(2) as pool:
        claims = list(
            pool.map(
                lambda worker: client.post(
                    f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": worker}
                ),
                ["worker-A", "worker-B"],
            )
        )
    assert sorted(r.status_code for r in claims) == [200, 409]
    with Session(database) as db:
        stored = db.scalar(select(Attempt))
        assert stored.worker_id in ("worker-A", "worker-B")
        assert (
            stored.credential_hash
            == hashlib.sha256(prepared["bootstrap_credential"].encode()).hexdigest()
        )
        assert len(db.scalars(select(Attempt)).all()) == 1


def test_bootstrap_requires_owner_and_claim_retry_preserves_capture(client, monkeypatch):
    from wortlaut.settings import get_settings

    recording = create(client)
    attempt, headers = prepare(client, recording)
    assert (
        client.get(
            f"/v1/attempts/{attempt}/bootstrap", headers={**headers, "X-Worker-ID": "owner"}
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"}
        ).status_code
        == 200
    )
    owner = {**headers, "X-Worker-ID": "owner"}
    evidence = {
        "provider_source_id": "webex:slot:r1",
        "source_kind": "speaker",
        "capture_path": "rtc_receiver",
        "track_id": "fixture-track",
        "csi": 456,
        "signaled_participant_id": "fixture-member",
        "source_state": "live",
        "ssrc": [{"source": 123, "timestamp": 12.0, "rtp_timestamp": 1600}],
        "csrc": [],
        "encoded_transform": None,
    }
    participants = {
        "available": True,
        "total": 1,
        "truncated": False,
        "sources": [
            {"participant_id": "fixture-member", "audio_csis": [456], "share_audio_csis": []}
        ],
    }
    assert (
        client.post(
            f"/v1/attempts/{attempt}/status",
            headers=owner,
            json={
                "participation": "capturing",
                "receiver_sources": [evidence],
                "participant_sources": participants,
            },
        ).status_code
        == 200
    )
    observed = client.get(f"/v1/recordings/{recording}", headers=API).json()["attempts"][0]
    assert observed["diagnostics"]["capability"] == "unverified"
    assert observed["diagnostics"]["receiver_sources"] == [evidence]
    assert observed["diagnostics"]["participant_sources"] == participants
    encoded = {
        "state": "observing",
        "frame_count": 20,
        "last_frame": {
            "timestamp": 1600,
            "rtp_timestamp": 1600,
            "synchronization_source": 123,
            "contributing_sources": [456],
            "payload_type": 111,
            "receive_time": 42.5,
            "capture_time": None,
            "mime_type": "audio/opus",
        },
    }
    response = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=owner,
        json={
            "participation": "capturing",
            "receiver_sources": [{**evidence, "encoded_transform": encoded}],
        },
    )
    assert response.status_code == 200
    diagnostic = client.get(f"/v1/recordings/{recording}", headers=API).json()["attempts"][0]
    assert diagnostic["diagnostics"]["receiver_sources"][0]["encoded_transform"] == encoded
    assert diagnostic["diagnostics"]["capability"] == "unverified"
    assert "media" not in diagnostic["diagnostics"]
    # Receive counters and the playout snapshot are stored for silent-capture
    # analysis; a receiver with zero packets records the SFU sending nothing.
    rtp_stats = {
        "packets_received": 0,
        "bytes_received": 0,
        "packets_lost": 0,
        "jitter_buffer_emitted_count": 0,
        "total_samples_received": 0,
        "concealed_samples": 0,
        "silent_concealed_samples": 0,
        "total_audio_energy": 0.0,
        "audio_level": None,
        "last_packet_ms_ago": None,
        "codec": None,
    }
    media = {
        "peer_connections": [
            {
                "connection_state": "connected",
                "ice_connection_state": "connected",
                "dtls_state": "connected",
                "selected_pair_state": "succeeded",
                "selected_pair_bytes_received": 81234,
                "in_frame": False,
                "audio_receivers": 3,
                "inbound_audio_packets": 0,
            }
        ],
        "audio_elements": {
            "meet_total": 0,
            "meet_playing": 0,
            "meet_muted": 0,
            "meet_foreign_tracks": 3,
            "keepalive_total": 3,
            "keepalive_playing": 3,
        },
        "frames": 2,
        "stats_age_ms": 812,
    }
    response = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=owner,
        json={
            "participation": "capturing",
            "receiver_sources": [{**evidence, "rtp_stats": rtp_stats}],
            "media": media,
        },
    )
    assert response.status_code == 200
    stored = client.get(f"/v1/recordings/{recording}", headers=API).json()["attempts"][0]
    assert stored["diagnostics"]["receiver_sources"][0]["rtp_stats"] == rtp_stats
    assert stored["diagnostics"]["media"] == media
    assert (
        client.post(
            f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"}
        ).status_code
        == 200
    )
    assert (
        client.get(f"/v1/recordings/{recording}", headers=API).json()["participation"]
        == "capturing"
    )
    assert (
        client.get(
            f"/v1/attempts/{attempt}/bootstrap", headers={**headers, "X-Worker-ID": "other"}
        ).status_code
        == 409
    )
    # Provider explicitly disabled and no SDK credentials configured: explicit 503 failure.
    monkeypatch.setenv("WORTLAUT_ENABLE_WEBEX_BROWSER", "false")
    get_settings.cache_clear()
    assert client.get(f"/v1/attempts/{attempt}/bootstrap", headers=owner).status_code == 503


def test_attempt_credential_cannot_access_api_or_another_attempt(client):
    first = create(client, "first")
    second = create(client, "second")
    attempt, headers = prepare(client, first)
    other, _ = prepare(client, second)
    assert client.get(f"/v1/recordings/{first}", headers=headers).status_code == 401
    assert (
        client.post(
            f"/v1/attempts/{other}/claim", headers=headers, json={"worker_id": "owner"}
        ).status_code
        == 401
    )
    assert (
        client.post(
            f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"}
        ).status_code
        == 200
    )


def test_bootstrap_reports_guest_expiry_and_reuses_occurrence_subject(client, monkeypatch):
    from wortlaut import app as app_module

    issued = []

    def issue(service_token, subject, display_name):
        issued.append((subject, display_name))
        return {"access_token": "fixture-guest", "expires_in": 90}

    monkeypatch.setattr(app_module, "guest_token", issue)
    monkeypatch.setenv("WORTLAUT_ENABLE_WEBEX_BROWSER", "false")
    app_module.get_settings.cache_clear()
    body = request_body()
    body["ends_at"] = (datetime.fromisoformat(body["starts_at"]) + timedelta(hours=6)).isoformat()
    recording = create(client, body=body)
    attempt, headers = prepare(client, recording)
    assert (
        client.post(
            f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"}
        ).status_code
        == 200
    )
    started = datetime.now(UTC)
    for _ in range(2):
        response = client.get(
            f"/v1/attempts/{attempt}/bootstrap", headers={**headers, "X-Worker-ID": "owner"}
        )
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        deadline = datetime.fromisoformat(response.json()["deadline"])
        expires = datetime.fromisoformat(response.json()["guest_expires_at"])
        assert (
            started + timedelta(seconds=85) < expires <= datetime.now(UTC) + timedelta(seconds=90)
        )
        assert deadline > expires
        assert deadline == datetime.fromisoformat(body["ends_at"])
    assert issued == [(f"wortlaut:{recording}", "wortlaut")] * 2
    monkeypatch.setattr(
        app_module, "guest_token", lambda *args: {"access_token": "fixture-guest", "expires_in": 20}
    )
    assert (
        client.get(
            f"/v1/attempts/{attempt}/bootstrap", headers={**headers, "X-Worker-ID": "owner"}
        ).status_code
        == 503
    )


def test_untrusted_url_or_ambiguous_timezone_is_rejected(client):
    body = request_body()
    for url in [
        "https://webex.com.attacker.example/",
        "http://example.webex.com/",
        "https://token@example.webex.com/",
        "https://example.webex.com:9000/",
    ]:
        body["meeting_url"] = url
        assert (
            client.post(
                "/v1/recordings", json=body, headers={**API, "Idempotency-Key": "bad"}
            ).status_code
            == 422
        )
    body = request_body()
    body["starts_at"] = "2026-10-06T09:00:00"
    assert (
        client.post(
            "/v1/recordings", json=body, headers={**API, "Idempotency-Key": "bad"}
        ).status_code
        == 422
    )


@pytest.mark.parametrize("legacy", [False, True])
def test_final_status_replay_is_idempotent_but_cannot_reopen_or_rewrite_attempt(
    client, database, legacy
):
    recording = create(client)
    attempt, headers = prepare(client, recording)
    client.post(f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"})
    owner = {**headers, "X-Worker-ID": "owner"}
    final = {
        "participation": "ended",
        "reason": "deadline",
        "capability": "capability_unsupported",
        "audio_samples": 100,
        **({} if legacy else {"drained": False}),
    }
    assert (
        client.post(f"/v1/attempts/{attempt}/status", headers=owner, json=final).status_code == 200
    )
    if legacy:
        with Session(database) as db:
            stored = db.scalar(select(Attempt))
            stored.diagnostics = {
                key: value
                for key, value in stored.diagnostics.items()
                if key not in ("drained", "audio_clock")
            }
            db.commit()
    assert (
        client.post(f"/v1/attempts/{attempt}/status", headers=owner, json=final).status_code == 200
    )
    observed = client.get(f"/v1/recordings/{recording}", headers=API).json()
    assert observed["attempts"][0]["diagnostics"].get("drained") is (None if legacy else False)
    for changed in [
        {**final, "reason": "normal"},
        {**final, "participation": "capturing"},
        {**final, "drained": True},
    ]:
        assert (
            client.post(f"/v1/attempts/{attempt}/status", headers=owner, json=changed).status_code
            == 409
        )
    assert client.get(f"/v1/attempts/{attempt}/bootstrap", headers=owner).status_code == 401
    assert client.post(f"/v1/recordings/{recording}/attempts", headers=API).status_code == 409


def test_audio_clock_interruption_is_persisted_and_visible_without_inventing_sample_gaps(
    client, database, storage
):
    from test_ingest import authenticate, begin, source
    from test_processing import send_pcm

    from wortlaut.asr import finalize_processing
    from wortlaut.processing import segmentation_pass

    attempt, credential, identity = source(client)
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(identity))
        assert socket.receive_json()["type"] == "ack"
        send_pcm(socket, identity, b"\0\0" * 100, 0, 0)
        socket.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": 100,
                "last_sequence": 0,
            }
        )
        assert socket.receive_json()["type"] == "ack"
    owner = {"Authorization": "Bearer " + credential, "X-Worker-ID": "fixture-worker"}
    clock = {
        "state": "closed",
        "total_interruptions": 1,
        "interruptions": [
            {
                "reason": "suspended",
                "observed_start_utc": "2026-10-06T09:00:00.500Z",
                "observed_end_utc": "2026-10-06T09:00:01Z",
            }
        ],
    }
    final = {"participation": "ended", "reason": "fixture_done", "audio_clock": clock}
    bad_clock = {
        **clock,
        "interruptions": [
            {
                **clock["interruptions"][0],
                "observed_end_utc": "2026-10-06T09:00:00Z",
            }
        ],
    }
    assert (
        client.post(
            f"/v1/attempts/{attempt}/status",
            headers=owner,
            json={**final, "audio_clock": bad_clock},
        ).status_code
        == 422
    )
    for _ in range(2):
        assert (
            client.post(f"/v1/attempts/{attempt}/status", headers=owner, json=final).status_code
            == 200
        )
    segmentation_pass(database)
    finalize_processing(database)
    recording = identity["meeting_id"]
    detail = client.get(f"/v1/recordings/{recording}", headers=API).json()
    stored_clock = detail["attempts"][0]["diagnostics"]["audio_clock"]
    assert stored_clock["state"] == "closed"
    assert stored_clock["total_interruptions"] == 1
    assert stored_clock["interruptions"][0]["reason"] == "suspended"
    for field in ("observed_start_utc", "observed_end_utc"):
        assert datetime.fromisoformat(
            stored_clock["interruptions"][0][field]
        ) == datetime.fromisoformat(clock["interruptions"][0][field])
    assert detail["audio"][0]["known_gaps"] == []
    listed = client.get("/v1/recordings", headers=API).json()["items"][0]
    assert listed["quality"]["status"] == "incomplete"
    assert listed["quality"]["audio_clock_interrupted"] is True
    assert listed["quality"]["durable_sample_count"] == 100
    exported = client.get(f"/v1/recordings/{recording}/exports/json", headers=API)
    assert exported.status_code == 200
    data = exported.json()
    assert data["attempts"][0]["audio_clock"] == stored_clock
    assert data["quality"]["audio_clock_interrupted"] is True
    assert data["quality"]["has_audio_gaps"] is False
    assert data["quality"]["source_coverage"] == "unknown"
    for format in ("txt", "vtt"):
        assert (
            "Audio-Uhr unterbrochen: True"
            in client.get(f"/v1/recordings/{recording}/exports/{format}", headers=API).text
        )


def test_web_ui_live_status_and_browser_participant_names_in_exports(
    client, database, storage, monkeypatch
):
    from sqlalchemy import select
    from sqlalchemy.orm import Session
    from test_ingest import authenticate, begin, source
    from test_processing import send_pcm

    from wortlaut.asr import commit_result, finalize_processing
    from wortlaut.models import AsrJob, AudioStream
    from wortlaut.processing import segmentation_pass

    for path in ("/", "/ui"):
        ui = client.get(path)
        assert ui.status_code == 200
        assert "text/html" in ui.headers["content-type"]
        assert "Bot in ein Meeting schicken" in ui.text

    attempt, credential, identity = source(client)
    bound = {
        **identity,
        "provider_source_id": "teams:fixture:receiver:1",
        "speaker_id": "participant-alice",
        "participant_id": "participant-alice",
        "attribution_unknown": False,
    }
    with client.websocket_connect(f"/v1/attempts/{attempt}/audio") as socket:
        authenticate(socket, credential)
        socket.send_json(begin(bound))
        assert socket.receive_json()["type"] == "ack"
        send_pcm(socket, bound, b"\0\0" * 16000, 0, 0)
        socket.send_json(
            {
                "type": "end",
                "id": begin(bound)["id"] + "/end",
                "stream_id": bound["stream_id"],
                "epoch": bound["epoch"],
                "final_sample": 16000,
                "last_sequence": 0,
            }
        )
        assert socket.receive_json()["type"] == "ack"

    recording = bound["meeting_id"]
    with Session(database) as db:
        stream = db.scalar(select(AudioStream))
        job = AsrJob(
            id="browser-label-job",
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
                "speaker_id": "participant-alice",
                "participant_id": "participant-alice",
                "provider_source_id": "teams:fixture:receiver:1",
                "attribution_unknown": False,
                "session_utc_origin": stream.contract["session_utc_origin"],
                "start": 0.0,
                "end": 1.0,
                "text": "Guten Tag zusammen.",
                "words": [{"word": "Guten", "start": 0.0, "end": 0.5}],
            },
        )

    client.post(
        f"/v1/attempts/{attempt}/status",
        headers={"Authorization": "Bearer " + credential, "X-Worker-ID": "fixture-worker"},
        json={
            "participation": "capturing",
            "streams": 1,
            "audio_samples": 16000,
            "active_audio_samples": 16000,
            "receiver_sources": [
                {
                    "provider_source_id": "teams:fixture:receiver:1",
                    "source_kind": "speaker",
                    "capture_path": "rtc_receiver",
                    "track_id": "track-1",
                    "csi": 4201,
                    "signaled_participant_id": "participant-alice",
                    "participant_name": "Alice Example",
                    "ssrc": [],
                    "csrc": [],
                }
            ],
            "participant_sources": {
                "available": True,
                "total": 1,
                "truncated": False,
                "sources": [
                    {
                        "participant_id": "participant-alice",
                        "participant_name": "Alice Example",
                        "audio_csis": [4201],
                        "share_audio_csis": [],
                    }
                ],
            },
            "sdp": {
                "descriptions": 2,
                "audio_sections": 1,
                "video_sections": 1,
                "ssrc_count": 2,
                "cname_count": 1,
                "msid_count": 1,
            },
        },
    )

    rec_detail = client.get(f"/v1/recordings/{recording}", headers=API).json()
    assert rec_detail["live_status"]["is_active"] is True
    assert rec_detail["live_status"]["active_streams"] == 1
    assert rec_detail["live_status"]["bound_receivers"] == 1
    assert rec_detail["live_status"]["dom_or_signaled_participants"] == 1
    assert rec_detail["live_status"]["active_audio_seconds"] == 1.0
    assert rec_detail["live_status"]["sdp_descriptions"] == 2

    live_transcript = client.get(f"/v1/recordings/{recording}/transcript", headers=API)
    assert live_transcript.status_code == 200
    assert live_transcript.json()["segments"][0]["speaker_label"] == "Alice Example"

    client.post(
        f"/v1/attempts/{attempt}/status",
        headers={"Authorization": "Bearer " + credential, "X-Worker-ID": "fixture-worker"},
        json={
            "participation": "ended",
            "reason": "normal",
            "streams": 1,
            "audio_samples": 16000,
            "active_audio_samples": 16000,
            "receiver_sources": [
                {
                    "provider_source_id": "teams:fixture:receiver:1",
                    "source_kind": "speaker",
                    "capture_path": "rtc_receiver",
                    "track_id": "track-1",
                    "csi": 4201,
                    "signaled_participant_id": "participant-alice",
                    "participant_name": "Alice Example",
                    "ssrc": [],
                    "csrc": [],
                }
            ],
            "participant_sources": {
                "available": True,
                "total": 1,
                "truncated": False,
                "sources": [
                    {
                        "participant_id": "participant-alice",
                        "participant_name": "Alice Example",
                        "audio_csis": [4201],
                        "share_audio_csis": [],
                    }
                ],
            },
        },
    )
    segmentation_pass(database)
    finalize_processing(database)

    txt = client.get(f"/v1/recordings/{recording}/exports/txt", headers=API).text
    assert "Alice Example: Guten Tag zusammen." in txt
    md_res = client.get(f"/v1/recordings/{recording}/exports/md", headers=API)
    assert md_res.status_code == 200
    assert md_res.headers["content-type"].startswith("text/markdown")
    assert "**Alice Example** (`00:00:00.000 – 00:00:01.000`): Guten Tag zusammen." in md_res.text
    assert "| Alice Example | `participant-alice` |" in md_res.text

    # Full-text and speaker search across recordings (P1-3)
    by_text = client.get("/v1/recordings?q=Guten+Tag+zusammen", headers=API).json()["items"]
    assert [r["id"] for r in by_text] == [recording]
    by_speaker = client.get("/v1/recordings?q=Alice+Example", headers=API).json()["items"]
    assert [r["id"] for r in by_speaker] == [recording]
    by_missing = client.get("/v1/recordings?q=NichtVorhandenerBegriff", headers=API).json()["items"]
    assert by_missing == []

    exported = client.get(f"/v1/recordings/{recording}/exports/json", headers=API).json()
    assert exported["segments"][0]["speaker_label"] == "Alice Example"
    assert exported["quality"]["attribution_unknown"] is False
    assert exported["sources_summary"][0]["provider_source_id"] == "teams:fixture:receiver:1"
    assert exported["sources_summary"][0]["participant_name"] == "Alice Example"
    assert exported["sources_summary"][0]["signaled_participant_id"] == "participant-alice"
    assert exported["sources_summary"][0]["segment_count"] == 1
    assert exported["sources_summary"][0]["speech_seconds"] == 1.0
    assert exported["sources_summary"][0]["sample_text"] == "Guten Tag zusammen."
    assert exported["audio_available"] is True

    # Audio snippet extraction (Click-to-Listen WAV)
    seg = exported["segments"][0]
    snippet_res = client.get(
        f"/v1/recordings/{recording}/audio-snippet",
        params={"stream_id": seg["stream_id"], "start": 0.0, "end": 1.0},
        headers=API,
    )
    assert snippet_res.status_code == 200
    assert snippet_res.headers["content-type"] == "audio/wav"
    assert snippet_res.content[:4] == b"RIFF"

    # Inline protocol editing (title, speaker override, term replacement)
    patch_res = client.patch(
        f"/v1/recordings/{recording}",
        headers=API,
        json={
            "title": "Projekt-Kickoff Q4",
            "speaker_overrides": {"participant-alice": "Dr. Alice Beispiel"},
            "term_replacements": {"Guten Tag": "Willkommen"},
            "notes": "Wichtige Vorbemerkung",
        },
    )
    assert patch_res.status_code == 200
    patched_tx = client.get(f"/v1/recordings/{recording}/transcript", headers=API).json()
    assert patched_tx["title"] == "Projekt-Kickoff Q4"
    assert patched_tx["notes"] == "Wichtige Vorbemerkung"
    assert patched_tx["segments"][0]["speaker_label"] == "Dr. Alice Beispiel"
    assert patched_tx["segments"][0]["text"] == "Willkommen zusammen."

    # Structured AI summary via local Ollama endpoint (opt-in via WORTLAUT_ENABLE_LLM_SUMMARY=true)
    from wortlaut import llm as llm_module
    from wortlaut.settings import get_settings

    assert client.post(f"/v1/recordings/{recording}/summary", headers=API).status_code == 503
    monkeypatch.setenv("WORTLAUT_ENABLE_LLM_SUMMARY", "true")
    get_settings.cache_clear()

    class FakeOllamaResponse:
        status_code = 200

        def raise_for_status(self):
            pass

        def json(self):
            return {
                "message": {
                    "content": (
                        '{"summary": "Kurzes Kickoff-Treffen zur Begrüßung.", '
                        '"decisions": [{"text": "Kickoff-Format bestätigt.", '
                        '"timestamp": "00:00"}], '
                        '"topics": [{"title": "Begrüßung", "details": "Willkommen im Team.", '
                        '"timestamp": "23:59:59"}], '
                        '"action_items": [{"owner": "Dr. Alice Beispiel", '
                        '"task": "Agenda versenden", "due": "Freitag"}]}'
                    )
                }
            }

    def fake_ollama_post(*args, **kwargs):
        # Concurrent PATCH while Ollama HTTP call is in flight: verifies no DB row lock is held
        # and concurrent protocol_meta updates (e.g. notes) are preserved without lost updates.
        concurrent_patch = client.patch(
            f"/v1/recordings/{recording}",
            headers=API,
            json={"notes": "Wichtige Vorbemerkung (parallel aktualisiert)"},
        )
        assert concurrent_patch.status_code == 200
        return FakeOllamaResponse()

    monkeypatch.setattr(llm_module.httpx, "post", fake_ollama_post)
    sum_res = client.post(f"/v1/recordings/{recording}/summary", headers=API)
    assert sum_res.status_code == 200
    assert sum_res.json()["summary"]["summary"] == "Kurzes Kickoff-Treffen zur Begrüßung."
    assert sum_res.json()["summary"]["decisions"] == [
        {"text": "Kickoff-Format bestätigt.", "timestamp": "11:00:00", "offset_seconds": 0.0}
    ]
    # Hallucinated out-of-range timestamp (23:59:59 on a 1s recording) is stripped:
    assert "timestamp" not in sum_res.json()["summary"]["topics"][0]
    assert sum_res.json()["summary"]["action_items"][0]["owner"] == "Dr. Alice Beispiel"
    assert sum_res.json()["summary"]["action_items"][0]["due"] == "Freitag"
    md_after = client.get(f"/v1/recordings/{recording}/exports/md", headers=API).text
    assert "## Zusammenfassung" in md_after
    assert "Kurzes Kickoff-Treffen zur Begrüßung." in md_after
    assert "### Entscheidungen" in md_after
    assert "Kickoff-Format bestätigt." in md_after
    assert "## To-Do-Liste" in md_after
    assert "- [ ] **Dr. Alice Beispiel:** Agenda versenden _(Fällig: Freitag)_" in md_after
    assert "## Notizen\n\nWichtige Vorbemerkung (parallel aktualisiert)" in md_after
    txt_after = client.get(f"/v1/recordings/{recording}/exports/txt", headers=API).text
    assert "ZUSAMMENFASSUNG" in txt_after
    assert "Entscheidungen:" in txt_after
    assert "✓ Kickoff-Format bestätigt. [11:00:00]" in txt_after
    assert "TO-DO-LISTE" in txt_after
    assert "[ ] Dr. Alice Beispiel: Agenda versenden (Fällig: Freitag)" in txt_after

    # Manual editing of summary, decisions & To-Do list via PATCH
    manual_patch = client.patch(
        f"/v1/recordings/{recording}",
        headers=API,
        json={
            "summary": {
                "summary": "Abgestimmtes Ergebnisprotokoll für Kundenversand.",
                "decisions": [
                    {
                        "text": "Guten Tag Freigabe beschlossen.",
                        "timestamp": "11:00:00",
                    }
                ],
                "topics": [
                    {
                        "title": "Roadmap",
                        "details": "Q4-Meilensteine bestätigt.",
                        "timestamp": "11:00:00",
                    }
                ],
                "action_items": [
                    {
                        "owner": "Alice Example",
                        "task": "Guten Tag Protokoll schicken",
                        "due": "Montag",
                        "timestamp": "11:00:00",
                    }
                ],
            }
        },
    )
    assert manual_patch.status_code == 200
    assert manual_patch.json()["summary"]["decisions"] == [
        {
            "text": "Willkommen Freigabe beschlossen.",
            "timestamp": "11:00:00",
            "offset_seconds": 0.0,
        }
    ]
    md_edited = client.get(f"/v1/recordings/{recording}/exports/md", headers=API).text
    # Speaker override (Alice Example -> Dr. Alice Beispiel) and term replacement
    # (Guten Tag -> Willkommen) apply cleanly to summary, decisions & To-Do items as well:
    assert "Abgestimmtes Ergebnisprotokoll für Kundenversand." in md_edited
    assert "### Entscheidungen" in md_edited
    assert "Willkommen Freigabe beschlossen." in md_edited
    assert "&t=0)" in md_edited
    assert "- [ ] **Dr. Alice Beispiel:** Willkommen Protokoll schicken _(Fällig: Montag)_" in (
        md_edited
    )

    # Opt-out suppresses and purges all statements, summary/To-Dos, and audio snippets
    opt_out_res = client.patch(
        f"/v1/recordings/{recording}",
        headers=API,
        json={"opted_out_speakers": ["participant-alice"]},
    )
    assert opt_out_res.status_code == 200
    opt_out_tx = opt_out_res.json()
    assert opt_out_tx["opted_out_speakers"] == ["participant-alice"]
    assert opt_out_tx["segments"] == []
    assert opt_out_tx["summary"] is None
    md_opted_out = client.get(f"/v1/recordings/{recording}/exports/md", headers=API).text
    assert "Abgestimmtes Ergebnisprotokoll" not in md_opted_out
    assert "Protokoll schicken" not in md_opted_out
    assert opt_out_tx["sources_summary"][0]["opted_out"] is True
    assert opt_out_tx["sources_summary"][0]["segment_count"] == 0
    assert opt_out_tx["sources_summary"][0]["speech_seconds"] == 0.0
    assert opt_out_tx["sources_summary"][0]["sample_text"] is None
    snippet_blocked = client.get(
        f"/v1/recordings/{recording}/audio-snippet",
        params={"stream_id": seg["stream_id"], "start": 0.0, "end": 1.0},
        headers=API,
    )
    assert snippet_blocked.status_code == 404
    assert "speaker_opted_out" in snippet_blocked.text

    # Rejoin clears any prior summary so post-rejoin completion summarizes all attempts cleanly
    pre_rejoin_patch = client.patch(
        f"/v1/recordings/{recording}",
        headers=API,
        json={
            "summary": {
                "summary": "Vorläufige Zusammenfassung vor Rejoin.",
                "topics": [],
                "action_items": [{"owner": "Team", "task": "Offener Punkt"}],
            }
        },
    )
    assert pre_rejoin_patch.status_code == 200
    assert pre_rejoin_patch.json()["summary"] is not None
    rejoin_res = client.post(f"/v1/recordings/{recording}/rejoin", headers=API)
    assert rejoin_res.status_code == 200
    after_rejoin_tx = client.get(f"/v1/recordings/{recording}/transcript", headers=API).json()
    assert after_rejoin_tx["summary"] is None


def test_recording_title_guest_name_empty_room_timeout_and_otlp_telemetry(
    client, database, monkeypatch
):
    from wortlaut import telemetry
    from wortlaut.settings import get_settings

    exported_spans = []

    def fake_post(url, *, json=None, headers=None, timeout=None):
        exported_spans.append((url, json, headers))

    monkeypatch.setenv("WORTLAUT_ENABLE_TEAMS", "true")
    monkeypatch.setenv(
        "WORTLAUT_OTLP_ENDPOINT",
        "http://monitoring-stack-alloy.monitoring.svc.cluster.local:4318/v1/traces",
    )
    get_settings.cache_clear()
    monkeypatch.setattr(telemetry.httpx, "post", fake_post)

    now = datetime.now(UTC)
    response = client.post(
        "/v1/recordings",
        headers={**API, "Idempotency-Key": "titled-teams"},
        json={
            "meeting_url": "https://teams.microsoft.com/meet/123456789?p=secret",
            "starts_at": now.isoformat(),
            "ends_at": (now + timedelta(minutes=30)).isoformat(),
            "title": "  Architecture   Sync  ",
            "guest_name": "  wortlaut Notizen  ",
        },
    )
    assert response.status_code == 200
    created = response.json()
    assert created["title"] == "Architecture Sync"
    assert created["guest_name"] == "wortlaut Notizen"

    attempt, headers = prepare(client, created["id"])
    client.post(f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"})
    owner = {**headers, "X-Worker-ID": "owner"}
    boot = client.get(f"/v1/attempts/{attempt}/bootstrap", headers=owner).json()
    assert boot["empty_room_timeout_seconds"] == 300
    assert boot["teams"]["display_name"] == "wortlaut Notizen"

    status = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=owner,
        json={
            "participation": "capturing",
            "streams": 1,
            "audio_samples": 16000,
            "receiver_sources": [
                {
                    "provider_source_id": f"teams:{created['id']}:receiver:1",
                    "source_kind": "speaker",
                    "capture_path": "rtc_receiver",
                    "track_id": "audio-1",
                    "csi": 1001,
                    "signaled_participant_id": "alice-id",
                    "ssrc": [{"source": 1001, "timestamp": 1.0, "rtp_timestamp": 160}],
                    "csrc": [],
                }
            ],
            "participant_sources": {
                "available": True,
                "total": 1,
                "truncated": False,
                "sources": [
                    {
                        "participant_id": "alice-id",
                        "audio_csis": [1001],
                        "share_audio_csis": [],
                    }
                ],
            },
            "data_channels": [
                {
                    "label": "roster-v1",
                    "ready_state": "open",
                    "text_frames": 3,
                    "binary_frames": 0,
                    "json_frames": 3,
                    "json_keys": ["audio_csis", "participant_id", "participants"],
                }
            ],
        },
    )
    assert status.status_code == 200
    assert len(exported_spans) == 1
    url, otlp_payload, _ = exported_spans[0]
    assert url == "http://monitoring-stack-alloy.monitoring.svc.cluster.local:4318/v1/traces"
    span = otlp_payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
    assert span["name"] == "wortlaut.worker.status"
    assert span["traceId"] == created["id"].replace("-", "")
    attrs = {item["key"]: item["value"] for item in span["attributes"]}
    assert attrs["wortlaut.provider"] == {"stringValue": "teams"}
    assert attrs["wortlaut.bound_receiver_count"] == {"intValue": "1"}
    assert attrs["wortlaut.data_channel_labels"] == {"stringValue": "roster-v1"}
    assert attrs["wortlaut.data_channel_json_keys"] == {
        "stringValue": "audio_csis,participant_id,participants"
    }
    get_settings.cache_clear()


def test_bind_control_backfills_unattributed_prefix_on_single_speaker_stream(client, database):
    now = datetime.now(UTC)
    response = client.post(
        "/v1/recordings",
        headers={**API, "Idempotency-Key": "bind-backfill-key"},
        json={
            "provider": "google_meet",
            "meeting_url": "https://meet.google.com/abc-defg-hij",
            "starts_at": now.isoformat(),
            "ends_at": (now + timedelta(minutes=30)).isoformat(),
        },
    )
    assert response.status_code == 200
    rec_id = response.json()["id"]
    attempt_id, headers = prepare(client, rec_id)
    client.post(f"/v1/attempts/{attempt_id}/claim", headers=headers, json={"worker_id": "owner"})
    owner = {**headers, "X-Worker-ID": "owner"}

    stream_uuid = uuid.uuid4()
    epoch_uuid = uuid.uuid4()
    source_id = f"google_meet:{rec_id}:receiver:1"
    origin_iso = "2026-04-16T08:00:05+00:00"

    with Session(database) as db:
        stream_row = AudioStream(
            attempt_id=uuid.UUID(attempt_id),
            stream_id=stream_uuid,
            epoch=epoch_uuid,
            final_sample=32000,
            last_sequence=1,
            scan_sample=32000,
            scan_complete=True,
            contract={
                "type": "begin",
                "id": f"{attempt_id}/begin-1",
                "meeting_id": rec_id,
                "attempt_id": attempt_id,
                "stream_id": str(stream_uuid),
                "epoch": str(epoch_uuid),
                "provider_source_id": source_id,
                "source_kind": "speaker",
                "speaker_id": None,
                "attribution_unknown": True,
                "sample_rate": 16000,
                "channels": 1,
                "format": "s16le",
                "session_utc_origin": origin_iso,
                "session_monotonic_origin_ms": 100.0,
                "monotonic_origin_ms": 100.0,
            },
        )
        db.add(stream_row)
        db.flush()
        db.add(
            AudioControl(
                id=f"{attempt_id}/bind-1",
                stream_id=stream_row.id,
                kind="bind",
                sequence=None,
                start_sample=8000,
                contract={
                    "type": "bind",
                    "id": f"{attempt_id}/bind-1",
                    "stream_id": str(stream_uuid),
                    "epoch": str(epoch_uuid),
                    "start_sample": 8000,
                    "provider_source_id": source_id,
                    "source_kind": "speaker",
                    "speaker_id": "devices/alice-1",
                    "participant_id": "devices/alice-1",
                    "participant_name": "Alice Visual",
                    "attribution_unknown": False,
                },
            )
        )
        job1 = AsrJob(
            id=f"{attempt_id}-job-1",
            stream_id=stream_row.id,
            start_sample=0,
            end_sample=8000,
            core_start=0,
            core_end=8000,
            binding={
                "provider_source_id": source_id,
                "source_kind": "speaker",
                "speaker_id": None,
                "attribution_unknown": True,
            },
            status="completed",
        )
        job2 = AsrJob(
            id=f"{attempt_id}-job-2",
            stream_id=stream_row.id,
            start_sample=8000,
            end_sample=32000,
            core_start=8000,
            core_end=32000,
            binding={
                "provider_source_id": source_id,
                "source_kind": "speaker",
                "speaker_id": "devices/alice-1",
                "participant_id": "devices/alice-1",
                "participant_name": "Alice Visual",
                "attribution_unknown": False,
            },
            status="completed",
        )
        db.add_all([job1, job2])
        db.flush()
        db.add_all(
            [
                TranscriptSegment(
                    id=job1.id,
                    result={
                        "id": job1.id,
                        "stream_id": str(stream_uuid),
                        "epoch": str(epoch_uuid),
                        "provider_source_id": source_id,
                        "source_kind": "speaker",
                        "speaker_id": None,
                        "attribution_unknown": True,
                        "session_utc_origin": origin_iso,
                        "start": 0.0,
                        "end": 0.5,
                        "text": "Hallo zusammen",
                        "words": [{"word": "Hallo", "start": 0.0, "end": 0.25}],
                    },
                ),
                TranscriptSegment(
                    id=job2.id,
                    result={
                        "id": job2.id,
                        "stream_id": str(stream_uuid),
                        "epoch": str(epoch_uuid),
                        "provider_source_id": source_id,
                        "source_kind": "speaker",
                        "speaker_id": "devices/alice-1",
                        "participant_id": "devices/alice-1",
                        "participant_name": "Alice Visual",
                        "attribution_unknown": False,
                        "session_utc_origin": origin_iso,
                        "start": 0.5,
                        "end": 2.0,
                        "text": "hier spricht Alice.",
                        "words": [{"word": "Alice.", "start": 1.0, "end": 2.0}],
                    },
                ),
            ]
        )
        db.commit()

    status_res = client.post(
        f"/v1/attempts/{attempt_id}/status",
        headers=owner,
        json={
            "participation": "capturing",
            "streams": 1,
            "audio_samples": 32000,
            "active_audio_samples": 24000,
            "receiver_sources": [
                {
                    "provider_source_id": source_id,
                    "source_kind": "speaker",
                    "capture_path": "rtc_receiver",
                    "track_id": "track-alice",
                    "csi": 5551,
                    "signaled_participant_id": "devices/alice-1",
                    "participant_name": "Alice Visual",
                    "ssrc": [{"source": 5551, "timestamp": 1.0, "rtp_timestamp": 160}],
                    "csrc": [],
                }
            ],
            "participant_sources": {
                "available": True,
                "total": 1,
                "truncated": False,
                "dom_participants": 1,
                "sources": [
                    {
                        "participant_id": "devices/alice-1",
                        "participant_name": "Alice Visual",
                        "audio_csis": [5551],
                        "share_audio_csis": [],
                    }
                ],
            },
            "data_channels": [
                {
                    "label": "http:fetch",
                    "ready_state": "open",
                    "text_frames": 2,
                    "binary_frames": 0,
                    "json_frames": 2,
                    "json_keys": ["participants"],
                    "wire_formats": ["utf8", "json"],
                }
            ],
        },
    )
    assert status_res.status_code == 200
    assert status_res.json()["live_transcript"] == [
        {
            "speaker": "Alice Visual",
            "text": "Hallo zusammen hier spricht Alice.",
            "start": 0.0,
        }
    ]

    detail = client.get(f"/v1/recordings/{rec_id}", headers=API).json()
    assert detail["live_status"]["bound_named_receivers"] == 1
    assert detail["live_status"]["named_participants"] == 1
    assert detail["live_status"]["dom_participants"] == 1

    transcript = client.get(f"/v1/recordings/{rec_id}/transcript", headers=API).json()
    assert len(transcript["segments"]) == 2
    assert transcript["segments"][0]["attribution_unknown"] is False
    assert transcript["segments"][0]["participant_id"] == "devices/alice-1"
    assert transcript["segments"][0]["participant_name"] == "Alice Visual"
    assert transcript["segments"][0]["speaker_label"] == "Alice Visual"
    assert transcript["segments"][1]["speaker_label"] == "Alice Visual"
    assert transcript["sources_summary"][0]["participant_name"] == "Alice Visual"
    assert transcript["sources_summary"][0]["signaled_participant_id"] == "devices/alice-1"

    # Unattributed stream segments must NOT leak onto live_transcript before bind arrives
    with Session(database) as db:
        unbound_stream = AudioStream(
            attempt_id=uuid.UUID(attempt_id),
            stream_id=uuid.uuid4(),
            epoch=uuid.uuid4(),
            final_sample=8000,
            last_sequence=0,
            scan_sample=8000,
            scan_complete=True,
            contract={
                "type": "begin",
                "id": f"{attempt_id}/begin-unbound",
                "meeting_id": rec_id,
                "attempt_id": attempt_id,
                "stream_id": str(uuid.uuid4()),
                "epoch": str(uuid.uuid4()),
                "provider_source_id": f"google_meet:{rec_id}:receiver:2",
                "source_kind": "speaker",
                "speaker_id": None,
                "attribution_unknown": True,
                "sample_rate": 16000,
                "channels": 1,
                "format": "s16le",
                "session_utc_origin": origin_iso,
                "session_monotonic_origin_ms": 100.0,
                "monotonic_origin_ms": 100.0,
            },
        )
        db.add(unbound_stream)
        db.flush()
        unbound_job = AsrJob(
            id=f"{attempt_id}-job-unbound",
            stream_id=unbound_stream.id,
            start_sample=0,
            end_sample=8000,
            core_start=0,
            core_end=8000,
            binding={
                "provider_source_id": f"google_meet:{rec_id}:receiver:2",
                "source_kind": "speaker",
                "speaker_id": None,
                "attribution_unknown": True,
            },
            status="completed",
        )
        db.add(unbound_job)
        db.flush()
        db.add(
            TranscriptSegment(
                id=unbound_job.id,
                result={
                    "id": unbound_job.id,
                    "stream_id": str(unbound_stream.stream_id),
                    "epoch": str(unbound_stream.epoch),
                    "provider_source_id": f"google_meet:{rec_id}:receiver:2",
                    "source_kind": "speaker",
                    "speaker_id": None,
                    "attribution_unknown": True,
                    "session_utc_origin": origin_iso,
                    "start": 3.0,
                    "end": 4.0,
                    "text": "Geheimer noch ungebundener Satz.",
                    "words": [{"word": "Geheimer", "start": 3.0, "end": 4.0}],
                },
            )
        )
        db.commit()
    status_after_unbound = client.post(
        f"/v1/attempts/{attempt_id}/status",
        headers=owner,
        json={"participation": "capturing", "streams": 2, "audio_samples": 40000},
    )
    assert status_after_unbound.status_code == 200
    assert status_after_unbound.json()["live_transcript"] == [
        {
            "speaker": "Alice Visual",
            "text": "Hallo zusammen hier spricht Alice.",
            "start": 0.0,
        }
    ]
    lobby_status = client.post(
        f"/v1/attempts/{attempt_id}/status",
        headers=owner,
        json={"participation": "waiting_admission", "streams": 0, "audio_samples": 0},
    )
    assert lobby_status.json()["live_transcript"] == []

    # Late-joining speaker stream with start_sample=0 must still appear in live_transcript
    # even after an earlier stream has >48 segments + empty noise segments.
    late_origin_iso = (datetime.fromisoformat(origin_iso) + timedelta(seconds=120)).isoformat()
    with Session(database) as db:
        early_stream = db.scalar(
            select(AudioStream).where(
                AudioStream.attempt_id == uuid.UUID(attempt_id),
                AudioStream.stream_id == stream_uuid,
            )
        )
        assert early_stream is not None
        for idx in range(52):
            s_start = 48000 + idx * 8000
            s_end = s_start + 8000
            job_extra = AsrJob(
                id=f"{attempt_id}-early-{idx}",
                stream_id=early_stream.id,
                start_sample=s_start,
                end_sample=s_end,
                core_start=s_start,
                core_end=s_end,
                binding={
                    "provider_source_id": source_id,
                    "source_kind": "speaker",
                    "speaker_id": "devices/alice-1",
                    "participant_id": "devices/alice-1",
                    "participant_name": "Alice Visual",
                    "attribution_unknown": False,
                },
                status="completed",
            )
            db.add(job_extra)
            db.flush()
            seg_sec = 6.0 + idx * 0.6
            is_noise = idx >= 44
            db.add(
                TranscriptSegment(
                    id=job_extra.id,
                    result={
                        "id": job_extra.id,
                        "stream_id": str(early_stream.stream_id),
                        "epoch": str(early_stream.epoch),
                        "provider_source_id": source_id,
                        "source_kind": "speaker",
                        "speaker_id": "devices/alice-1",
                        "participant_id": "devices/alice-1",
                        "participant_name": "Alice Visual",
                        "attribution_unknown": False,
                        "session_utc_origin": origin_iso,
                        "start": seg_sec,
                        "end": seg_sec + 0.4,
                        "text": "" if is_noise else f"Beitrag Nummer {idx}.",
                        "words": []
                        if is_noise
                        else [{"word": "Beitrag", "start": seg_sec, "end": seg_sec + 0.4}],
                    },
                )
            )
        late_stream_uuid = uuid.uuid4()
        late_epoch_uuid = uuid.uuid4()
        late_stream = AudioStream(
            attempt_id=uuid.UUID(attempt_id),
            stream_id=late_stream_uuid,
            epoch=late_epoch_uuid,
            final_sample=16000,
            last_sequence=0,
            scan_sample=16000,
            scan_complete=True,
            contract={
                "type": "begin",
                "id": f"{attempt_id}/begin-late-bob",
                "meeting_id": rec_id,
                "attempt_id": attempt_id,
                "stream_id": str(late_stream_uuid),
                "epoch": str(late_epoch_uuid),
                "provider_source_id": f"google_meet:{rec_id}:receiver:3",
                "source_kind": "speaker",
                "speaker_id": "devices/bob-late",
                "participant_id": "devices/bob-late",
                "participant_name": "Bob Latejoin",
                "attribution_unknown": False,
                "sample_rate": 16000,
                "channels": 1,
                "format": "s16le",
                "session_utc_origin": late_origin_iso,
                "session_monotonic_origin_ms": 100.0,
                "monotonic_origin_ms": 100.0,
            },
        )
        db.add(late_stream)
        db.flush()
        late_job = AsrJob(
            id=f"{attempt_id}-job-late-bob",
            stream_id=late_stream.id,
            start_sample=0,
            end_sample=16000,
            core_start=0,
            core_end=16000,
            binding={
                "provider_source_id": f"google_meet:{rec_id}:receiver:3",
                "source_kind": "speaker",
                "speaker_id": "devices/bob-late",
                "participant_id": "devices/bob-late",
                "participant_name": "Bob Latejoin",
                "attribution_unknown": False,
            },
            status="completed",
        )
        db.add(late_job)
        db.flush()
        db.add(
            TranscriptSegment(
                id=late_job.id,
                result={
                    "id": late_job.id,
                    "stream_id": str(late_stream_uuid),
                    "epoch": str(late_epoch_uuid),
                    "provider_source_id": f"google_meet:{rec_id}:receiver:3",
                    "source_kind": "speaker",
                    "speaker_id": "devices/bob-late",
                    "participant_id": "devices/bob-late",
                    "participant_name": "Bob Latejoin",
                    "attribution_unknown": False,
                    "session_utc_origin": late_origin_iso,
                    "start": 1.0,
                    "end": 2.0,
                    "text": "Ich bin gerade erst dazugekommen.",
                    "words": [{"word": "Ich", "start": 1.0, "end": 2.0}],
                },
            )
        )
        db.commit()
    late_status = client.post(
        f"/v1/attempts/{attempt_id}/status",
        headers=owner,
        json={"participation": "capturing", "streams": 3, "audio_samples": 120000},
    )
    assert late_status.status_code == 200
    late_turns = late_status.json()["live_transcript"]
    assert len(late_turns) >= 2
    assert late_turns[-1] == {
        "speaker": "Bob Latejoin",
        "text": "Ich bin gerade erst dazugekommen.",
        "start": 121.0,
    }


def test_persona_workflows_rejoin_desc_filters_reader_token_and_metrics(client, database):
    from wortlaut.exports import export_reader_token

    now = datetime.now(UTC)
    first = create(
        client,
        key="persona-1",
        body={
            "provider": "teams",
            "meeting_url": "https://teams.microsoft.com/meet/111111111?p=one",
            "title": "Kunden-Kickoff Alpha",
            "starts_at": (now - timedelta(minutes=10)).isoformat(),
            "ends_at": (now + timedelta(minutes=20)).isoformat(),
        },
    )
    second = create(
        client,
        key="persona-2",
        body={
            "provider": "google_meet",
            "meeting_url": "https://meet.google.com/abc-defg-hij",
            "title": "Architektur Review Beta",
            "starts_at": now.isoformat(),
            "ends_at": (now + timedelta(minutes=30)).isoformat(),
        },
    )

    desc_list = client.get("/v1/recordings?order=desc", headers=API).json()["items"]
    assert [item["id"] for item in desc_list[:2]] == [second, first]

    filtered = client.get("/v1/recordings?q=Architektur", headers=API).json()["items"]
    assert [item["id"] for item in filtered] == [second]

    multi_part = client.get("/v1/recordings?participation=scheduled,capturing", headers=API).json()[
        "items"
    ]
    assert {item["id"] for item in multi_part} >= {first, second}

    attempt, creds = prepare(client, first)
    client.post(f"/v1/attempts/{attempt}/claim", headers=creds, json={"worker_id": "w1"})
    client.post(
        f"/v1/attempts/{attempt}/status",
        headers={**creds, "X-Worker-ID": "w1"},
        json={"participation": "ended", "reason": "lobby_timeout"},
    )
    ended_state = client.get(f"/v1/recordings/{first}", headers=API).json()
    assert ended_state["participation"] == "ended"
    assert ended_state["participation_reason"] == "lobby_timeout"

    rejoined = client.post(f"/v1/recordings/{first}/rejoin", headers=API)
    assert rejoined.status_code == 200
    assert rejoined.json()["participation"] == "scheduled"
    assert rejoined.json()["participation_reason"] is None
    assert rejoined.json()["active_attempt_id"] is None

    attempt2, _ = prepare(client, first)
    assert attempt2 != attempt

    with Session(database) as db:
        rec_row = db.get(Recording, uuid.UUID(second))
        rec_row.processing = "completed"
        rec_row.processing_finished_at = now
        rec_row.export_reader_nonce = uuid.uuid4()
        db.commit()
        reader_tok = export_reader_token(rec_row)

    trans_res = client.get(
        f"/v1/recordings/{second}/transcript",
        headers={"Authorization": f"Bearer {reader_tok}"},
    )
    assert trans_res.status_code == 200

    rec_reader_res = client.get(
        f"/v1/recordings/{second}",
        headers={"Authorization": f"Bearer {reader_tok}"},
    )
    assert rec_reader_res.status_code == 200
    assert rec_reader_res.json()["title"] == "Architektur Review Beta"
    assert all("job_name" not in a for a in rec_reader_res.json().get("attempts", []))

    metrics_res = client.get("/metrics", headers=API)
    assert metrics_res.status_code == 200
    assert "wortlaut_recordings_total" in metrics_res.text
    assert "wortlaut_active_attempts 1" in metrics_res.text


def test_oidc_dex_pkce_exchange_and_per_user_isolation(client, database, monkeypatch):
    import base64
    import json
    import time

    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    import wortlaut.oidc as oidc_mod
    from wortlaut.settings import get_settings

    monkeypatch.setenv("WORTLAUT_OIDC_ISSUER", "https://id.example.org")
    monkeypatch.setenv("WORTLAUT_OIDC_ALLOWED_DOMAINS", '["acme.example.org"]')
    monkeypatch.setenv("WORTLAUT_OIDC_ADMIN_EMAILS", '["admin@acme.example.org"]')
    get_settings.cache_clear()

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pub_numbers = private_key.public_key().public_numbers()

    def _int_b64(val: int) -> str:
        length = (val.bit_length() + 7) // 8
        return base64.urlsafe_b64encode(val.to_bytes(length, "big")).rstrip(b"=").decode("ascii")

    jwks = [
        {
            "kty": "RSA",
            "kid": "test-dex-key-1",
            "alg": "RS256",
            "use": "sig",
            "n": _int_b64(pub_numbers.n),
            "e": _int_b64(pub_numbers.e),
        }
    ]
    monkeypatch.setattr(
        oidc_mod, "fetch_provider_jwks", lambda _provider, *, force_refresh=False: jwks
    )

    def _make_id_token(sub: str, email: str, name: str, nonce: str = "n1") -> str:
        header = {"alg": "RS256", "typ": "JWT", "kid": "test-dex-key-1"}
        now_ts = int(time.time())
        payload = {
            "iss": "https://id.example.org",
            "sub": sub,
            "aud": "wortlaut",
            "exp": now_ts + 3600,
            "iat": now_ts,
            "nonce": nonce,
            "email": email,
            "email_verified": True,
            "name": name,
        }
        h_b64 = (
            base64.urlsafe_b64encode(json.dumps(header).encode("utf-8"))
            .rstrip(b"=")
            .decode("ascii")
        )
        p_b64 = (
            base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8"))
            .rstrip(b"=")
            .decode("ascii")
        )
        signing_input = f"{h_b64}.{p_b64}".encode("ascii")
        sig = private_key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
        s_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")
        return f"{h_b64}.{p_b64}.{s_b64}"

    next_id_token = {"value": ""}

    class _FakeResp:
        status_code = 200

        def json(self):
            return {"id_token": next_id_token["value"], "token_type": "bearer"}

    monkeypatch.setattr(oidc_mod.httpx, "post", lambda *a, **kw: _FakeResp())

    next_id_token["value"] = _make_id_token(
        "sub-mara", "mara.lindner@acme.example.org", "Mara Lindner", "nonce-mara"
    )
    ex_mara = client.post(
        "/v1/auth/oidc/exchange",
        json={
            "code": "code-mara",
            "code_verifier": "v" * 44,
            "redirect_uri": "http://127.0.0.1:34601/auth/callback",
            "nonce": "nonce-mara",
        },
    )
    assert ex_mara.status_code == 200
    mara_token = ex_mara.json()["token"]
    assert mara_token.startswith("wortlaut-user-")
    assert ex_mara.json()["user"]["email"] == "mara.lindner@acme.example.org"
    assert ex_mara.json()["user"]["is_admin"] is False
    mara_headers = {"Authorization": f"Bearer {mara_token}"}

    me_mara = client.get("/v1/auth/me", headers=mara_headers)
    assert me_mara.status_code == 200
    assert me_mara.json()["email"] == "mara.lindner@acme.example.org"

    next_id_token["value"] = _make_id_token(
        "sub-thomas", "thomas.berg@acme.example.org", "Thomas Berg", "nonce-thomas"
    )
    thomas_token = client.post(
        "/v1/auth/oidc/exchange",
        json={
            "code": "code-thomas",
            "code_verifier": "v" * 44,
            "redirect_uri": "http://127.0.0.1:34601/auth/callback",
            "nonce": "nonce-thomas",
        },
    ).json()["token"]
    thomas_headers = {"Authorization": f"Bearer {thomas_token}"}

    next_id_token["value"] = _make_id_token(
        "sub-admin",
        "admin@acme.example.org",
        "Platform Admin",
        "nonce-admin",
    )
    ex_admin = client.post(
        "/v1/auth/oidc/exchange",
        json={
            "code": "code-admin",
            "code_verifier": "v" * 44,
            "redirect_uri": "http://127.0.0.1:34601/auth/callback",
            "nonce": "nonce-admin",
        },
    )
    assert ex_admin.status_code == 200
    assert ex_admin.json()["user"]["is_admin"] is True
    admin_headers = {"Authorization": f"Bearer {ex_admin.json()['token']}"}

    now = datetime.now(UTC)
    rec_mara = client.post(
        "/v1/recordings",
        headers={**mara_headers, "Idempotency-Key": "oidc-mara-1"},
        json={
            "provider": "google_meet",
            "meeting_url": "https://meet.google.com/abc-defg-hij",
            "title": "Mara Sprint Sync",
            "starts_at": now.isoformat(),
            "ends_at": (now + timedelta(minutes=30)).isoformat(),
        },
    )
    assert rec_mara.status_code == 200
    rec_mara_id = rec_mara.json()["id"]
    assert rec_mara.json()["owner_email"] == "mara.lindner@acme.example.org"

    rec_thomas = client.post(
        "/v1/recordings",
        headers={**thomas_headers, "Idempotency-Key": "oidc-thomas-1"},
        json={
            "provider": "teams",
            "meeting_url": "https://teams.microsoft.com/meet/222222222?p=two",
            "title": "Thomas Kunden-Call",
            "starts_at": now.isoformat(),
            "ends_at": (now + timedelta(minutes=30)).isoformat(),
        },
    )
    assert rec_thomas.status_code == 200
    rec_thomas_id = rec_thomas.json()["id"]

    mara_list_ids = {
        r["id"] for r in client.get("/v1/recordings", headers=mara_headers).json()["items"]
    }
    assert rec_mara_id in mara_list_ids
    assert rec_thomas_id not in mara_list_ids

    assert client.get(f"/v1/recordings/{rec_thomas_id}", headers=mara_headers).status_code == 404
    assert (
        client.post(f"/v1/recordings/{rec_thomas_id}/cancel", headers=mara_headers).status_code
        == 404
    )

    admin_list_ids = {
        r["id"] for r in client.get("/v1/recordings", headers=admin_headers).json()["items"]
    }
    assert {rec_mara_id, rec_thomas_id} <= admin_list_ids
    assert client.get(f"/v1/recordings/{rec_thomas_id}", headers=admin_headers).status_code == 200

    privacy = client.get("/privacy")
    assert privacy.status_code == 200
    assert "Datenschutz- &amp; Transparenzhinweis" in privacy.text
    assert "Keine Stimmprofile" in privacy.text
    privacy_en = client.get("/privacy?lang=en")
    assert privacy_en.status_code == 200
    assert "Privacy &amp; Transparency Notice" in privacy_en.text
    assert "No Voiceprints" in privacy_en.text

    from wortlaut.settings import get_settings

    monkeypatch.setenv("WORTLAUT_ENABLE_GOOGLE_MEET", "true")
    get_settings.cache_clear()
    attempt_id, attempt_headers = prepare(client, rec_mara_id)
    assert (
        client.post(
            f"/v1/attempts/{attempt_id}/claim",
            headers=attempt_headers,
            json={"worker_id": "owner-mara"},
        ).status_code
        == 200
    )
    boot = client.get(
        f"/v1/attempts/{attempt_id}/bootstrap",
        headers={**attempt_headers, "X-Worker-ID": "owner-mara"},
    )
    assert boot.status_code == 200
    boot_data = boot.json()
    assert boot_data["invited_by"] == "mara.lindner@acme.example.org"
    assert boot_data["invited_by_name"] == "Mara Lindner"
    assert boot_data["default_locale"] == "de"
    assert boot_data["meet"]["display_name"] == "wortlaut (Mara Lindner)"
    assert "mara.lindner@acme.example.org" in boot_data["chat_intro"]
    assert "wortlaut-read-" not in boot_data["chat_intro"]
    assert "/ui#view=meetings" not in boot_data["chat_intro"]
    assert "opt out" in boot_data["chat_intro"]
    assert "/privacy" in boot_data["chat_intro"]
    opt_status = client.post(
        f"/v1/attempts/{attempt_id}/status",
        headers={**attempt_headers, "X-Worker-ID": "owner-mara"},
        json={
            "participation": "capturing",
            "streams": 1,
            "audio_samples": 1600,
            "active_audio_samples": 1600,
            "participant_sources": {
                "available": True,
                "total": 1,
                "truncated": False,
                "opted_out": ["spaces/demo/devices/99", "Bob Widerspruch"],
                "sources": [
                    {
                        "participant_id": "spaces/demo/devices/99",
                        "participant_name": "Bob Widerspruch",
                        "audio_csis": [99],
                        "share_audio_csis": [],
                    }
                ],
            },
        },
    )
    assert opt_status.status_code == 200
    mara_tx = client.get(f"/v1/recordings/{rec_mara_id}/transcript", headers=mara_headers).json()
    assert mara_tx["opted_out_speakers"] == ["spaces/demo/devices/99", "Bob Widerspruch"]

    assert client.delete(f"/v1/recordings/{rec_thomas_id}", headers=mara_headers).status_code == 404
    del_res = client.delete(f"/v1/recordings/{rec_thomas_id}", headers=thomas_headers)
    assert del_res.status_code == 200
    assert del_res.json() == {"deleted": True, "id": rec_thomas_id}
    assert client.get(f"/v1/recordings/{rec_thomas_id}", headers=thomas_headers).status_code == 404

    monkeypatch.setenv("WORTLAUT_GOOGLE_CALENDAR_CLIENT_ID", "gcal-client-id")
    monkeypatch.setenv("WORTLAUT_GOOGLE_CALENDAR_CLIENT_SECRET", "gcal-secret")
    monkeypatch.setenv("WORTLAUT_MICROSOFT_CALENDAR_CLIENT_ID", "m365-client-id")
    monkeypatch.setenv("WORTLAUT_MICROSOFT_CALENDAR_CLIENT_SECRET", "m365-secret")
    get_settings.cache_clear()

    import wortlaut.calendar_oauth as cal_oauth_mod

    gcal_start = (now + timedelta(hours=1)).isoformat()
    gcal_end = (now + timedelta(hours=2)).isoformat()
    m365_start = (now + timedelta(hours=3)).isoformat()
    m365_end = (now + timedelta(hours=4)).isoformat()

    class _FakeCalTokenResp:
        def __init__(self, email: str):
            self.status_code = 200
            self._email = email

        def json(self):
            return {
                "access_token": f"access-{self._email}",
                "refresh_token": f"refresh-{self._email}",
                "expires_in": 3600,
                "id_token": _make_id_token("sub-cal", self._email, "Cal User"),
            }

    monkeypatch.setattr(
        cal_oauth_mod.httpx,
        "post",
        lambda url, **kw: _FakeCalTokenResp(
            "mara.lindner@acme.example.org"
            if (urlsplit(url).hostname or "").endswith(".googleapis.com")
            else "thomas.berg@acme.example.org"
        ),
    )

    class _FakeCalGetResp:
        def __init__(self, payload: dict):
            self.status_code = 200
            self._payload = payload

        def json(self):
            return self._payload

    def _fake_cal_get(url, **kw):
        if (urlsplit(url).hostname or "").endswith(".googleapis.com"):
            return _FakeCalGetResp(
                {
                    "items": [
                        {
                            "id": "gcal-own-1",
                            "status": "confirmed",
                            "summary": "Interner Sprint Planning",
                            "organizer": {"email": "mara.lindner@acme.example.org", "self": True},
                            "attendees": [
                                {
                                    "email": "mara.lindner@acme.example.org",
                                    "self": True,
                                    "responseStatus": "accepted",
                                },
                                {
                                    "email": "kollege@acme.example.org",
                                    "responseStatus": "accepted",
                                },
                            ],
                            "start": {"dateTime": gcal_start},
                            "end": {"dateTime": gcal_end},
                            "hangoutLink": "https://meet.google.com/own-meet-xyz",
                        },
                        {
                            "id": "gcal-solo-blocker",
                            "status": "confirmed",
                            "summary": "Fokuszeit ohne Teilnehmer",
                            "organizer": {"email": "mara.lindner@acme.example.org", "self": True},
                            "start": {"dateTime": gcal_start},
                            "end": {"dateTime": gcal_end},
                            "hangoutLink": "https://meet.google.com/sol-blck-xyz",
                        },
                        {
                            "id": "gcal-unconfirmed-3",
                            "status": "confirmed",
                            "summary": "Latein Nachhilfe",
                            "organizer": {"email": "mara.lindner@acme.example.org", "self": True},
                            "attendees": [
                                {
                                    "email": "mara.lindner@acme.example.org",
                                    "self": True,
                                    "responseStatus": "accepted",
                                },
                                {
                                    "email": "schueler@outlook.example",
                                    "responseStatus": "needsAction",
                                },
                            ],
                            "start": {"dateTime": gcal_start},
                            "end": {"dateTime": gcal_end},
                            "hangoutLink": "https://meet.google.com/lat-nach-xyz",
                        },
                        {
                            "id": "gcal-ext-2",
                            "status": "confirmed",
                            "summary": "Kunden-Workshop ACME",
                            "organizer": {"email": "kunde@acme-corp.example", "self": False},
                            "start": {"dateTime": gcal_start},
                            "end": {"dateTime": gcal_end},
                            "hangoutLink": "https://meet.google.com/ext-cust-abc",
                        },
                    ]
                }
            )
        return _FakeCalGetResp(
            {
                "value": [
                    {
                        "id": "m365-ext-1",
                        "subject": "Enterprise Pitch Microsoft Teams",
                        "isCancelled": False,
                        "isOrganizer": False,
                        "organizer": {
                            "emailAddress": {"address": "procurement@enterprise.example"}
                        },
                        "start": {"dateTime": m365_start, "timeZone": "UTC"},
                        "end": {"dateTime": m365_end, "timeZone": "UTC"},
                        "onlineMeeting": {
                            "joinUrl": "https://teams.microsoft.com/meet/999888777?p=ext"
                        },
                    }
                ]
            }
        )

    monkeypatch.setattr(cal_oauth_mod.httpx, "get", _fake_cal_get)

    gcal_ex = client.post(
        "/v1/calendar/oauth/exchange",
        headers=mara_headers,
        json={
            "provider": "google",
            "code": "gcal-auth-code",
            "code_verifier": "g" * 44,
            "redirect_uri": "https://wortlaut.example.org/auth/callback",
        },
    )
    assert gcal_ex.status_code == 200, gcal_ex.text
    gcal_data = gcal_ex.json()
    assert gcal_data["connection"]["provider"] == "google"
    assert gcal_data["connection"]["account_email"] == "mara.lindner@acme.example.org"
    events_by_ext = {e["external_event_id"]: e for e in gcal_data["synced_events"]}
    assert set(events_by_ext) == {"gcal-own-1", "gcal-unconfirmed-3", "gcal-ext-2"}

    own_ev = events_by_ext["gcal-own-1"]
    assert own_ev["is_self_organized"] is True
    assert own_ev["auto_record"] is True
    assert own_ev["recording_id"] is not None

    from wortlaut.oidc import issue_user_session_token

    kollege_token, _ = issue_user_session_token(
        sub="sub-kollege",
        email="kollege@acme.example.org",
        name="Kollege Beispiel",
        exp=int(time.time()) + 3600,
    )
    kollege_headers = {"Authorization": f"Bearer {kollege_token}"}
    kollege_list = client.get("/v1/recordings", headers=kollege_headers).json()["items"]
    assert own_ev["recording_id"] in {r["id"] for r in kollege_list}
    assert (
        client.get(f"/v1/recordings/{own_ev['recording_id']}", headers=kollege_headers).status_code
        == 200
    )

    # A second colleague syncing the same Google Calendar meeting must reuse the canonical recording
    monkeypatch.setattr(
        cal_oauth_mod.httpx,
        "post",
        lambda url, **kw: _FakeCalTokenResp("kollege@acme.example.org"),
    )
    kollege_ex = client.post(
        "/v1/calendar/oauth/exchange",
        headers=kollege_headers,
        json={
            "provider": "google",
            "code": "gcal-kollege-code",
            "code_verifier": "k" * 44,
            "redirect_uri": "https://wortlaut.example.org/auth/callback",
        },
    )
    assert kollege_ex.status_code == 200, kollege_ex.text
    kollege_events = {e["external_event_id"]: e for e in kollege_ex.json()["synced_events"]}
    kollege_toggle = client.post(
        f"/v1/calendar/oauth/events/{kollege_events['gcal-own-1']['id']}/toggle",
        headers=kollege_headers,
        json={"enabled": True},
    )
    assert kollege_toggle.status_code == 200
    assert kollege_toggle.json()["recording_id"] == own_ev["recording_id"]
    client.post(
        f"/v1/calendar/oauth/events/{kollege_events['gcal-own-1']['id']}/toggle",
        headers=kollege_headers,
        json={"enabled": False},
    )
    monkeypatch.setattr(
        cal_oauth_mod.httpx,
        "post",
        lambda url, **kw: _FakeCalTokenResp(
            "mara.lindner@acme.example.org"
            if (urlsplit(url).hostname or "").endswith(".googleapis.com")
            else "thomas.berg@acme.example.org"
        ),
    )

    unconf_ev = events_by_ext["gcal-unconfirmed-3"]
    assert unconf_ev["is_self_organized"] is True
    assert unconf_ev["auto_record"] is False
    assert unconf_ev["recording_id"] is None

    ext_ev = events_by_ext["gcal-ext-2"]
    assert ext_ev["is_self_organized"] is False
    assert ext_ev["auto_record"] is False
    assert ext_ev["recording_id"] is None

    toggle_on = client.post(
        f"/v1/calendar/oauth/events/{ext_ev['id']}/toggle",
        headers=mara_headers,
        json={"enabled": True},
    )
    assert toggle_on.status_code == 200
    assert toggle_on.json()["auto_record"] is True
    assert toggle_on.json()["user_override"] is True
    ext_rec_id = toggle_on.json()["recording_id"]
    assert ext_rec_id is not None

    cancel_ext = client.post(f"/v1/recordings/{ext_rec_id}/cancel", headers=mara_headers)
    assert cancel_ext.status_code == 200
    resync = client.post(
        f"/v1/calendar/oauth/connections/{gcal_data['connection']['id']}/sync",
        headers=mara_headers,
    )
    assert resync.status_code == 200
    resync_by_ext = {e["external_event_id"]: e for e in resync.json()["synced_events"]}
    assert resync_by_ext["gcal-ext-2"]["auto_record"] is False
    assert resync_by_ext["gcal-ext-2"]["user_override"] is False
    assert resync_by_ext["gcal-ext-2"]["recording_id"] is None

    toggle_off = client.post(
        f"/v1/calendar/oauth/events/{own_ev['id']}/toggle",
        headers=mara_headers,
        json={"enabled": False},
    )
    assert toggle_off.status_code == 200
    assert toggle_off.json()["auto_record"] is False
    assert toggle_off.json()["user_override"] is False
    assert toggle_off.json()["recording_id"] is None

    m365_ex = client.post(
        "/v1/calendar/oauth/exchange",
        headers=thomas_headers,
        json={
            "provider": "microsoft",
            "code": "m365-auth-code",
            "code_verifier": "m" * 44,
            "redirect_uri": "https://wortlaut.example.org/auth/callback",
        },
    )
    assert m365_ex.status_code == 200, m365_ex.text
    m365_ev = m365_ex.json()["synced_events"][0]
    assert m365_ev["calendar_provider"] == "microsoft"
    assert m365_ev["meeting_provider"] == "teams"
    assert m365_ev["is_self_organized"] is False
    assert m365_ev["auto_record"] is False

    cal_mara = client.get("/v1/calendar", headers=mara_headers).json()
    assert len(cal_mara["connections"]) == 1
    assert {e["external_event_id"] for e in cal_mara["synced_events"]} == {
        "gcal-own-1",
        "gcal-unconfirmed-3",
        "gcal-ext-2",
    }
    # Admin user's personal calendar view must not leak other users' OAuth calendar connections
    cal_admin = client.get("/v1/calendar", headers=admin_headers).json()
    assert cal_admin["connections"] == []
    assert cal_admin["synced_events"] == []

    disc = client.delete(
        f"/v1/calendar/oauth/connections/{gcal_data['connection']['id']}",
        headers=mara_headers,
    )
    assert disc.status_code == 200
    assert client.get("/v1/calendar", headers=mara_headers).json()["connections"] == []


def test_calendar_protocol_block_injection_and_writeback(monkeypatch):
    from wortlaut.calendar_oauth import (
        HTML_MARKER_END,
        HTML_MARKER_START,
        PROTOCOL_MARKER_END,
        PROTOCOL_MARKER_START,
        _inject_protocol_block_html,
        _inject_protocol_block_plain,
    )

    url1 = "https://wortlaut.example.org/ui#view=meetings&id=111&token=wortlaut-read-111.abc"
    plain1 = _inject_protocol_block_plain("Agenda:\n- Punkt 1", url1)
    assert plain1.startswith("Agenda:\n- Punkt 1\n\n" + PROTOCOL_MARKER_START)
    assert url1 in plain1
    assert plain1.endswith(PROTOCOL_MARKER_END)

    # Idempotent update with summary replaces existing block instead of duplicating
    plain2 = _inject_protocol_block_plain(plain1, url1, "Kurzfassung des Termins.")
    assert plain2.count(PROTOCOL_MARKER_START) == 1
    assert "Zusammenfassung: Kurzfassung des Termins." in plain2
    assert "Agenda:\n- Punkt 1" in plain2

    html1 = _inject_protocol_block_html(
        "<html><body><p>Einwahl</p></body></html>", url1, "HTML-Kurzfassung"
    )
    assert html1.count(HTML_MARKER_START) == 1
    assert html1.index(HTML_MARKER_END) < html1.index("</body>")
    assert "HTML-Kurzfassung" in html1
    html2 = _inject_protocol_block_html(html1, url1, "Aktualisierte HTML-Kurzfassung")
    assert html2.count(HTML_MARKER_START) == 1
    assert "Aktualisierte HTML-Kurzfassung" in html2
    assert "HTML-Kurzfassung" not in html2.replace("Aktualisierte HTML-Kurzfassung", "")

    # Even if Google/Exchange strips HTML comments, re-injection remains idempotent
    stripped_comments = html2.replace(HTML_MARKER_START, "").replace(HTML_MARKER_END, "")
    html3 = _inject_protocol_block_html(stripped_comments, url1, "Dritte HTML-Fassung")
    assert html3.count("📝 wortlaut Wortprotokoll") == 1
    assert "Dritte HTML-Fassung" in html3
    assert "Aktualisierte HTML-Kurzfassung" not in html3


def test_in_call_pause_windows_end_to_end(client, database):
    from types import SimpleNamespace

    from wortlaut.app import build_chat_intro
    from wortlaut.asr import finalize_processing

    # 1. /privacy page documents "no" / "opt out" and #pause/#resume (without #lang) in DE and EN
    priv_de = client.get("/privacy?lang=de").text
    priv_en = client.get("/privacy?lang=en").text
    for page_html in (priv_de, priv_en):
        assert "opt out" in page_html
        assert any(tok in page_html for tok in ("„no“", "“no”", '"no"', "<code>no</code>"))
        assert "nein" not in page_html.lower()
        assert "#pause" in page_html
        assert "#resume" in page_html
        assert "#lang" not in page_html
        assert "#decision" not in page_html
        assert "#todo" not in page_html

    # 2. Worker status reports live audio activity, then paused=True & pause_windows -> exports
    t0 = datetime.now(UTC).replace(microsecond=0)
    recording = create(
        client,
        key="pause-windows-e2e",
        body={
            "meeting_url": "https://example.webex.com/meet/off-the-record",
            "starts_at": t0.isoformat(),
            "ends_at": (t0 + timedelta(minutes=30)).isoformat(),
            "title": "Architecture Review",
        },
    )
    attempt, headers = prepare(client, recording)
    client.post(f"/v1/attempts/{attempt}/claim", headers=headers, json={"worker_id": "owner"})
    owner = {**headers, "X-Worker-ID": "owner"}

    with Session(database) as db:
        rec_row = db.get(Recording, uuid.UUID(recording))
        assert rec_row is not None
        intro_de = build_chat_intro(
            "wortlaut",
            "alex.weber@acme.example.org",
            rec_row,
            SimpleNamespace(
                enable_chat_intro=True,
                api_url="https://wortlaut.example.org",
                privacy_url="",
                enable_keyframes=True,
                default_locale="de",
            ),
        )
        intro_en = build_chat_intro(
            "wortlaut",
            "alex.weber@acme.example.org",
            rec_row,
            SimpleNamespace(
                enable_chat_intro=True,
                api_url="https://wortlaut.example.org",
                privacy_url="",
                enable_keyframes=True,
                default_locale="en",
            ),
        )
    for intro in (intro_de, intro_en):
        assert intro is not None
        assert len(intro) < 500, f"Chat intro exceeds 500-char Meet limit ({len(intro)}): {intro}"
        assert '"no"' in intro
        assert "opt out" in intro
        assert "nein" not in intro.lower()
        assert "#pause" in intro
        assert "#resume" in intro
        assert "#lang" not in intro
        assert "#decision" not in intro
        assert "#todo" not in intro
        assert "wortlaut-read-" not in intro
        assert "/ui#view=meetings" not in intro
        assert "/privacy" in intro

    active_voice_status = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=owner,
        json={
            "participation": "capturing",
            "streams": 1,
            "audio_samples": 48000,
            "active_audio_samples": 32000,
            "receiver_sources": [
                {
                    "provider_source_id": "webex:slot:alice",
                    "source_kind": "speaker",
                    "capture_path": "rtc_receiver",
                    "track_id": "trk-alice",
                    "csi": 101,
                    "signaled_participant_id": "alice-1",
                    "participant_name": "Alice Old",
                    "source_state": "live",
                    "ssrc": [],
                    "csrc": [],
                    "rtp_stats": {
                        "packets_received": 120,
                        "bytes_received": 9600,
                        "packets_lost": 0,
                        "jitter_buffer_emitted_count": 32000,
                        "total_samples_received": 32000,
                        "concealed_samples": 0,
                        "silent_concealed_samples": 0,
                        "total_audio_energy": 0.12,
                        "audio_level": 0.42,
                        "last_packet_ms_ago": 20,
                        "codec": "audio/opus",
                    },
                }
            ],
            "participant_sources": {
                "available": True,
                "total": 2,
                "truncated": False,
                "sources": [
                    {
                        "participant_id": "alice-1",
                        "participant_name": "Alice Old",
                        "audio_csis": [101],
                        "share_audio_csis": [],
                    },
                    {
                        "participant_id": "bob-2",
                        "participant_name": "Bob Ops",
                        "audio_csis": [102],
                        "share_audio_csis": [],
                    },
                ],
            },
        },
    )
    assert active_voice_status.status_code == 200, active_voice_status.text
    detail_active = client.get(f"/v1/recordings/{recording}", headers=API).json()
    assert detail_active["live_status"]["speech_active"] is True
    assert detail_active["live_status"]["max_audio_level"] == 0.42
    assert detail_active["live_status"]["active_speakers"] == ["Alice Old"]

    paused_status = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=owner,
        json={
            "participation": "capturing",
            "streams": 1,
            "audio_samples": 80000,
            "active_audio_samples": 32000,
            "participant_sources": {
                "available": True,
                "total": 2,
                "truncated": False,
                "paused": True,
                "sources": [
                    {
                        "participant_id": "alice-1",
                        "participant_name": "Alice Old",
                        "audio_csis": [101],
                        "share_audio_csis": [],
                    },
                    {
                        "participant_id": "bob-2",
                        "participant_name": "Bob Ops",
                        "audio_csis": [102],
                        "share_audio_csis": [],
                    },
                ],
                "pause_windows": [
                    {
                        "started_at": (t0 + timedelta(seconds=30)).isoformat(),
                        "ended_at": None,
                        "by": "Alice Old",
                    }
                ],
            },
        },
    )
    assert paused_status.status_code == 200, paused_status.text
    assert "live_markers" not in paused_status.json()

    detail_paused = client.get(f"/v1/recordings/{recording}", headers=API).json()
    assert detail_paused["live_status"]["is_active"] is True
    assert detail_paused["live_status"]["paused"] is True
    assert detail_paused["live_status"]["speech_active"] is False

    # Resume recording and finish cleanly
    resumed_status = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=owner,
        json={
            "participation": "ended",
            "reason": "normal",
            "ended": True,
            "drained": True,
            "streams": 0,
            "audio_samples": 160000,
            "participant_sources": {
                "available": True,
                "total": 2,
                "truncated": False,
                "sources": [
                    {
                        "participant_id": "alice-1",
                        "participant_name": "Alice Old",
                        "audio_csis": [101],
                        "share_audio_csis": [],
                    },
                    {
                        "participant_id": "bob-2",
                        "participant_name": "Bob Ops",
                        "audio_csis": [102],
                        "share_audio_csis": [],
                    },
                ],
                "pause_windows": [
                    {
                        "started_at": (t0 + timedelta(seconds=30)).isoformat(),
                        "ended_at": (t0 + timedelta(seconds=95)).isoformat(),
                        "by": "Alice Old",
                    }
                ],
            },
        },
    )
    assert resumed_status.status_code == 200
    detail_ended = client.get(f"/v1/recordings/{recording}", headers=API).json()
    assert detail_ended["live_status"]["paused"] is False
    finalize_processing(database)

    # Apply speaker override and verify transcript JSON, Markdown & TXT exports
    patch_res = client.patch(
        f"/v1/recordings/{recording}",
        headers=API,
        json={"speaker_overrides": {"Alice Old": "Dr. Alice Lead"}},
    )
    assert patch_res.status_code == 200
    tx = patch_res.json()
    assert "chat_markers" not in tx
    assert len(tx["pause_windows"]) == 1
    assert tx["pause_windows"][0]["by"] == "Dr. Alice Lead"
    assert tx["pause_windows"][0]["offset_seconds"] == 0.0
    assert tx["pause_windows"][0]["end_offset_seconds"] == 65.0

    md_text = client.get(f"/v1/recordings/{recording}/exports/md", headers=API).text
    assert "- **Off-the-Record-Pausen:** 1" in md_text
    assert "> **[00:00 – 01:05] Off-the-Record-Pause:**" in md_text

    txt_text = client.get(f"/v1/recordings/{recording}/exports/txt", headers=API).text
    assert "[00:00 – 01:05] OFF-THE-RECORD-PAUSE" in txt_text

    # Opting out Alice scrubs her name from pause_windows[0].by
    opt_res = client.patch(
        f"/v1/recordings/{recording}",
        headers=API,
        json={"opted_out_speakers": ["alice-1"]},
    )
    assert opt_res.status_code == 200
    opt_tx = opt_res.json()
    assert opt_tx["pause_windows"][0]["by"] is None


def test_pause_windows_validation_rejoin_merge_and_anomaly_guard(client, database):
    t0 = datetime.now(UTC).replace(microsecond=0)
    recording = create(
        client,
        key="pause-validation-rejoin",
        body={
            "meeting_url": "https://example.webex.com/meet/rejoin-pause",
            "starts_at": t0.isoformat(),
            "ends_at": (t0 + timedelta(minutes=45)).isoformat(),
            "title": "Security & Rejoin Sync",
        },
    )
    attempt1, headers1 = prepare(client, recording)
    client.post(f"/v1/attempts/{attempt1}/claim", headers=headers1, json={"worker_id": "owner-1"})
    owner1 = {**headers1, "X-Worker-ID": "owner-1"}

    # 1. Schema validation rejects bad timestamps on pause_windows
    bad_res = client.post(
        f"/v1/attempts/{attempt1}/status",
        headers=owner1,
        json={
            "participation": "capturing",
            "streams": 1,
            "audio_samples": 16000,
            "participant_sources": {
                "available": True,
                "total": 1,
                "truncated": False,
                "sources": [],
                "pause_windows": [
                    {
                        "started_at": "not-an-iso-timestamp",
                        "ended_at": None,
                    }
                ],
            },
        },
    )
    assert bad_res.status_code == 422

    # 2. Attempt 1 records Pause Window #1, then ends with room_empty (0 segments)
    end1 = client.post(
        f"/v1/attempts/{attempt1}/status",
        headers=owner1,
        json={
            "participation": "ended",
            "reason": "room_empty",
            "ended": True,
            "drained": True,
            "streams": 0,
            "audio_samples": 0,
            "participant_sources": {
                "available": True,
                "total": 2,
                "dom_participants": 2,
                "truncated": False,
                "sources": [
                    {
                        "participant_id": "p-clara",
                        "display_name": "Clara Sec",
                        "audio_csis": [301],
                        "share_audio_csis": [],
                    }
                ],
                "pause_windows": [
                    {
                        "started_at": (t0 + timedelta(seconds=10)).isoformat(),
                        "ended_at": (t0 + timedelta(seconds=40)).isoformat(),
                        "by": "Clara Sec",
                    }
                ],
            },
        },
    )
    assert end1.status_code == 200
    tx_after_att1 = client.get(f"/v1/recordings/{recording}/transcript", headers=API).json()
    # Because the call was explicitly paused, capture_anomaly must be False!
    assert tx_after_att1["quality"]["capture_anomaly"] is False
    assert len(tx_after_att1["pause_windows"]) == 1

    # 3. Rejoin resets recording so prepare() creates Attempt 2; Attempt 2 merges pause windows
    rejoin = client.post(f"/v1/recordings/{recording}/rejoin", headers=API)
    assert rejoin.status_code == 200
    attempt2, headers2 = prepare(client, recording)
    client.post(f"/v1/attempts/{attempt2}/claim", headers=headers2, json={"worker_id": "owner-2"})
    owner2 = {**headers2, "X-Worker-ID": "owner-2"}

    end2 = client.post(
        f"/v1/attempts/{attempt2}/status",
        headers=owner2,
        json={
            "participation": "ended",
            "reason": "normal",
            "ended": True,
            "drained": True,
            "streams": 0,
            "audio_samples": 0,
            "participant_sources": {
                "available": True,
                "total": 1,
                "truncated": False,
                "sources": [],
                "pause_windows": [
                    {
                        "started_at": (t0 + timedelta(seconds=120)).isoformat(),
                        "ended_at": (t0 + timedelta(seconds=150)).isoformat(),
                        "by": "Marco Infra",
                    }
                ],
            },
        },
    )
    assert end2.status_code == 200

    merged_tx = client.get(f"/v1/recordings/{recording}/transcript", headers=API).json()
    assert len(merged_tx["pause_windows"]) == 2
    assert merged_tx["pause_windows"][0]["offset_seconds"] == 0.0
    assert merged_tx["pause_windows"][1]["offset_seconds"] == 110.0


def test_worker_status_checks_streams_across_all_attempts_on_rejoin(client, database, storage):
    from test_ingest import authenticate, begin, source
    from test_processing import send_pcm

    attempt1, cred1, identity = source(client)
    recording_id = identity["meeting_id"]
    with client.websocket_connect(f"/v1/attempts/{attempt1}/audio") as sock:
        authenticate(sock, cred1)
        sock.send_json(begin(identity))
        sock.receive_json()
        send_pcm(sock, identity, bytes(32000), 0, 0)
        sock.send_json(
            {
                "type": "end",
                "id": begin(identity)["id"] + "/end",
                "stream_id": identity["stream_id"],
                "epoch": identity["epoch"],
                "final_sample": 16000,
                "last_sequence": 0,
            }
        )
        sock.receive_json()
    end1 = client.post(
        f"/v1/attempts/{attempt1}/status",
        headers={"Authorization": "Bearer " + cred1, "X-Worker-ID": "fixture-worker"},
        json={"participation": "ended", "reason": "normal", "ended": True, "drained": True},
    )
    assert end1.status_code == 200

    rejoin = client.post(f"/v1/recordings/{recording_id}/rejoin", headers=API)
    assert rejoin.status_code == 200
    attempt2, headers2 = prepare(client, recording_id)
    client.post(f"/v1/attempts/{attempt2}/claim", headers=headers2, json={"worker_id": "owner-2"})
    end2 = client.post(
        f"/v1/attempts/{attempt2}/status",
        headers={**headers2, "X-Worker-ID": "owner-2"},
        json={
            "participation": "ended",
            "reason": "lobby_timeout",
            "ended": True,
            "drained": True,
            "audio_samples": 0,
        },
    )
    assert end2.status_code == 200
    with Session(database) as db:
        rec = db.get(Recording, uuid.UUID(recording_id))
        assert rec is not None
        # Attempt 1 captured an AudioStream, so Attempt 2 must NOT bypass finalization.
        assert rec.processing == "pending"


def test_delete_recording_rejects_409_while_delivery_recipient_sending(client, database, storage):
    from wortlaut.models import Delivery, DeliveryRecipient

    rec_id = uuid.UUID(create(client, key="delete-sending-guard"))
    obj_key = f"audio/{rec_id}/guard.pcm"
    storage.put(obj_key, b"\x00" * 32, {"meeting_id": str(rec_id)})
    with Session(database) as db:
        rec = db.get(Recording, rec_id)
        rec.participation = "ended"
        rec.processing = "completed"
        db.add(
            Delivery(
                recording_id=rec_id,
                message_id=f"<wortlaut.{rec_id.hex}@example.org>",
                status="sending",
                recipients=[],
                accepted_recipients=[],
                refused_codes={},
            )
        )
        db.flush()
        db.add(
            DeliveryRecipient(
                recording_id=rec_id,
                recipient_email="inviter@acme.example.org",
                recipient_class="internal",
                source="inviter",
                message_id=f"<wortlaut.{rec_id.hex}.child1@example.org>",
                status="sending",
                sending_started_at=datetime.now(UTC),
            )
        )
        db.commit()

    resp = client.delete(f"/v1/recordings/{rec_id}", headers=API)
    assert resp.status_code == 409
    # S3 object and DB row must remain untouched on 409
    assert storage.read(obj_key) == b"\x00" * 32
    with Session(database) as db:
        assert db.get(Recording, rec_id) is not None
        child = db.scalar(select(DeliveryRecipient).where(DeliveryRecipient.recording_id == rec_id))
        child.status = "delivered"
        db.get(Delivery, rec_id).status = "delivered"
        db.commit()

    resp2 = client.delete(f"/v1/recordings/{rec_id}", headers=API)
    assert resp2.status_code == 200
    with Session(database) as db:
        assert db.get(Recording, rec_id) is None
        assert (
            db.scalar(select(DeliveryRecipient).where(DeliveryRecipient.recording_id == rec_id))
            is None
        )
