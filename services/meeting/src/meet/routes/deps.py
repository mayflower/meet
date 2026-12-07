"""Shared FastAPI dependencies and serialization helpers for route modules."""

import secrets
from typing import Annotated

from fastapi import Depends, Header, HTTPException
from sqlalchemy.orm import Session

from meet import database as database_mod
from meet.auth import AuthError, authenticate_bearer, extract_bearer_token
from meet.database import session
from meet.languages import effective_recording_language
from meet.models import Recording
from meet.oidc import Principal
from meet.settings import get_settings

Db = Annotated[Session, Depends(session)]


def current_engine():
    return database_mod.get_engine()


def bearer_value(authorization: str | None) -> str:
    try:
        return extract_bearer_token(authorization)
    except AuthError as exc:
        raise HTTPException(exc.http_status, exc.detail) from None


def api_auth(authorization: Annotated[str | None, Header()] = None):
    token = bearer_value(authorization)
    if not secrets.compare_digest(
        token.encode(), get_settings().api_token.get_secret_value().encode()
    ):
        raise HTTPException(401, "Invalid API credential")


def user_auth(authorization: Annotated[str | None, Header()] = None) -> Principal:
    try:
        return authenticate_bearer(authorization).principal
    except AuthError as exc:
        raise HTTPException(exc.http_status, exc.detail) from None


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
