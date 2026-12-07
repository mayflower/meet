"""Unified Bearer credential authentication for REST, reader links, and MCP."""

from __future__ import annotations

import hashlib
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from meet import oidc as oidc_mod
from meet.models import McpOAuthGrant, Recording
from meet.oidc import (
    Principal,
    can_access_recording,
    is_admin_email,
    is_allowed_user_email,
    verify_user_session_token,
)
from meet.reader_tokens import verify_recording_reader_token
from meet.settings import get_settings

MCP_SCOPES: tuple[str, ...] = ("mcp:read", "mcp:write")
MCP_ACCESS_TOKEN_PREFIX = "meet-mcp-at-"  # noqa: S105

AuthErrorCode = Literal[
    "missing_bearer",
    "invalid_token",
    "user_revoked",
    "insufficient_scope",
]


@dataclass(frozen=True)
class AuthResult:
    """Resolved principal and credential metadata for an authenticated Bearer request."""

    principal: Principal
    scopes: frozenset[str] = frozenset(MCP_SCOPES)
    grant_id: uuid.UUID | None = None


class AuthError(Exception):
    """Typed authentication failure translated by REST and MCP adapters."""

    def __init__(
        self,
        code: AuthErrorCode,
        detail: str,
        *,
        error_description: str | None = None,
        http_status: int = 401,
    ) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.error_description = error_description
        self.http_status = http_status


def _token_hash(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def extract_bearer_token(authorization: str | None, *, strip: bool = False) -> str:
    """Extract the raw Bearer credential from an Authorization header."""
    if not authorization or not authorization.startswith("Bearer "):
        raise AuthError("missing_bearer", "Bearer credential required")
    token = authorization[7:]
    if strip:
        token = token.strip()
        if not token:
            raise AuthError("missing_bearer", "Bearer credential required")
    return token


def _authenticate_mcp_grant(
    db: Session,
    token: str,
    *,
    required_scope: str | None,
    touch_grant: bool,
) -> AuthResult:
    now = datetime.now(UTC)
    grant = db.scalar(
        select(McpOAuthGrant).where(McpOAuthGrant.access_token_hash == _token_hash(token))
    )
    if grant is None or grant.revoked_at is not None or grant.access_expires_at <= now:
        raise AuthError(
            "invalid_token",
            "Invalid or expired MCP access token",
            error_description="Access token expired or revoked",
        )
    scopes = frozenset(grant.scopes or ["mcp:read"])
    if required_scope and required_scope not in scopes:
        raise AuthError(
            "insufficient_scope",
            f"Insufficient scope: {required_scope}",
            error_description=f"Scope {required_scope} is required",
        )
    if grant.is_operator:
        principal = Principal(kind="operator", is_admin=True)
    else:
        if not grant.owner_email or not is_allowed_user_email(grant.owner_email):
            raise AuthError(
                "user_revoked",
                "MCP user is no longer authorized",
                error_description="User authorization revoked",
            )
        clean_email = grant.owner_email.strip().lower()
        principal = Principal(
            kind="user",
            sub=grant.owner_sub,
            email=clean_email,
            name=grant.owner_name or clean_email,
            is_admin=is_admin_email(clean_email),
        )
    if touch_grant and (
        grant.last_used_at is None or (now - grant.last_used_at).total_seconds() >= 60
    ):
        grant.last_used_at = now
        db.commit()
    return AuthResult(principal=principal, scopes=scopes, grant_id=grant.id)


def authenticate_bearer(
    authorization: str | None,
    *,
    db: Session | None = None,
    recording: Recording | None = None,
    allow_reader: bool = False,
    allow_mcp: bool = False,
    required_mcp_scope: str | None = None,
    touch_grant: bool = False,
    strip_token: bool = False,
) -> AuthResult:
    """Resolve any supported Bearer credential into a single AuthResult."""
    token = extract_bearer_token(authorization, strip=strip_token)
    settings = get_settings()

    if secrets.compare_digest(
        token.encode("utf-8"),
        settings.api_token.get_secret_value().encode("utf-8"),
    ):
        return AuthResult(
            principal=Principal(kind="operator", is_admin=True),
            scopes=frozenset(MCP_SCOPES),
        )

    if allow_reader and verify_recording_reader_token(recording, token):
        return AuthResult(
            principal=Principal(kind="reader", recording_id=recording.id if recording else None),
            scopes=frozenset(),
        )

    if allow_mcp and db is not None and token.startswith(MCP_ACCESS_TOKEN_PREFIX):
        return _authenticate_mcp_grant(
            db,
            token,
            required_scope=required_mcp_scope,
            touch_grant=touch_grant,
        )

    session_principal = verify_user_session_token(token)
    if session_principal is not None:
        return AuthResult(principal=session_principal, scopes=frozenset(MCP_SCOPES))

    if token.count(".") == 2 and not token.startswith("meet-read-"):
        try:
            claims = oidc_mod.verify_bearer_oidc_id_token(token)
        except HTTPException as exc:
            raise AuthError(
                "invalid_token",
                str(exc.detail),
                error_description=str(exc.detail),
                http_status=exc.status_code,
            ) from None
        email = claims["email"].strip().lower()
        return AuthResult(
            principal=Principal(
                kind="user",
                sub=claims["sub"],
                email=email,
                name=claims.get("name") or email,
                is_admin=is_admin_email(email),
            ),
            scopes=frozenset(MCP_SCOPES),
        )

    raise AuthError(
        "invalid_token",
        "Invalid API or OIDC credential",
        error_description="Unrecognized Bearer token",
    )


def authenticate_recording_access(
    db: Session,
    recording_id: uuid.UUID,
    authorization: str | None,
) -> tuple[Recording, Principal]:
    """Authenticate a recording-scoped request across operator, reader, MCP, session, or OIDC."""
    recording = db.get(Recording, recording_id)
    try:
        auth = authenticate_bearer(
            authorization,
            db=db,
            recording=recording,
            allow_reader=True,
            allow_mcp=True,
            required_mcp_scope="mcp:read",
        )
    except AuthError as exc:
        raise HTTPException(exc.http_status, exc.detail) from None
    if recording is None or not can_access_recording(db, auth.principal, recording):
        raise HTTPException(404, "Recording not found")
    return recording, auth.principal
