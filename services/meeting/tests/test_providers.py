"""Provider identity through real migrations, API and calendar occurrences."""

import uuid
from datetime import datetime, timedelta
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from test_calendar import configure, imported, mail
from test_recordings import API, create, prepare, request_body
from test_recurrence import NOW

from meet.exports import export_data, render_export
from meet.models import Recording
from meet.recurrence import recurrence_pass
from meet.settings import get_settings
from meet.validation import normalize_meeting_url

MEET = "https://meet.google.com/abc-defg-hij"


@pytest.fixture(autouse=True)
def settings_cache():
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def test_existing_webex_migration_preserves_idempotency(client, database):
    body = request_body()
    identifier = create(client, body=body)
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    # Downgrade only this isolated test schema, preserving a legacy recording.
    command.downgrade(config, "0012")
    command.upgrade(config, "head")
    assert create(client, body=body) == identifier
    assert create(client, body={**body, "provider": "webex"}) == identifier
    with Session(database) as db:
        recording = db.get(Recording, uuid.UUID(identifier))
        assert recording.provider == "webex"
        assert recording.meeting_url == body["meeting_url"]
        assert recording.active_attempt_id is None
        # Database enforcement also protects non-API writers.
        with pytest.raises(IntegrityError):
            db.execute(text("UPDATE recordings SET provider='invalid'"))
        db.rollback()


def test_meet_url_variants_have_one_identity_and_provider_must_match(client, database):
    body = {**request_body(), "meeting_url": MEET + "?authuser=1&utm_source=calendar#join"}
    identifier = create(client, body=body)
    assert create(client, body={**body, "meeting_url": MEET + "/", "provider": "google_meet"}) == (
        identifier
    )
    wrong = {**body, "provider": "webex"}
    assert (
        client.post(
            "/v1/recordings", json=wrong, headers={**API, "Idempotency-Key": "mismatch"}
        ).status_code
        == 422
    )
    with Session(database) as db:
        recording = db.get(Recording, uuid.UUID(identifier))
        assert (recording.provider, recording.meeting_url) == ("google_meet", MEET)
        data = export_data(db, recording)
        assert data["provider"] == "google_meet"
        for format in ("txt", "vtt", "json"):
            assert "google_meet" in render_export(data, format)[0]


def test_recording_list_pages_parallel_providers_and_filters_chronological_period(client):
    shared = request_body()
    identifiers = []
    for number, provider in enumerate(["webex", "google_meet", "webex", "google_meet"]):
        starts = datetime.fromisoformat(shared["starts_at"]) + timedelta(minutes=number // 2)
        body = {
            **shared,
            "starts_at": starts.isoformat(),
            "meeting_url": MEET if provider == "google_meet" else shared["meeting_url"],
        }
        identifiers.append((starts, create(client, key=f"page-{number}", body=body), provider))
    expected = sorted(identifiers)
    assert client.get("/v1/recordings").status_code == 401
    first = client.get("/v1/recordings", headers=API, params={"limit": 2})
    assert first.status_code == 200
    data = first.json()
    assert [r["id"] for r in data["items"]] == [r[1] for r in expected[:2]]
    assert data["next_cursor"]
    second = client.get(
        "/v1/recordings", headers=API, params={"limit": 2, "cursor": data["next_cursor"]}
    ).json()
    assert [r["id"] for r in second["items"]] == [r[1] for r in expected[2:]]
    assert second["next_cursor"] is None
    for row in data["items"] + second["items"]:
        assert row["participation"] == "scheduled" and row["processing"] == "pending"
        assert row["quality"]["no_audio_received"] and row["quality"]["status"] == "pending"
        assert row["delivery"]["status"] == "not_configured"
    filtered = client.get(
        "/v1/recordings",
        headers=API,
        params={
            "provider": "google_meet",
            "starts_from": expected[2][0].isoformat(),
            "starts_before": (expected[2][0] + timedelta(minutes=1)).isoformat(),
        },
    ).json()
    assert {r["id"] for r in filtered["items"]} == {
        r[1] for r in identifiers if r[2] == "google_meet" and r[0] == expected[2][0]
    }
    for params, status in [
        ({"cursor": "invalid"}, 400),
        ({"limit": 101}, 422),
        ({"starts_from": "2026-10-07T10:00:00"}, 422),
    ]:
        assert client.get("/v1/recordings", headers=API, params=params).status_code == status


@pytest.mark.parametrize(
    "url",
    [
        "http://meet.google.com/abc-defg-hij",
        "https://meet.google.com.attacker.org/abc-defg-hij",
        "https://token@meet.google.com/abc-defg-hij",
        "https://meet.google.com:9000/abc-defg-hij",
        "https://meet.google.com/lookup/shortcut",
        "https://meet.google.com/abc-defg-hij/redirect",
        "https://meet.google.com/%61bc-defg-hij",
    ],
)
def test_meet_url_cannot_select_another_destination(url):
    with pytest.raises(ValueError):
        normalize_meeting_url(url)


def test_meet_bootstrap_uses_browser_configuration_without_webex(client, monkeypatch):
    from meet import webex as webex_module

    def forbidden(*args):
        pytest.fail("Meet invoked Webex guest issuance")

    monkeypatch.setattr(webex_module, "guest_token", forbidden)
    identifier = create(client, body={**request_body(), "meeting_url": MEET})
    attempt, credential = prepare(client, identifier)
    client.post(f"/v1/attempts/{attempt}/claim", headers=credential, json={"worker_id": "meet"})
    headers = {**credential, "X-Worker-ID": "meet"}
    response = client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers)
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    result = response.json()
    assert result["provider"] == "google_meet"
    assert result["meeting_url"] == MEET
    assert result["meet"] == {
        "display_name": "mAIstack meet",
        "locale": "de-DE",
        "auth_mode": "guest",
    }
    assert "guest" not in result and "sdk_page_url" not in result
    monkeypatch.setenv("MEET_ENABLE_GOOGLE_MEET", "false")
    get_settings.cache_clear()
    disabled = client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers)
    assert disabled.status_code == 503
    assert disabled.json()["detail"] == "google_meet_not_configured"
    monkeypatch.setenv("MEET_ENABLE_GOOGLE_MEET", "true")
    monkeypatch.setenv("MEET_MEET_STORAGE_STATE_SECRET", "meet-meet-browser")
    get_settings.cache_clear()
    assert (
        client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers).json()["meet"]["auth_mode"]
        == "account"
    )


