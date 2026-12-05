"""Shared FastAPI dependencies and serialization helpers for route modules."""

import secrets
from typing import Annotated

from fastapi import Depends, Header, HTTPException
from sqlalchemy.orm import Session

from wortlaut.database import session
from wortlaut.languages import effective_recording_language
from wortlaut.models import Recording
from wortlaut.oidc import (
    Principal,
    is_admin_email,
    verify_user_session_token,
)
from wortlaut.settings import get_settings

Db = Annotated[Session, Depends(session)]


def current_engine():
    import wortlaut.app as _app

    return _app.get_engine()


def bearer_value(authorization: str | None) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Bearer credential required")
    return authorization[7:]


def api_auth(authorization: Annotated[str | None, Header()] = None):
    token = bearer_value(authorization)
    if not secrets.compare_digest(
        token.encode(), get_settings().api_token.get_secret_value().encode()
    ):
        raise HTTPException(401, "Invalid API credential")


def user_auth(authorization: Annotated[str | None, Header()] = None) -> Principal:
    token = bearer_value(authorization)
    if secrets.compare_digest(token.encode(), get_settings().api_token.get_secret_value().encode()):
        return Principal(kind="operator", is_admin=True)
    session_principal = verify_user_session_token(token)
    if session_principal is not None:
        return session_principal
    if token.count(".") == 2 and not token.startswith("wortlaut-read-"):
        import wortlaut.app as _app

        claims = _app.verify_bearer_oidc_id_token(token)
        email = claims["email"].strip().lower()
        return Principal(
            kind="user",
            sub=claims["sub"],
            email=email,
            name=claims.get("name") or email,
            is_admin=is_admin_email(email),
        )
    raise HTTPException(401, "Invalid API or OIDC credential")


AuthPrincipal = Annotated[Principal, Depends(user_auth)]


def recording_json(recording: Recording) -> dict:
    return {
        "id": str(recording.id),
        "provider": recording.provider,
        "title": recording.title,
        "guest_name": recording.guest_name,
        "language": effective_recording_language(recording, get_settings()),
        "owner_email": recording.owner_email,
        "starts_at": recording.starts_at,
        "ends_at": recording.ends_at,
        "participation": recording.participation,
        "processing": recording.processing,
        "processing_error": recording.processing_error,
        "participation_reason": recording.participation_reason,
        "cancelled_at": recording.cancelled_at,
        "audio_deleted_at": recording.audio_deleted_at,
        "transcript_deleted_at": recording.transcript_deleted_at,
        "metadata_deleted_at": recording.metadata_deleted_at,
        "active_attempt_id": str(recording.active_attempt_id)
        if recording.active_attempt_id
        else None,
        "calendar_entry_id": str(recording.calendar_entry_id)
        if recording.calendar_entry_id
        else None,
        "calendar_conflict": recording.calendar_conflict,
        "recurrence_key": recording.recurrence_key,
    }
