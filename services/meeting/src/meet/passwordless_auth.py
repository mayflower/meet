"""Passwordless authentication: Email Magic Link + 6-digit OTP and WebAuthn Passkeys."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid, parseaddr
from html import escape
from typing import Any
from urllib.parse import urlsplit

import webauthn
from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url
from webauthn.helpers.exceptions import (
    InvalidAuthenticationResponse,
    InvalidRegistrationResponse,
)
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria,
    AuthenticatorTransport,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from meet.audit import emit_audit_event
from meet.i18n import t as i18n_t
from meet.i18n import text_dir
from meet.languages import normalize_ui_locale
from meet.mail import transmit as smtp_transmit
from meet.models import EmailAuthChallenge, UserPasskey, WebAuthnChallenge
from meet.oidc import (
    Principal,
    has_any_auth_provider,
    is_admin_email,
    is_allowed_user_email,
    issue_user_session_token,
)
from meet.rate_limit import SlidingWindowRateLimiter
from meet.settings import Settings, derive_subkey, get_settings
from meet.validation import normalize_routable_email

_AUTH_LOGGER = logging.getLogger("meet.passwordless_auth")

EMAIL_AUTH_TTL_SECONDS = 600
EMAIL_AUTH_MAX_ATTEMPTS = 5
EMAIL_AUTH_RESEND_COOLDOWN_SECONDS = 60
EMAIL_AUTH_IP_LIMIT = 15
EMAIL_AUTH_ADDRESS_LIMIT = 5
WEBAUTHN_CHALLENGE_TTL_SECONDS = 300
MAX_PASSKEYS_PER_USER = 16

_OTP_RE = re.compile(r"^\d{6}$")
_IP_RATE_LIMITER = SlidingWindowRateLimiter(window_seconds=900.0, max_keys=2048)
_EMAIL_RATE_LIMITER = SlidingWindowRateLimiter(window_seconds=900.0, max_keys=2048)
_EMAIL_COOLDOWN_LIMITER = SlidingWindowRateLimiter(
    window_seconds=float(EMAIL_AUTH_RESEND_COOLDOWN_SECONDS),
    max_keys=2048,
)
_PASSKEY_IP_LIMITER = SlidingWindowRateLimiter(window_seconds=300.0, max_keys=2048)


def reset_passwordless_rate_limiters() -> None:
    """Clear in-memory rate limit buckets (used by tests)."""
    _IP_RATE_LIMITER.reset()
    _EMAIL_RATE_LIMITER.reset()
    _EMAIL_COOLDOWN_LIMITER.reset()
    _PASSKEY_IP_LIMITER.reset()


def email_auth_subject(email: str) -> str:
    """Deterministic subject identifier for an email-authenticated user."""
    clean = email.strip().lower()
    digest = hashlib.sha256(clean.encode("utf-8")).hexdigest()[:32]
    return f"email:{digest}"


def _default_display_name(email: str) -> str:
    local = email.strip().split("@", 1)[0]
    tokens = [tok for tok in re.split(r"[._+]+", local) if tok]
    if not tokens:
        return local or email
    return " ".join("-".join(seg.capitalize() for seg in tok.split("-") if seg) for tok in tokens)[
        :120
    ]


def _hmac_hash(purpose: bytes, value: str) -> str:
    key = derive_subkey(purpose)
    return hmac.new(key, value.encode("utf-8"), hashlib.sha256).hexdigest()


def is_email_auth_eligible(email: str | None, settings: Settings | None = None) -> bool:
    """Fail-closed eligibility check for passwordless email authentication."""
    cfg = settings or get_settings()
    if not cfg.email_auth_configured():
        return False
    clean = normalize_routable_email(email)
    if not clean:
        return False
    if is_admin_email(clean, cfg):
        return True
    allowed_emails = {e.strip().lower() for e in cfg.email_auth_allowed_emails if e.strip()}
    if clean in allowed_emails:
        return True
    allowed_domains = {d.strip().lower() for d in cfg.oidc_allowed_domains if d.strip()}
    if allowed_domains:
        domain = clean.rsplit("@", 1)[-1]
        return domain in allowed_domains
    return bool(cfg.email_auth_allow_open)


def passkeys_enabled(settings: Settings | None = None) -> bool:
    """True when WebAuthn passkeys can be registered and used on this instance.

    Passkeys are gated on passwordless email auth being enabled so that
    OIDC-only instances preserve their IdP Conditional Access, MFA, and
    session revocation policies as the sole authentication boundary.
    """
    cfg = settings or get_settings()
    return bool(cfg.enable_passkeys and cfg.email_auth_configured())


def _resolve_webauthn_rp(origin: str, settings: Settings) -> tuple[str, str, str]:
    parsed = urlsplit(origin.strip())
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    if not host or scheme not in ("http", "https"):
        raise HTTPException(400, "Invalid request origin for WebAuthn")
    is_local = host in ("localhost", "127.0.0.1", "::1")
    if scheme != "https" and not is_local:
        raise HTTPException(400, "WebAuthn requires an HTTPS origin")
    expected_origin = f"{scheme}://{parsed.netloc}"
    rp_id = (settings.passkey_rp_id or "").strip().lower() or host
    if host != rp_id and not host.endswith(f".{rp_id}"):
        raise HTTPException(400, "Request origin does not match configured WebAuthn RP ID")
    rp_name = (settings.passkey_rp_name or "").strip() or (
        settings.assistant_name or "mAIstack meet"
    )
    return rp_id, rp_name, expected_origin


def _build_email_auth_message(
    *,
    recipient_email: str,
    code: str,
    magic_link: str,
    locale: str,
    settings: Settings,
) -> EmailMessage:
    loc = normalize_ui_locale(locale, default=settings.default_locale)
    assistant = settings.assistant_name or "mAIstack meet"
    formatted_code = f"{code[:3]} {code[3:]}"
    ttl_minutes = EMAIL_AUTH_TTL_SECONDS // 60

    subject = i18n_t(
        loc,
        "email_auth.subject",
        code=formatted_code,
        assistant_name=assistant,
    )
    heading = i18n_t(loc, "email_auth.heading", assistant_name=assistant)
    intro = i18n_t(loc, "email_auth.intro", assistant_name=assistant, minutes=ttl_minutes)
    code_label = i18n_t(loc, "email_auth.code_label")
    button_label = i18n_t(loc, "email_auth.button_label", assistant_name=assistant)
    alt_link = i18n_t(loc, "email_auth.alt_link")
    ignore_note = i18n_t(loc, "email_auth.ignore_note")

    plain = (
        f"{heading}\n\n"
        f"{intro}\n\n"
        f"{code_label}: {formatted_code}\n\n"
        f"{button_label}:\n{magic_link}\n\n"
        f"{ignore_note}\n"
    )
    dir_attr = text_dir(loc)
    html_body = (
        f'<!doctype html><html lang="{escape(loc)}" dir="{dir_attr}">'
        '<body style="margin:0;padding:24px;background:#f5f5f4;'
        "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;"
        'color:#1c1917;">'
        '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" '
        'style="max-width:520px;margin:0 auto;background:#ffffff;'
        'border:1px solid #e7e5e4;border-radius:12px;">'
        '<tr><td style="padding:28px 28px 20px;">'
        '<h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:#111827;">'
        f"{escape(heading)}</h1>"
        '<p style="margin:0 0 20px;font-size:15px;line-height:1.5;color:#44403c;">'
        f"{escape(intro)}</p>"
        '<div style="margin:0 0 20px;padding:18px 16px;background:#f5f5f4;'
        'border:1px solid #e7e5e4;border-radius:10px;text-align:center;">'
        '<div style="font-size:12px;text-transform:uppercase;'
        'letter-spacing:0.08em;color:#57534e;margin-bottom:6px;">'
        f"{escape(code_label)}</div>"
        '<div style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;'
        'font-size:32px;font-weight:700;letter-spacing:0.18em;color:#1b4183;">'
        f"{escape(formatted_code)}</div></div>"
        '<div style="text-align:center;margin:0 0 20px;">'
        f'<a href="{escape(magic_link, quote=True)}" '
        'style="display:inline-block;padding:12px 24px;background:#205ea5;'
        "color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;"
        f'border-radius:8px;">{escape(button_label)}</a></div>'
        '<p style="margin:0 0 10px;font-size:12px;line-height:1.5;'
        f'color:#78716c;word-break:break-all;">{escape(alt_link)}<br>'
        f"{escape(magic_link)}</p>"
        '<p style="margin:16px 0 0;padding-top:14px;border-top:1px solid #e7e5e4;'
        f'font-size:12px;line-height:1.5;color:#78716c;">{escape(ignore_note)}</p>'
        "</td></tr></table></body></html>"
    )

    msg = EmailMessage()
    from_addr = parseaddr(settings.smtp_from)[1] or "meet@localhost"
    msg["From"] = formataddr((assistant, from_addr))
    msg["To"] = recipient_email
    msg["Date"] = formatdate(usegmt=True)
    msg_domain = from_addr.rsplit("@", 1)[-1] if "@" in from_addr else None
    msg["Message-ID"] = make_msgid(domain=msg_domain)
    msg["Subject"] = subject
    msg["Auto-Submitted"] = "auto-generated"
    msg.set_content(plain)
    msg.add_alternative(html_body, subtype="html")
    return msg


def _has_user_passkeys(db: Session, email: str) -> bool:
    return (
        db.scalar(
            select(UserPasskey.id)
            .where(func.lower(UserPasskey.owner_email) == email.strip().lower())
            .limit(1)
        )
        is not None
    )


def start_email_auth(
    db: Session,
    *,
    email: str,
    locale: str | None,
    origin: str,
    client_ip: str | None,
) -> dict[str, Any]:
    """Create a one-time email code + magic-link challenge and send it via SMTP.

    Returns an identical response shape for eligible and ineligible emails to prevent
    account enumeration.
    """
    settings = get_settings()
    if not settings.email_auth_configured():
        raise HTTPException(503, "Passwordless email sign-in is not configured on this instance")

    ip_key = (client_ip or "unknown").strip() or "unknown"
    ip_ok, ip_retry = _IP_RATE_LIMITER.check(ip_key, limit=EMAIL_AUTH_IP_LIMIT)
    if not ip_ok:
        raise HTTPException(
            429,
            f"Too many sign-in attempts. Retry in {ip_retry} seconds.",
            headers={"Retry-After": str(ip_retry)},
        )

    clean_email = normalize_routable_email(email)
    if not clean_email:
        raise HTTPException(422, "Please enter a valid email address")

    email_ok, email_retry = _EMAIL_RATE_LIMITER.check(clean_email, limit=EMAIL_AUTH_ADDRESS_LIMIT)
    if not email_ok:
        raise HTTPException(
            429,
            f"Too many sign-in codes requested. Retry in {email_retry} seconds.",
            headers={"Retry-After": str(email_retry)},
        )

    # Enforce per-email resend cooldown before the eligibility check so eligible and
    # ineligible addresses produce identical 429 timing/responses (no enumeration).
    cooldown_ok, cooldown_retry = _EMAIL_COOLDOWN_LIMITER.check(clean_email, limit=1)
    if not cooldown_ok:
        raise HTTPException(
            429,
            f"Please wait {cooldown_retry} seconds before requesting another code.",
            headers={"Retry-After": str(cooldown_retry)},
        )

    now = datetime.now(UTC)
    ip_hash = hashlib.sha256(ip_key.encode("utf-8")).hexdigest()

    if not is_email_auth_eligible(clean_email, settings):
        emit_audit_event("email_auth_denied", email=clean_email, reason="policy")
        return {
            "challenge_id": str(uuid.uuid4()),
            "expires_in": EMAIL_AUTH_TTL_SECONDS,
            "cooldown_seconds": EMAIL_AUTH_RESEND_COOLDOWN_SECONDS,
        }

    # Enforce per-email resend cooldown using the most recent active challenge.
    cooldown_cutoff = now - timedelta(seconds=EMAIL_AUTH_RESEND_COOLDOWN_SECONDS)
    recent = db.scalar(
        select(EmailAuthChallenge)
        .where(
            EmailAuthChallenge.email == clean_email,
            EmailAuthChallenge.consumed_at.is_(None),
            EmailAuthChallenge.created_at > cooldown_cutoff,
        )
        .order_by(EmailAuthChallenge.created_at.desc())
        .limit(1)
    )
    if recent is not None:
        elapsed = max(0, int((now - recent.created_at).total_seconds()))
        remaining = max(1, EMAIL_AUTH_RESEND_COOLDOWN_SECONDS - elapsed)
        raise HTTPException(
            429,
            f"Please wait {remaining} seconds before requesting another code.",
            headers={"Retry-After": str(remaining)},
        )

    challenge_id = uuid.uuid4()
    code = f"{secrets.randbelow(1_000_000):06d}"
    link_token = secrets.token_urlsafe(32)
    row = EmailAuthChallenge(
        id=challenge_id,
        email=clean_email,
        code_hash=_hmac_hash(b"email-auth-code-v1", f"{challenge_id}:{code}"),
        link_token_hash=_hmac_hash(b"email-auth-link-v1", f"{challenge_id}:{link_token}"),
        attempts=0,
        expires_at=now + timedelta(seconds=EMAIL_AUTH_TTL_SECONDS),
        requested_ip_hash=ip_hash,
        created_at=now,
    )
    db.add(row)
    db.commit()

    clean_origin = origin.rstrip("/")
    magic_link = f"{clean_origin}/auth/email#c={challenge_id}&t={link_token}"
    msg = _build_email_auth_message(
        recipient_email=clean_email,
        code=code,
        magic_link=magic_link,
        locale=locale or settings.default_locale,
        settings=settings,
    )
    outcome, smtp_code, smtp_err = smtp_transmit(msg, clean_email)
    if outcome != "accepted":
        row.consumed_at = now
        db.commit()
        _AUTH_LOGGER.warning(
            "Email auth SMTP delivery failed: outcome=%s code=%s err=%s",
            outcome,
            smtp_code,
            smtp_err,
        )
        raise HTTPException(503, "Sign-in email could not be delivered right now")

    emit_audit_event("email_auth_requested", email=clean_email)
    return {
        "challenge_id": str(challenge_id),
        "expires_in": EMAIL_AUTH_TTL_SECONDS,
        "cooldown_seconds": EMAIL_AUTH_RESEND_COOLDOWN_SECONDS,
    }


def verify_email_auth(
    db: Session,
    *,
    challenge_id: str,
    code: str | None = None,
    token: str | None = None,
    client_ip: str | None = None,
) -> dict[str, Any]:
    """Verify either a 6-digit email OTP or a magic-link token and issue a user session."""
    settings = get_settings()
    if not settings.email_auth_configured():
        raise HTTPException(503, "Passwordless email sign-in is not configured on this instance")

    ip_key = f"verify:{(client_ip or 'unknown').strip() or 'unknown'}"
    ip_ok, ip_retry = _IP_RATE_LIMITER.check(ip_key, limit=30)
    if not ip_ok:
        raise HTTPException(
            429,
            f"Too many verification attempts. Retry in {ip_retry} seconds.",
            headers={"Retry-After": str(ip_retry)},
        )

    try:
        cid = uuid.UUID(challenge_id.strip())
    except ValueError:
        raise HTTPException(401, "Invalid or expired sign-in code") from None

    clean_code = re.sub(r"[\s-]+", "", (code or "").strip())
    clean_token = (token or "").strip()
    if not clean_code and not clean_token:
        raise HTTPException(422, "Provide either code or token")

    now = datetime.now(UTC)
    row = db.scalar(
        select(EmailAuthChallenge).where(EmailAuthChallenge.id == cid).with_for_update()
    )
    if (
        row is None
        or row.consumed_at is not None
        or row.expires_at <= now
        or row.attempts >= EMAIL_AUTH_MAX_ATTEMPTS
    ):
        raise HTTPException(401, "Invalid or expired sign-in code")

    matched = False
    if clean_code:
        if _OTP_RE.fullmatch(clean_code):
            expected = _hmac_hash(b"email-auth-code-v1", f"{row.id}:{clean_code}")
            matched = secrets.compare_digest(expected, row.code_hash)
    elif clean_token:
        expected = _hmac_hash(b"email-auth-link-v1", f"{row.id}:{clean_token}")
        matched = secrets.compare_digest(expected, row.link_token_hash)

    if not matched:
        row.attempts += 1
        if row.attempts >= EMAIL_AUTH_MAX_ATTEMPTS:
            row.consumed_at = now
        db.commit()
        emit_audit_event("email_auth_failed", email=row.email, attempts=row.attempts)
        raise HTTPException(401, "Invalid or expired sign-in code")

    if not is_email_auth_eligible(row.email, settings):
        row.consumed_at = now
        db.commit()
        emit_audit_event("email_auth_denied", email=row.email, reason="policy_revoked")
        raise HTTPException(403, "This account is no longer permitted to sign in")

    row.consumed_at = now
    db.commit()

    sub = email_auth_subject(row.email)
    display_name = _default_display_name(row.email)
    session_token, payload = issue_user_session_token(
        sub=sub,
        email=row.email,
        name=display_name,
    )
    emit_audit_event("email_auth_succeeded", email=row.email)
    return {
        "token": session_token,
        "expires_at": payload["exp"],
        "user": {
            "sub": payload["sub"],
            "email": payload["email"],
            "name": payload["name"],
            "is_admin": payload["is_admin"],
        },
        "has_passkeys": _has_user_passkeys(db, row.email),
    }


def _parse_transports(raw: list[str] | None) -> list[AuthenticatorTransport]:
    out: list[AuthenticatorTransport] = []
    for item in raw or []:
        try:
            out.append(AuthenticatorTransport(str(item)))
        except ValueError:
            continue
    return out


def _serialize_passkey(row: UserPasskey) -> dict[str, Any]:
    return {
        "id": str(row.id),
        "device_label": row.device_label or "Passkey",
        "transports": list(row.transports or []),
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "last_used_at": row.last_used_at.isoformat() if row.last_used_at else None,
    }


def list_user_passkeys(db: Session, principal: Principal) -> list[dict[str, Any]]:
    if principal.kind != "user" or not principal.email:
        raise HTTPException(403, "User account session required")
    clean_email = principal.email.strip().lower()
    rows = db.scalars(
        select(UserPasskey)
        .where(func.lower(UserPasskey.owner_email) == clean_email)
        .order_by(UserPasskey.created_at.desc())
    ).all()
    return [_serialize_passkey(r) for r in rows]


def delete_user_passkey(db: Session, principal: Principal, passkey_id: uuid.UUID) -> bool:
    if principal.kind != "user" or not principal.email:
        raise HTTPException(403, "User account session required")
    clean_email = principal.email.strip().lower()
    row = db.scalar(
        select(UserPasskey).where(
            UserPasskey.id == passkey_id,
            func.lower(UserPasskey.owner_email) == clean_email,
        )
    )
    if row is None:
        return False
    db.delete(row)
    db.commit()
    emit_audit_event("passkey_deleted", email=clean_email, passkey_id=str(passkey_id))
    return True


def begin_passkey_registration(
    db: Session,
    principal: Principal,
    *,
    origin: str,
) -> dict[str, Any]:
    settings = get_settings()
    if not passkeys_enabled(settings):
        raise HTTPException(503, "Passkeys are not enabled on this instance")
    if principal.kind != "user" or not principal.email:
        raise HTTPException(403, "Sign in with a user account before registering a passkey")

    clean_email = principal.email.strip().lower()
    existing = db.scalars(
        select(UserPasskey).where(func.lower(UserPasskey.owner_email) == clean_email)
    ).all()
    if len(existing) >= MAX_PASSKEYS_PER_USER:
        raise HTTPException(400, f"Maximum of {MAX_PASSKEYS_PER_USER} passkeys reached")

    rp_id, rp_name, _expected_origin = _resolve_webauthn_rp(origin, settings)
    user_handle = hashlib.sha256(f"meet-passkey-uid:{clean_email}".encode()).digest()
    challenge_bytes = secrets.token_bytes(32)
    exclude = [
        PublicKeyCredentialDescriptor(
            id=row.credential_id,
            transports=_parse_transports(row.transports),
        )
        for row in existing
    ]
    options = webauthn.generate_registration_options(
        rp_id=rp_id,
        rp_name=rp_name,
        user_id=user_handle,
        user_name=clean_email,
        user_display_name=(principal.name or _default_display_name(clean_email))[:120],
        challenge=challenge_bytes,
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.REQUIRED,
            user_verification=UserVerificationRequirement.PREFERRED,
        ),
        exclude_credentials=exclude,
    )
    now = datetime.now(UTC)
    chal = WebAuthnChallenge(
        id=uuid.uuid4(),
        kind="register",
        owner_email=clean_email,
        challenge=challenge_bytes,
        expires_at=now + timedelta(seconds=WEBAUTHN_CHALLENGE_TTL_SECONDS),
        created_at=now,
    )
    db.add(chal)
    db.commit()
    return {
        "challenge_id": str(chal.id),
        "options": json.loads(webauthn.options_to_json(options)),
    }


def finish_passkey_registration(
    db: Session,
    principal: Principal,
    *,
    challenge_id: str,
    credential: dict[str, Any],
    device_label: str | None,
    origin: str,
) -> dict[str, Any]:
    settings = get_settings()
    if not passkeys_enabled(settings):
        raise HTTPException(503, "Passkeys are not enabled on this instance")
    if principal.kind != "user" or not principal.email:
        raise HTTPException(403, "Sign in with a user account before registering a passkey")

    clean_email = principal.email.strip().lower()
    try:
        cid = uuid.UUID(challenge_id.strip())
    except ValueError:
        raise HTTPException(400, "Invalid registration challenge") from None

    now = datetime.now(UTC)
    chal = db.scalar(select(WebAuthnChallenge).where(WebAuthnChallenge.id == cid).with_for_update())
    if (
        chal is None
        or chal.kind != "register"
        or chal.owner_email != clean_email
        or chal.consumed_at is not None
        or chal.expires_at <= now
    ):
        raise HTTPException(400, "Registration challenge expired or invalid")

    rp_id, _rp_name, expected_origin = _resolve_webauthn_rp(origin, settings)
    try:
        verified = webauthn.verify_registration_response(
            credential=credential,
            expected_challenge=chal.challenge,
            expected_rp_id=rp_id,
            expected_origin=expected_origin,
        )
    except InvalidRegistrationResponse, ValueError, KeyError, TypeError:
        chal.consumed_at = now
        db.commit()
        raise HTTPException(400, "Passkey registration verification failed") from None

    chal.consumed_at = now
    duplicate = db.scalar(
        select(UserPasskey.id).where(UserPasskey.credential_id == verified.credential_id)
    )
    if duplicate is not None:
        db.commit()
        raise HTTPException(409, "This passkey is already registered")

    raw_response = credential.get("response") if isinstance(credential, dict) else None
    raw_transports = raw_response.get("transports") if isinstance(raw_response, dict) else None
    transports = [
        str(tr)[:32]
        for tr in (raw_transports if isinstance(raw_transports, list) else [])
        if isinstance(tr, str) and tr.strip()
    ][:8]
    clean_label = " ".join((device_label or "").split())[:120] or "Passkey"
    owner_sub = principal.sub or email_auth_subject(clean_email)
    row = UserPasskey(
        id=uuid.uuid4(),
        owner_email=clean_email,
        owner_sub=owner_sub,
        credential_id=verified.credential_id,
        public_key=verified.credential_public_key,
        sign_count=int(verified.sign_count),
        transports=transports,
        device_label=clean_label,
        created_at=now,
    )
    db.add(row)
    db.commit()
    emit_audit_event("passkey_registered", email=clean_email, passkey_id=str(row.id))
    return _serialize_passkey(row)


def begin_passkey_login(
    db: Session,
    *,
    origin: str,
    client_ip: str | None,
) -> dict[str, Any]:
    settings = get_settings()
    if not passkeys_enabled(settings):
        raise HTTPException(503, "Passkeys are not enabled on this instance")

    ip_key = f"pk-begin:{(client_ip or 'unknown').strip() or 'unknown'}"
    ok, retry = _PASSKEY_IP_LIMITER.check(ip_key, limit=30)
    if not ok:
        raise HTTPException(
            429,
            f"Too many passkey requests. Retry in {retry} seconds.",
            headers={"Retry-After": str(retry)},
        )

    rp_id, _rp_name, _expected_origin = _resolve_webauthn_rp(origin, settings)
    # Discoverable passkey challenge (empty allowCredentials) prevents account enumeration
    # and enables browser Conditional UI autofill without requiring an email first.
    challenge_bytes = secrets.token_bytes(32)
    options = webauthn.generate_authentication_options(
        rp_id=rp_id,
        challenge=challenge_bytes,
        allow_credentials=None,
        user_verification=UserVerificationRequirement.PREFERRED,
    )
    now = datetime.now(UTC)
    chal = WebAuthnChallenge(
        id=uuid.uuid4(),
        kind="login",
        owner_email=None,
        challenge=challenge_bytes,
        expires_at=now + timedelta(seconds=WEBAUTHN_CHALLENGE_TTL_SECONDS),
        created_at=now,
    )
    db.add(chal)
    db.commit()
    return {
        "challenge_id": str(chal.id),
        "options": json.loads(webauthn.options_to_json(options)),
    }


def finish_passkey_login(
    db: Session,
    *,
    challenge_id: str,
    credential: dict[str, Any],
    origin: str,
    client_ip: str | None,
) -> dict[str, Any]:
    settings = get_settings()
    if not passkeys_enabled(settings):
        raise HTTPException(503, "Passkeys are not enabled on this instance")

    ip_key = f"pk-verify:{(client_ip or 'unknown').strip() or 'unknown'}"
    ok, retry = _PASSKEY_IP_LIMITER.check(ip_key, limit=30)
    if not ok:
        raise HTTPException(
            429,
            f"Too many passkey verification attempts. Retry in {retry} seconds.",
            headers={"Retry-After": str(retry)},
        )

    try:
        cid = uuid.UUID(challenge_id.strip())
    except ValueError:
        raise HTTPException(401, "Invalid or expired passkey challenge") from None

    now = datetime.now(UTC)
    chal = db.scalar(select(WebAuthnChallenge).where(WebAuthnChallenge.id == cid).with_for_update())
    if (
        chal is None
        or chal.kind != "login"
        or chal.consumed_at is not None
        or chal.expires_at <= now
    ):
        raise HTTPException(401, "Invalid or expired passkey challenge")

    raw_id = credential.get("rawId") or credential.get("id") if isinstance(credential, dict) else ""
    if not isinstance(raw_id, str) or not raw_id.strip():
        chal.consumed_at = now
        db.commit()
        raise HTTPException(401, "Invalid passkey credential")
    try:
        cred_bytes = base64url_to_bytes(raw_id)
    except ValueError:
        chal.consumed_at = now
        db.commit()
        raise HTTPException(401, "Invalid passkey credential identifier") from None

    passkey = db.scalar(
        select(UserPasskey).where(UserPasskey.credential_id == cred_bytes).with_for_update()
    )
    if passkey is None:
        chal.consumed_at = now
        db.commit()
        emit_audit_event("passkey_login_failed", reason="unknown_credential")
        raise HTTPException(401, "Passkey not recognized")

    rp_id, _rp_name, expected_origin = _resolve_webauthn_rp(origin, settings)
    try:
        verified = webauthn.verify_authentication_response(
            credential=credential,
            expected_challenge=chal.challenge,
            expected_rp_id=rp_id,
            expected_origin=expected_origin,
            credential_public_key=passkey.public_key,
            credential_current_sign_count=passkey.sign_count,
        )
    except InvalidAuthenticationResponse, ValueError, KeyError, TypeError:
        chal.consumed_at = now
        db.commit()
        emit_audit_event("passkey_login_failed", email=passkey.owner_email, reason="verify_failed")
        raise HTTPException(401, "Passkey verification failed") from None

    chal.consumed_at = now
    clean_email = passkey.owner_email.strip().lower()
    allowed = (
        is_allowed_user_email(clean_email)
        if has_any_auth_provider(settings)
        else is_email_auth_eligible(clean_email, settings)
    )
    if not allowed:
        db.commit()
        emit_audit_event("passkey_login_denied", email=clean_email, reason="policy_revoked")
        raise HTTPException(403, "This account is no longer permitted to sign in")

    if verified.new_sign_count > passkey.sign_count:
        passkey.sign_count = int(verified.new_sign_count)
    passkey.last_used_at = now
    db.commit()

    session_token, payload = issue_user_session_token(
        sub=passkey.owner_sub or email_auth_subject(clean_email),
        email=clean_email,
        name=_default_display_name(clean_email),
    )
    emit_audit_event(
        "passkey_login_succeeded",
        email=clean_email,
        credential_id=bytes_to_base64url(passkey.credential_id)[:16],
    )
    return {
        "token": session_token,
        "expires_at": payload["exp"],
        "user": {
            "sub": payload["sub"],
            "email": payload["email"],
            "name": payload["name"],
            "is_admin": payload["is_admin"],
        },
        "has_passkeys": True,
    }