def test_meet_ics_fields_conflict_blocks_old_occurrence_and_can_be_resolved(
    client, database, monkeypatch
):
    configure(monkeypatch)
    future = {
        "starts": "DTSTART;TZID=Europe/Berlin:20991024T100000",
        "ends": "DTEND;TZID=Europe/Berlin:20991024T103000",
    }
    event = imported(
        client,
        mail(
            **future,
            link=MEET + "?authuser=1",
            extra=(f"X-GOOGLE-CONFERENCE:{MEET}\r\nDESCRIPTION:{MEET}?utm_source=calendar\r\n"),
        ),
    )
    assert (event["status"], event["provider"]) == ("accepted", "google_meet")
    identifier = event["recording_id"]
    conflict = imported(
        client,
        mail(
            **future,
            sequence=1,
            link=MEET,
            extra=("LOCATION:https://example.webex.com/meet/other\r\n"),
        ),
    )
    assert (conflict["status"], conflict["reason"]) == ("conflict", "meeting_link_ambiguous")
    assert client.post(f"/v1/recordings/{identifier}/attempts", headers=API).status_code == 409
    resolved = imported(
        client, mail(**future, sequence=2, link="", extra=f"X-GOOGLE-CONFERENCE:{MEET}\r\n")
    )
    assert resolved["recording_id"] == identifier
    assert resolved["status"] == "accepted"
    attempt, _ = prepare(client, identifier)
    changed = imported(client, mail(**future, sequence=3))
    assert changed["reason"] == "active_change_conflict"
    state = client.get(f"/v1/recordings/{identifier}", headers=API).json()
    assert state["provider"] == "google_meet" and state["active_attempt_id"] == attempt
    with Session(database) as db:
        assert db.get(Recording, uuid.UUID(identifier)).meeting_url == MEET


def test_meet_series_update_and_cancel_preserve_provider_and_identity(
    client, database, monkeypatch
):
    configure(monkeypatch)
    imported(client, mail(link=MEET, extra="RRULE:FREQ=DAILY;COUNT=2\r\n"))
    recurrence_pass(database, NOW)
    with Session(database) as db:
        before = {r.recurrence_key: r.id for r in db.scalars(select(Recording))}
        assert len(before) == 2
    updated = "https://meet.google.com/xyz-abcd-efg"
    imported(client, mail(sequence=1, link=updated, extra="RRULE:FREQ=DAILY;COUNT=2\r\n"))
    recurrence_pass(database, NOW)
    with Session(database) as db:
        rows = db.scalars(select(Recording)).all()
        assert {r.recurrence_key: r.id for r in rows} == before
        assert all(r.provider == "google_meet" and r.meeting_url == updated for r in rows)
    imported(client, mail(sequence=2, method="CANCEL"))
    recurrence_pass(database, NOW)
    with Session(database) as db:
        assert all(r.participation == "ended" for r in db.scalars(select(Recording)))


