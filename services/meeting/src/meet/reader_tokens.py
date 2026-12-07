"""Scoped per-recording Reader Token generation and verification."""

from __future__ import annotations

import hmac
import secrets
from datetime import UTC, datetime, timedelta

from meet.models import Recording
from meet.settings import derive_subkey, get_settings


def export_reader_token(recording: Recording) -> str | None:
    if (
        recording.export_reader_nonce is None
        or recording.transcript_deleted_at is not None
        or recording.processing_finished_at is None
        or datetime.now(UTC)
        >= recording.processing_finished_at
        + timedelta(days=get_settings().transcript_retention_days)
    ):
        return None
    # Domain separation and a per-recording nonce keep this credential limited
    # to export reads. Neither the API key nor a reader secret is stored in mail state.
    domain = f"meet.export.reader.v1:{recording.id}:{recording.export_reader_nonce}"
    signature = hmac.digest(derive_subkey(b"reader-token-v1"), domain.encode(), "sha256").hex()
    return "meet-read-" + signature


def chat_reader_token(recording: Recording) -> str | None:
    if (
        not recording.request_digest
        or recording.transcript_deleted_at is not None
        or recording.metadata_deleted_at is not None
    ):
        return None
    anchor = recording.processing_finished_at or recording.ends_at
    if anchor is not None and datetime.now(UTC) >= anchor + timedelta(
        days=get_settings().transcript_retention_days
    ):
        return None
    domain = f"meet.chat.reader.v1:{recording.id}:{recording.request_digest}"
    signature = hmac.digest(derive_subkey(b"reader-token-v1"), domain.encode(), "sha256").hex()
    return "meet-read-" + signature


def _legacy_reader_candidates(recording: Recording) -> list[str]:
    out: list[str] = []
    raw_api = get_settings().api_token.get_secret_value().encode()
    if recording.export_reader_nonce and recording.processing_finished_at is not None:
        dom = f"meet.export.reader.v1:{recording.id}:{recording.export_reader_nonce}"
        out.append("meet-read-" + hmac.digest(raw_api, dom.encode(), "sha256").hex())
    if recording.request_digest:
        dom = f"meet.chat.reader.v1:{recording.id}:{recording.request_digest}"
        out.append("meet-read-" + hmac.digest(raw_api, dom.encode(), "sha256").hex())
    return out


def verify_recording_reader_token(recording: Recording | None, token: str) -> bool:
    if recording is None or not token:
        return False
    clean = token.strip()
    prefix = f"meet-read-{recording.id}."
    if clean.lower().startswith(prefix.lower()):
        clean = "meet-read-" + clean.split(".", 1)[1]
    if recording.transcript_deleted_at is not None or recording.metadata_deleted_at is not None:
        return False
    candidates = [export_reader_token(recording), chat_reader_token(recording)]
    if any(c is not None for c in candidates):
        candidates.extend(_legacy_reader_candidates(recording))
    for candidate in candidates:
        if candidate is not None and secrets.compare_digest(clean.encode(), candidate.encode()):
            return True
    return False
