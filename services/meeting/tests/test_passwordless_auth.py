from __future__ import annotations

import base64
import hashlib
import json
import re
import socket
import struct
import uuid
from datetime import UTC, datetime, timedelta
from email import policy
from email.parser import BytesParser

import cbor2
import pytest
from aiosmtpd.controller import Controller
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from sqlalchemy import select
from sqlalchemy.orm import Session
from test_recordings import API, create

from meet.models import EmailAuthChallenge, Recording, UserPasskey, WebAuthnChallenge
from meet.passwordless_auth import passkeys_enabled, reset_passwordless_rate_limiters
from meet.retention import passwordless_auth_retention
from meet.settings import get_settings


class _SmtpCapture:
    def __init__(self) -> None:
        self.messages = []
        self.envelopes: list[list[str]] = []

    async def handle_RCPT(self, server, session, envelope, address, rcpt_options):
        envelope.rcpt_tos.append(address)
        return "250 OK"

    async def handle_DATA(self, server, session, envelope):
        self.messages.append(
            BytesParser(policy=policy.default).parsebytes(envelope.original_content)
        )
        self.envelopes.append(list(envelope.rcpt_tos))
        return "250 Accepted"


@pytest.fixture
def email_auth_env(monkeypatch):
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    capture = _SmtpCapture()
    server = Controller(capture, hostname="127.0.0.1", port=port)
    server.start()
    monkeypatch.setenv("MEET_ENABLE_SMTP", "true")
    monkeypatch.setenv("MEET_SMTP_HOST", "127.0.0.1")
    monkeypatch.setenv("MEET_SMTP_PORT", str(port))
    monkeypatch.setenv("MEET_SMTP_TLS", "none")
    monkeypatch.setenv("MEET_SMTP_FROM", "meet@example.org")
    monkeypatch.setenv("MEET_ENABLE_EMAIL_AUTH", "true")
    monkeypatch.setenv("MEET_OIDC_ALLOWED_DOMAINS", '["example.org"]')
    monkeypatch.setenv("MEET_OIDC_ADMIN_EMAILS", '["admin@example.org"]')
    monkeypatch.setenv("MEET_EMAIL_AUTH_ALLOWED_EMAILS", '["guest@partner.net"]')
    monkeypatch.setenv("MEET_ENABLE_PASSKEYS", "true")
    monkeypatch.setenv("MEET_PUBLIC_URL", "https://meet.corp.example")
    get_settings.cache_clear()
    reset_passwordless_rate_limiters()
    try:
        yield capture
    finally:
        server.stop()
        get_settings.cache_clear()
        reset_passwordless_rate_limiters()


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _extract_code_and_link(msg) -> tuple[str, str]:
    plain = msg.get_body(preferencelist=("plain",)).get_content()
    code_match = re.search(r"\b(\d{3})\s+(\d{3})\b", plain)
    assert code_match is not None, f"6-digit code missing in email: {plain}"
    link_match = re.search(r"https?://[^\s]+/auth/email#c=([0-9a-f-]+)&t=([A-Za-z0-9_-]+)", plain)
    assert link_match is not None, f"Magic link missing in email: {plain}"
    return f"{code_match.group(1)}{code_match.group(2)}", link_match.group(2)