def test_webex_browser_bootstrap_does_not_issue_sdk_credentials(client, monkeypatch):
    from meet import webex as webex_module

    def forbidden(*args):
        pytest.fail("Browser guest invoked Webex guest issuance")

    monkeypatch.setattr(webex_module, "guest_token", forbidden)
    monkeypatch.setenv("MEET_ENABLE_WEBEX_BROWSER", "true")
    get_settings.cache_clear()
    identifier = create(client)
    attempt, credential = prepare(client, identifier)
    client.post(f"/v1/attempts/{attempt}/claim", headers=credential, json={"worker_id": "webex"})
    response = client.get(
        f"/v1/attempts/{attempt}/bootstrap",
        headers={**credential, "X-Worker-ID": "webex"},
    )
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    result = response.json()
    assert result["provider"] == "webex"
    assert result["webex_browser"] == {"display_name": "mAIstack meet"}
    assert "guest" not in result and "sdk_page_url" not in result


@pytest.mark.parametrize(
    "url",
    [
        "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7B%7D",
        "https://teams.microsoft.com/meet/123456789?p=fixture-passcode",
        "https://teams.live.com/meet/123456789?p=fixture-passcode",
        "https://teams.cloud.microsoft/meet/123456789?p=fixture-passcode",
    ],
)
def test_teams_preserves_invitation_identity(url):
    assert normalize_meeting_url(url + "#fragment") == ("teams", url)


@pytest.mark.parametrize(
    "url",
    [
        "http://teams.microsoft.com/meet/123",
        "https://teams.microsoft.com.attacker.example/meet/123",
        "https://user@teams.microsoft.com/meet/123",
        "https://teams.microsoft.com:444/meet/123",
        "https://teams.microsoft.com/redirect?url=https://example.com",
        "https://teams.microsoft.com/meet/123/extra",
    ],
)
def test_teams_rejects_non_meeting_destinations(url):
    with pytest.raises(ValueError):
        normalize_meeting_url(url)


def test_teams_bootstrap_is_independent_and_preserves_passcode(client, database, monkeypatch):
    from meet import webex as webex_module

    monkeypatch.setattr(webex_module, "guest_token", lambda *args: pytest.fail("Webex invoked"))
    url = "https://teams.microsoft.com/meet/123456789?p=fixture-passcode"
    identifier = create(client, body={**request_body(), "meeting_url": url, "provider": "teams"})
    with Session(database) as db:
        assert db.get(Recording, uuid.UUID(identifier)).provider == "teams"
    attempt, credential = prepare(client, identifier)
    client.post(f"/v1/attempts/{attempt}/claim", headers=credential, json={"worker_id": "teams"})
    headers = {**credential, "X-Worker-ID": "teams"}
    response = client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers)
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    data = response.json()
    assert data["provider"] == "teams"
    assert data["meeting_url"] == url
    assert data["teams"] == {"display_name": "mAIstack meet", "locale": "en-US"}
    assert "guest" not in data and "sdk_page_url" not in data and "meet" not in data
    monkeypatch.setenv("MEET_ENABLE_TEAMS", "false")
    get_settings.cache_clear()
    disabled = client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers)
    assert disabled.status_code == 503
    assert disabled.json()["detail"] == "teams_not_configured"
    monkeypatch.setenv("MEET_ENABLE_TEAMS", "true")
    get_settings.cache_clear()
    status = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=headers,
        json={
            "participation": "capturing",
            "capability": "unverified",
            "receiver_sources": [
                {
                    "provider_source_id": f"teams:{identifier}:receiver:1",
                    "source_kind": "unknown",
                    "capture_path": "rtc_receiver",
                    "track_id": "mainAudio",
                    "signaled_participant_id": None,
                }
            ],
        },
    )
    assert status.status_code == 200


@pytest.mark.parametrize(
    "url",
    [
        "https://teams.microsoft.com/meet/123456789?p=fixture",
        "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7B%7D",
    ],
)
def test_teams_calendar_invite(client, monkeypatch, url):
    configure(monkeypatch)
    event = imported(client, mail(link=url))
    assert event["status"] == "accepted"
    assert event["provider"] == "teams"


@pytest.mark.parametrize(
    ("raw_url", "expected_url"),
    [
        (
            "https://zoom.us/j/12345678901?pwd=fixture-passcode&utm_source=calendar#success",
            "https://app.zoom.us/wc/12345678901/join?pwd=fixture-passcode",
        ),
        (
            "https://us05web.zoom.us/j/123456789?pwd=fixture-passcode",
            "https://app.zoom.us/wc/123456789/join?pwd=fixture-passcode",
        ),
        (
            "https://app.zoom.us/wc/12345678901/join",
            "https://app.zoom.us/wc/12345678901/join",
        ),
    ],
)
def test_zoom_normalizes_to_web_client_and_preserves_passcode(raw_url, expected_url):
    assert normalize_meeting_url(raw_url) == ("zoom", expected_url)


@pytest.mark.parametrize(
    "url",
    [
        "http://zoom.us/j/12345678901",
        "https://zoom.us.attacker.example/j/12345678901",
        "https://user@zoom.us/j/12345678901",
        "https://zoom.us:444/j/12345678901",
        "https://zoom.us/pricing",
        "https://zoom.us/j/12345",
        "https://zoom.us/j/12345678901/extra",
    ],
)
def test_zoom_rejects_non_meeting_destinations(url):
    with pytest.raises(ValueError):
        normalize_meeting_url(url)


def test_zoom_bootstrap_and_calendar_invite(client, database, monkeypatch):
    from meet import webex as webex_module

    monkeypatch.setattr(webex_module, "guest_token", lambda *args: pytest.fail("Webex invoked"))
    raw_url = "https://us05web.zoom.us/j/12345678901?pwd=fixture-passcode"
    expected_url = "https://app.zoom.us/wc/12345678901/join?pwd=fixture-passcode"
    identifier = create(client, body={**request_body(), "meeting_url": raw_url, "provider": "zoom"})
    with Session(database) as db:
        rec = db.get(Recording, uuid.UUID(identifier))
        assert rec.provider == "zoom"
        assert rec.meeting_url == expected_url
    attempt, credential = prepare(client, identifier)
    client.post(f"/v1/attempts/{attempt}/claim", headers=credential, json={"worker_id": "zoom"})
    headers = {**credential, "X-Worker-ID": "zoom"}
    response = client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers)
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    data = response.json()
    assert data["provider"] == "zoom"
    assert data["meeting_url"] == expected_url
    assert data["zoom"] == {
        "display_name": "mAIstack meet",
        "locale": "en-US",
        "auth_mode": "guest",
    }
    assert "guest" not in data and "sdk_page_url" not in data and "meet" not in data
    monkeypatch.setenv("MEET_ENABLE_ZOOM", "false")
    get_settings.cache_clear()
    disabled = client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers)
    assert disabled.status_code == 503
    assert disabled.json()["detail"] == "zoom_not_configured"
    monkeypatch.setenv("MEET_ENABLE_ZOOM", "true")
    monkeypatch.setenv("MEET_ZOOM_STORAGE_STATE_SECRET", "meet-zoom-browser")
    get_settings.cache_clear()
    assert (
        client.get(f"/v1/attempts/{attempt}/bootstrap", headers=headers).json()["zoom"]["auth_mode"]
        == "account"
    )
    status = client.post(
        f"/v1/attempts/{attempt}/status",
        headers=headers,
        json={
            "participation": "capturing",
            "capability": "unverified",
            "receiver_sources": [
                {
                    "provider_source_id": f"zoom:{identifier}:receiver:1",
                    "source_kind": "unknown",
                    "capture_path": "rtc_receiver",
                    "track_id": "audioTrack1",
                    "signaled_participant_id": None,
                }
            ],
        },
    )
    assert status.status_code == 200
    configure(monkeypatch)
    event = imported(client, mail(link=raw_url))
    assert event["status"] == "accepted"
    assert event["provider"] == "zoom"