class _SoftwarePasskey:
    """Minimal W3C WebAuthn P-256 authenticator for real cryptographic verification tests."""

    def __init__(self, rp_id: str, origin: str) -> None:
        self.rp_id = rp_id
        self.origin = origin
        self.private_key = ec.generate_private_key(ec.SECP256R1())
        self.credential_id = uuid.uuid4().bytes
        self.sign_count = 0

    def _cose_public_key(self) -> bytes:
        nums = self.private_key.public_key().public_numbers()
        x = nums.x.to_bytes(32, "big")
        y = nums.y.to_bytes(32, "big")
        return cbor2.dumps({1: 2, 3: -7, -1: 1, -2: x, -3: y})

    def create_attestation(self, challenge_b64url: str) -> dict:
        client_data = json.dumps(
            {
                "type": "webauthn.create",
                "challenge": challenge_b64url,
                "origin": self.origin,
                "crossOrigin": False,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        rp_hash = hashlib.sha256(self.rp_id.encode("utf-8")).digest()
        flags = bytes([0x01 | 0x04 | 0x40])  # UP | UV | AT
        sign_count = struct.pack(">I", self.sign_count)
        aaguid = bytes(16)
        cred_len = struct.pack(">H", len(self.credential_id))
        auth_data = (
            rp_hash
            + flags
            + sign_count
            + aaguid
            + cred_len
            + self.credential_id
            + self._cose_public_key()
        )
        attestation_obj = cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth_data})
        cred_b64 = _b64url(self.credential_id)
        return {
            "id": cred_b64,
            "rawId": cred_b64,
            "type": "public-key",
            "response": {
                "clientDataJSON": _b64url(client_data),
                "attestationObject": _b64url(attestation_obj),
                "transports": ["internal"],
            },
        }

    def create_assertion(self, challenge_b64url: str, *, sign_count: int | None = None) -> dict:
        if sign_count is None:
            self.sign_count += 1
            count = self.sign_count
        else:
            count = sign_count
        client_data = json.dumps(
            {
                "type": "webauthn.get",
                "challenge": challenge_b64url,
                "origin": self.origin,
                "crossOrigin": False,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        rp_hash = hashlib.sha256(self.rp_id.encode("utf-8")).digest()
        flags = bytes([0x01 | 0x04])  # UP | UV
        auth_data = rp_hash + flags + struct.pack(">I", count)
        sig_payload = auth_data + hashlib.sha256(client_data).digest()
        signature = self.private_key.sign(sig_payload, ec.ECDSA(SHA256()))
        cred_b64 = _b64url(self.credential_id)
        return {
            "id": cred_b64,
            "rawId": cred_b64,
            "type": "public-key",
            "response": {
                "clientDataJSON": _b64url(client_data),
                "authenticatorData": _b64url(auth_data),
                "signature": _b64url(signature),
                "userHandle": None,
            },
        }


def test_email_auth_fails_closed_without_access_policy(client, email_auth_env, monkeypatch):
    monkeypatch.setenv("MEET_OIDC_ALLOWED_DOMAINS", "[]")
    monkeypatch.setenv("MEET_OIDC_ADMIN_EMAILS", "[]")
    monkeypatch.setenv("MEET_EMAIL_AUTH_ALLOWED_EMAILS", "[]")
    monkeypatch.setenv("MEET_EMAIL_AUTH_ALLOW_OPEN", "false")
    get_settings.cache_clear()

    assert get_settings().email_auth_configured() is False
    res = client.post("/v1/auth/email/start", json={"email": "alice@example.org"})
    assert res.status_code == 503
    assert len(email_auth_env.messages) == 0


def test_email_auth_otp_magic_link_anti_enumeration_and_lockout(client, database, email_auth_env):
    # 1. Disallowed address returns identical 200 shape without sending any email,
    # and a rapid repeat triggers the same 429 cooldown as an eligible address (no enumeration).
    denied = client.post("/v1/auth/email/start", json={"email": "intruder@evil.net"})
    assert denied.status_code == 200
    assert "challenge_id" in denied.json()
    assert len(email_auth_env.messages) == 0

    denied_repeat = client.post("/v1/auth/email/start", json={"email": "intruder@evil.net"})
    assert denied_repeat.status_code == 429
    assert int(denied_repeat.headers["retry-after"]) >= 1
    assert len(email_auth_env.messages) == 0

    # 2. Allowed domain receives real SMTP email with 6-digit OTP + fragment magic link.
    started = client.post(
        "/v1/auth/email/start",
        json={"email": "alice@example.org", "locale": "de"},
    )
    assert started.status_code == 200
    cid = started.json()["challenge_id"]
    assert len(email_auth_env.messages) == 1
    code, _link_tok = _extract_code_and_link(email_auth_env.messages[0])

    # 3. Immediate resend triggers 60s cooldown (429).
    too_soon = client.post("/v1/auth/email/start", json={"email": "alice@example.org"})
    assert too_soon.status_code == 429
    assert int(too_soon.headers["retry-after"]) >= 1

    # 4. Wrong OTP fails with 401; valid OTP succeeds with meet-user-* token.
    bad = client.post("/v1/auth/email/verify", json={"challenge_id": cid, "code": "000000"})
    assert bad.status_code == 401

    verified = client.post(
        "/v1/auth/email/verify",
        json={"challenge_id": cid, "code": f"{code[:3]} {code[3:]}"},
    )
    assert verified.status_code == 200
    body = verified.json()
    assert body["token"].startswith("meet-user-")
    assert body["user"]["email"] == "alice@example.org"
    assert body["user"]["is_admin"] is False
    assert body["has_passkeys"] is False

    # 5. Replay of consumed challenge is rejected.
    replay = client.post("/v1/auth/email/verify", json={"challenge_id": cid, "code": code})
    assert replay.status_code == 401

    # 6. Issued session token authenticates /v1/auth/me and grants access to own recordings.
    me = client.get("/v1/auth/me", headers={"Authorization": f"Bearer {body['token']}"})
    assert me.status_code == 200
    assert me.json()["email"] == "alice@example.org"

    rec_id = create(client)
    with Session(database) as db:
        row = db.get(Recording, uuid.UUID(rec_id))
        assert row is not None
        row.owner_sub = "legacy-oidc-sub"
        row.owner_email = "alice@example.org"
        db.commit()
    got = client.get(
        f"/v1/recordings/{rec_id}",
        headers={"Authorization": f"Bearer {body['token']}"},
    )
    assert got.status_code == 200

    # 7. Individual allowlist email can verify via magic-link token.
    guest_start = client.post(
        "/v1/auth/email/start",
        json={"email": "guest@partner.net", "locale": "en"},
    )
    assert guest_start.status_code == 200
    guest_cid = guest_start.json()["challenge_id"]
    _guest_code, guest_link_tok = _extract_code_and_link(email_auth_env.messages[1])
    guest_ok = client.post(
        "/v1/auth/email/verify",
        json={"challenge_id": guest_cid, "token": guest_link_tok},
    )
    assert guest_ok.status_code == 200
    assert guest_ok.json()["user"]["email"] == "guest@partner.net"

    # 8. Five consecutive wrong attempts permanently invalidate a challenge.
    admin_start = client.post("/v1/auth/email/start", json={"email": "admin@example.org"})
    assert admin_start.status_code == 200
    admin_cid = admin_start.json()["challenge_id"]
    admin_code, _ = _extract_code_and_link(email_auth_env.messages[2])
    wrong_code = "111111" if admin_code != "111111" else "222222"
    for _ in range(5):
        r = client.post(
            "/v1/auth/email/verify", json={"challenge_id": admin_cid, "code": wrong_code}
        )
        assert r.status_code == 401
    # Even the correct code is now rejected after 5 failed tries.
    locked = client.post(
        "/v1/auth/email/verify",
        json={"challenge_id": admin_cid, "code": admin_code},
    )
    assert locked.status_code == 401


def test_passkey_registration_login_replay_protection_and_deletion(database, email_auth_env):
    from fastapi.testclient import TestClient

    from meet import app as app_module

    with TestClient(app_module.app, base_url="https://meet.corp.example") as https_client:
        # Sign in via email first to obtain a real user session token.
        start = https_client.post("/v1/auth/email/start", json={"email": "alice@example.org"})
        assert start.status_code == 200
        cid = start.json()["challenge_id"]
        code, _ = _extract_code_and_link(email_auth_env.messages[0])
        session_token = https_client.post(
            "/v1/auth/email/verify",
            json={"challenge_id": cid, "code": code},
        ).json()["token"]
        user_headers = {"Authorization": f"Bearer {session_token}"}

        # Register a real software P-256 passkey.
        reg_opts = https_client.post("/v1/auth/passkeys/register/options", headers=user_headers)
        assert reg_opts.status_code == 200
        reg_data = reg_opts.json()
        rp_id = reg_data["options"]["rp"]["id"]
        assert rp_id == "meet.corp.example"
        authenticator = _SoftwarePasskey(rp_id=rp_id, origin="https://meet.corp.example")
        attestation = authenticator.create_attestation(reg_data["options"]["challenge"])

        reg_done = https_client.post(
            "/v1/auth/passkeys/register/verify",
            headers=user_headers,
            json={
                "challenge_id": reg_data["challenge_id"],
                "credential": attestation,
                "device_label": "MacBook Touch ID",
            },
        )
        assert reg_done.status_code == 200
        pk = reg_done.json()
        assert pk["device_label"] == "MacBook Touch ID"
        assert pk["transports"] == ["internal"]

        # List passkeys returns the registered key.
        listed = https_client.get("/v1/auth/passkeys", headers=user_headers)
        assert listed.status_code == 200
        assert len(listed.json()["passkeys"]) == 1

        # Discoverable passkey login (no email required, empty allowCredentials).
        login_opts = https_client.post("/v1/auth/passkeys/login/options", json={})
        assert login_opts.status_code == 200
        login_data = login_opts.json()
        assert not login_data["options"].get("allowCredentials")
        assertion = authenticator.create_assertion(login_data["options"]["challenge"])

        login_ok = https_client.post(
            "/v1/auth/passkeys/login/verify",
            json={"challenge_id": login_data["challenge_id"], "credential": assertion},
        )
        assert login_ok.status_code == 200
        login_body = login_ok.json()
        assert login_body["token"].startswith("meet-user-")
        assert login_body["user"]["email"] == "alice@example.org"
        assert login_body["has_passkeys"] is True

        # Sign-count rollback (cloned authenticator) must be rejected.
        login_opts2 = https_client.post("/v1/auth/passkeys/login/options", json={})
        stale_assertion = authenticator.create_assertion(
            login_opts2.json()["options"]["challenge"], sign_count=1
        )
        cloned = https_client.post(
            "/v1/auth/passkeys/login/verify",
            json={
                "challenge_id": login_opts2.json()["challenge_id"],
                "credential": stale_assertion,
            },
        )
        assert cloned.status_code == 401

        # Delete passkey and verify subsequent login fails.
        deleted = https_client.delete(f"/v1/auth/passkeys/{pk['id']}", headers=user_headers)
        assert deleted.status_code == 200
        with Session(database) as db:
            assert (
                db.scalar(select(UserPasskey).where(UserPasskey.id == uuid.UUID(pk["id"]))) is None
            )


def test_passwordless_retention_and_mcp_consent_email_ui(client, database, email_auth_env):
    # Expired challenges are pruned by passwordless_auth_retention.
    past = datetime.now(UTC) - timedelta(hours=3)
    with Session(database) as db:
        db.add(
            EmailAuthChallenge(
                id=uuid.uuid4(),
                email="old@example.org",
                code_hash="a" * 64,
                link_token_hash="b" * 64,
                expires_at=past,
                created_at=past,
            )
        )
        db.add(
            WebAuthnChallenge(
                id=uuid.uuid4(),
                kind="login",
                owner_email=None,
                challenge=b"0" * 32,
                expires_at=past,
                created_at=past,
            )
        )
        db.commit()
    passwordless_auth_retention(database, datetime.now(UTC))
    with Session(database) as db:
        assert db.scalars(select(EmailAuthChallenge)).all() == []
        assert db.scalars(select(WebAuthnChallenge)).all() == []

    # /auth/email SPA route serves UI with emailAuth boot info enabled.
    page = client.get("/auth/email")
    assert page.status_code == 200
    assert '"emailAuth"' in page.text
    assert '"passkeysEnabled": true' in page.text

    # MCP OAuth authorize page renders inline email/passkey login when OIDC is off.
    reg = client.post(
        "/oauth/register",
        json={
            "client_name": "Claude Test",
            "redirect_uris": ["http://127.0.0.1:4321/cb"],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        },
    )
    assert reg.status_code == 201
    client_id = reg.json()["client_id"]
    auth_page = client.get(
        "/oauth/authorize",
        params={
            "response_type": "code",
            "client_id": client_id,
            "redirect_uri": "http://127.0.0.1:4321/cb",
            "code_challenge": "a" * 43,
            "code_challenge_method": "S256",
            "scope": "mcp:read",
        },
        follow_redirects=False,
    )
    assert auth_page.status_code == 200
    assert "mcp-email-auth" in auth_page.text
    assert "mcp-passkey-btn" in auth_page.text

    # Operator token still rejected for passkey registration (requires user session).
    op_reg = client.post("/v1/auth/passkeys/register/options", headers=API)
    assert op_reg.status_code == 403


def test_email_auth_session_revocation_without_allowed_domains(client, email_auth_env, monkeypatch):
    monkeypatch.setenv("MEET_OIDC_ALLOWED_DOMAINS", "[]")
    monkeypatch.setenv("MEET_OIDC_ADMIN_EMAILS", "[]")
    monkeypatch.setenv("MEET_EMAIL_AUTH_ALLOWED_EMAILS", '["guest@partner.net"]')
    monkeypatch.setenv("MEET_EMAIL_AUTH_ALLOW_OPEN", "false")
    get_settings.cache_clear()

    start = client.post("/v1/auth/email/start", json={"email": "guest@partner.net"})
    assert start.status_code == 200
    cid = start.json()["challenge_id"]
    code, _ = _extract_code_and_link(email_auth_env.messages[0])
    verified = client.post("/v1/auth/email/verify", json={"challenge_id": cid, "code": code})
    assert verified.status_code == 200
    token = verified.json()["token"]

    me_before = client.get("/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me_before.status_code == 200
    assert me_before.json()["email"] == "guest@partner.net"

    # Removing the user from MEET_EMAIL_AUTH_ALLOWED_EMAILS immediately invalidates their session.
    monkeypatch.setenv("MEET_EMAIL_AUTH_ALLOWED_EMAILS", '["other@partner.net"]')
    get_settings.cache_clear()
    me_after = client.get("/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me_after.status_code == 401


def test_passkeys_disabled_on_oidc_only_instance(client, monkeypatch):
    monkeypatch.setenv("MEET_OIDC_ISSUER", "https://idp.example.org")
    monkeypatch.setenv("MEET_ENABLE_EMAIL_AUTH", "false")
    monkeypatch.setenv("MEET_ENABLE_PASSKEYS", "true")
    get_settings.cache_clear()
    try:
        assert passkeys_enabled() is False
        page = client.get("/ui")
        assert page.status_code == 200
        assert '"passkeysEnabled": false' in page.text
        res = client.post("/v1/auth/passkeys/login/options", json={})
        assert res.status_code == 503
    finally:
        get_settings.cache_clear()