def test_all_four_providers_enabled_by_default(client, monkeypatch):
    from meet.ui import _build_instance_info

    for env_key in (
        "MEET_ENABLE_GOOGLE_MEET",
        "MEET_ENABLE_TEAMS",
        "MEET_ENABLE_ZOOM",
        "MEET_ENABLE_WEBEX_BROWSER",
        "MEET_WEBEX_SERVICE_TOKEN",
    ):
        monkeypatch.delenv(env_key, raising=False)
    get_settings.cache_clear()
    settings = get_settings()
    assert settings.enable_google_meet is True
    assert settings.enable_teams is True
    assert settings.enable_zoom is True
    assert settings.enable_webex_browser is True

    providers = _build_instance_info()["providers"]
    assert providers["google_meet"] is True
    assert providers["teams"] is True
    assert providers["webex"] is True
    assert providers["zoom"] is True

    for provider, url, boot_key in (
        ("google_meet", MEET, "meet"),
        ("teams", "https://teams.microsoft.com/meet/123456789?p=fixture", "teams"),
        ("zoom", "https://zoom.us/j/12345678901?pwd=fixture", "zoom"),
        ("webex", "https://example.webex.com/meet/example", "webex_browser"),
    ):
        rec_id = create(
            client,
            key=f"default-{provider}",
            body={**request_body(), "meeting_url": url, "provider": provider},
        )
        attempt, credential = prepare(client, rec_id)
        worker_id = f"default-{provider}"
        client.post(
            f"/v1/attempts/{attempt}/claim",
            headers=credential,
            json={"worker_id": worker_id},
        )
        resp = client.get(
            f"/v1/attempts/{attempt}/bootstrap",
            headers={**credential, "X-Worker-ID": worker_id},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["provider"] == provider
        assert boot_key in body


def test_teams_display_name_sanitization_and_calendar_url_formats():
    from meet.calendar import meeting_link
    from meet.calendar_parsers import extract_conference_target
    from meet.routes.attempts import sanitize_teams_display_name
    from meet.validation import normalize_meeting_url

    # Parentheses & forbidden punctuation break Teams pre-join validation; sanitize cleanly.
    assert sanitize_teams_display_name("Meet (Alex Weber)") == "Meet - Alex Weber"
    assert sanitize_teams_display_name("meet (Max Richter)") == "meet - Max Richter"
    assert sanitize_teams_display_name("meet (Björn Müller / R&D)") == "meet - Björn Müller R D"
    assert sanitize_teams_display_name("() / :") == "meet"

    # Unencoded Teams /l/meetup-join/ path with ':' and '@' (decoded by Google/Apple Calendar)
    unencoded = (
        "https://teams.microsoft.com/l/meetup-join/"
        "19:meeting_NjQ3M2==@thread.v2/0?context=%7b%22Tid%22%3a%22abc%22%7d"
    )
    prov, norm = normalize_meeting_url(unencoded)
    assert prov == "teams"
    assert norm == unencoded

    # Outlook /dl/launcher/launcher.html wrapper
    launcher = (
        "https://teams.microsoft.com/dl/launcher/launcher.html"
        "?url=%2F_%23%2Fl%2Fmeetup-join%2F19%3Ameeting_abc%40thread.v2%2F0%3Fcontext%3D%257B%257D"
        "&type=meetup-join"
    )
    prov_l, norm_l = normalize_meeting_url(launcher)
    assert prov_l == "teams"
    assert norm_l.startswith(
        "https://teams.microsoft.com/l/meetup-join/19:meeting_abc@thread.v2/0?"
    )

    # Teams v2 hash URL
    v2_url = (
        "https://teams.microsoft.com/v2/?meetingjoin=true"
        "#/l/meetup-join/19:meeting_xyz@thread.v2/0?context=%7b%7d"
    )
    prov_v2, norm_v2 = normalize_meeting_url(v2_url)
    assert prov_v2 == "teams"
    assert (
        norm_v2
        == "https://teams.microsoft.com/l/meetup-join/19:meeting_xyz@thread.v2/0?context=%7b%7d"
    )

    # Calendar HTML description with &amp; entity encoding
    html_desc = (
        '<a href="https://teams.microsoft.com/meet/3847003177954612?p=Pass123&amp;anon=true">'
        "Join Teams</a>"
    )
    extracted = extract_conference_target([html_desc])
    assert extracted == (
        "teams",
        "https://teams.microsoft.com/meet/3847003177954612?p=Pass123&anon=true",
    )

    # Outlook SafeLinks wrapper around a Teams meeting link
    safelink = (
        "https://eur01.safelinks.protection.outlook.com/?url="
        "https%3A%2F%2Fteams.microsoft.com%2Fl%2Fmeetup-join%2F19%253ameeting_123%2540thread.v2%2F0"
        "%3Fcontext%3D%257b%257d&amp;data=05%7C02%7Cuser%40example.com"
    )
    extracted_sl = extract_conference_target([safelink])
    assert extracted_sl is not None
    assert extracted_sl[0] == "teams"
    assert extracted_sl[1].startswith(
        "https://teams.microsoft.com/l/meetup-join/19%3ameeting_123%40thread.v2/0?"
    )

    # IMAP/ICS calendar extraction also unescapes HTML and unwraps SafeLinks
    ics_link = meeting_link({"DESCRIPTION": safelink}, "")
    assert ics_link == extracted_sl[1]
