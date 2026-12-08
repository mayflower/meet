import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, TSVECTOR
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class Recording(Base):
    __tablename__ = "recordings"
    __table_args__ = (
        UniqueConstraint("calendar_entry_id", "recurrence_key"),
        CheckConstraint(
            "provider IN ('webex', 'google_meet', 'teams', 'zoom')", name="recordings_provider"
        ),
        Index("ix_recordings_start_id", "starts_at", "id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    idempotency_key: Mapped[str] = mapped_column(String(200), unique=True)
    request_digest: Mapped[str] = mapped_column(String(64))
    meeting_url: Mapped[str] = mapped_column(String(2048))
    provider: Mapped[str] = mapped_column(String(32), default="webex", server_default="webex")
    title: Mapped[str | None] = mapped_column(String(200))
    guest_name: Mapped[str | None] = mapped_column(String(120))
    owner_sub: Mapped[str | None] = mapped_column(String(256), index=True)
    owner_email: Mapped[str | None] = mapped_column(String(320), index=True)
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    ends_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    participation: Mapped[str] = mapped_column(String(32), default="scheduled")
    processing: Mapped[str] = mapped_column(String(32), default="pending")
    active_attempt_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    participation_reason: Mapped[str | None] = mapped_column(String(64))
    audio_closed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    processing_finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    processing_error: Mapped[str | None] = mapped_column(String(64))
    audio_deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    transcript_deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    metadata_deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    export_reader_nonce: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    calendar_entry_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("calendar_entries.id"))
    calendar_conflict: Mapped[bool] = mapped_column(Boolean, default=False)
    recurrence_key: Mapped[str | None] = mapped_column(String(100))
    protocol_meta: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")


class CalendarEntry(Base):
    __tablename__ = "calendar_entries"
    __table_args__ = (UniqueConstraint("mailbox", "uid", "organizer", "recurrence_key"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    mailbox: Mapped[str] = mapped_column(String(200))
    uid: Mapped[str] = mapped_column(String(512))
    organizer: Mapped[str] = mapped_column(String(320))
    recurrence_key: Mapped[str] = mapped_column(String(100), default="")
    recurrence_anchor: Mapped[str | None] = mapped_column(String(512))
    sequence: Mapped[int] = mapped_column(Integer)
    dtstamp: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    digest: Mapped[str] = mapped_column(String(64))
    original: Mapped[str] = mapped_column(String)
    status: Mapped[str] = mapped_column(String(32))
    reason: Mapped[str | None] = mapped_column(String(64))
    conflict_digest: Mapped[str | None] = mapped_column(String(64))


class MailCursor(Base):
    __tablename__ = "mail_cursors"

    mailbox: Mapped[str] = mapped_column(String(200), primary_key=True)
    uidvalidity: Mapped[int] = mapped_column(BigInteger)
    last_uid: Mapped[int] = mapped_column(BigInteger, default=0)


class MailImport(Base):
    __tablename__ = "mail_imports"
    __table_args__ = (UniqueConstraint("mailbox", "uidvalidity", "message_uid"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    mailbox: Mapped[str] = mapped_column(String(200))
    uidvalidity: Mapped[int] = mapped_column(BigInteger)
    message_uid: Mapped[int] = mapped_column(BigInteger)
    result: Mapped[list] = mapped_column(JSONB)


class Delivery(Base):
    __tablename__ = "deliveries"

    recording_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("recordings.id"), primary_key=True)
    message_id: Mapped[str] = mapped_column(String(300), unique=True)
    status: Mapped[str] = mapped_column(String(32), default="pending")
    recipients: Mapped[list] = mapped_column(JSONB)
    accepted_recipients: Mapped[list] = mapped_column(JSONB, default=list)
    refused_codes: Mapped[dict] = mapped_column(JSONB, default=dict)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    error: Mapped[str | None] = mapped_column(String(64))
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class DeliveryRecipient(Base):
    __tablename__ = "delivery_recipients"
    __table_args__ = (
        UniqueConstraint("message_id", name="uq_delivery_recipients_message_id"),
        UniqueConstraint(
            "recording_id",
            "recipient_email",
            name="uq_delivery_recipients_recording_email",
        ),
        CheckConstraint(
            "recipient_class IN ('internal', 'external')",
            name="ck_delivery_recipients_class",
        ),
        CheckConstraint(
            "source IN ('inviter', 'result_recipient')",
            name="ck_delivery_recipients_source",
        ),
        CheckConstraint(
            "status IN ('pending', 'sending', 'delivered', 'failed', 'delivery_unknown')",
            name="ck_delivery_recipients_status",
        ),
        Index("ix_delivery_recipients_recording_id", "recording_id"),
        Index(
            "ix_delivery_recipients_active",
            "status",
            "retry_at",
            postgresql_where=text("status IN ('pending', 'sending')"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    recording_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("deliveries.recording_id", ondelete="CASCADE")
    )
    recipient_email: Mapped[str] = mapped_column(String(320))
    recipient_class: Mapped[str] = mapped_column(String(16))
    source: Mapped[str] = mapped_column(String(32))
    message_id: Mapped[str] = mapped_column(String(300))
    status: Mapped[str] = mapped_column(String(32), default="pending", server_default="pending")
    attempts: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    smtp_code: Mapped[int | None] = mapped_column(Integer, nullable=True)
    error: Mapped[str | None] = mapped_column(String(64), nullable=True)
    sending_started_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Attempt(Base):
    __tablename__ = "attempts"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    recording_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("recordings.id"), index=True)
    credential_hash: Mapped[str] = mapped_column(String(64))
    credential_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    worker_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    audio_connection_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    audio_ingest_tokens: Mapped[float] = mapped_column(Float, default=0, server_default="0")
    audio_ingest_refilled_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    end_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    diagnostics: Mapped[dict] = mapped_column(JSONB, default=dict)
    job_name: Mapped[str | None] = mapped_column(String(63), unique=True)
    job_uid: Mapped[str | None] = mapped_column(String(64))
    pod_uids: Mapped[list] = mapped_column(JSONB, default=list)
    process_ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    secret_deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    job_create_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AudioStream(Base):
    __tablename__ = "audio_streams"
    __table_args__ = (
        UniqueConstraint("attempt_id", "stream_id", "epoch"),
        Index(
            "ix_audio_streams_active_attempt",
            "attempt_id",
            postgresql_where=text("final_sample IS NULL"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    attempt_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("attempts.id"), index=True)
    stream_id: Mapped[uuid.UUID] = mapped_column(Uuid)
    epoch: Mapped[uuid.UUID] = mapped_column(Uuid)
    contract: Mapped[dict] = mapped_column(JSONB)
    final_sample: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    last_sequence: Mapped[int | None] = mapped_column(Integer, nullable=True)
    scan_sample: Mapped[int] = mapped_column(BigInteger, default=0)
    scan_complete: Mapped[bool] = mapped_column(Boolean, default=False)
    last_scanned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    scan_retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AudioChunk(Base):
    __tablename__ = "audio_chunks"
    __table_args__ = (
        UniqueConstraint("stream_id", "sequence"),
        Index("ix_audio_chunks_stream_start", "stream_id", "start_sample"),
    )

    id: Mapped[str] = mapped_column(String(256), primary_key=True)
    stream_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("audio_streams.id"), index=True)
    sequence: Mapped[int] = mapped_column(Integer)
    start_sample: Mapped[int] = mapped_column(BigInteger)
    sample_count: Mapped[int] = mapped_column(Integer)
    checksum: Mapped[str] = mapped_column(String(64))
    contract: Mapped[dict] = mapped_column(JSONB)
    object_key: Mapped[str] = mapped_column(String(512), unique=True)
    object_size: Mapped[int] = mapped_column(Integer)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    read_failures: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    processing_error: Mapped[str | None] = mapped_column(String(64))
    accepted_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC)
    )


class AudioControl(Base):
    __tablename__ = "audio_controls"
    __table_args__ = (Index("ix_audio_controls_stream_start", "stream_id", "start_sample"),)

    id: Mapped[str] = mapped_column(String(300), primary_key=True)
    stream_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("audio_streams.id"), index=True)
    kind: Mapped[str] = mapped_column(String(16))
    sequence: Mapped[int | None] = mapped_column(Integer)
    start_sample: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    contract: Mapped[dict] = mapped_column(JSONB)


class AsrJob(Base):
    __tablename__ = "asr_jobs"
    __table_args__ = (UniqueConstraint("stream_id", "core_start", "core_end"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    stream_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("audio_streams.id"), index=True)
    start_sample: Mapped[int] = mapped_column(BigInteger)
    end_sample: Mapped[int] = mapped_column(BigInteger)
    core_start: Mapped[int] = mapped_column(BigInteger)
    core_end: Mapped[int] = mapped_column(BigInteger)
    binding: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    claimed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    error: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class TranscriptSegment(Base):
    __tablename__ = "transcript_segments"

    id: Mapped[str] = mapped_column(ForeignKey("asr_jobs.id"), primary_key=True)
    result: Mapped[dict] = mapped_column(JSONB)


class CalendarConnection(Base):
    __tablename__ = "calendar_connections"
    __table_args__ = (
        UniqueConstraint(
            "owner_email",
            "provider",
            "account_email",
            name="uq_calendar_connections_owner_provider",
        ),
        CheckConstraint(
            "provider IN ('google', 'microsoft')",
            name="calendar_connections_provider",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_sub: Mapped[str | None] = mapped_column(String(256), index=True)
    owner_email: Mapped[str] = mapped_column(String(320), index=True)
    provider: Mapped[str] = mapped_column(String(32))
    account_email: Mapped[str] = mapped_column(String(320))
    encrypted_refresh_token: Mapped[str] = mapped_column(String)
    encrypted_access_token: Mapped[str | None] = mapped_column(String, nullable=True)
    token_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    sync_error: Mapped[str | None] = mapped_column(String(128), nullable=True)
    skip_private_events: Mapped[bool] = mapped_column(Boolean, default=False)
    skip_one_on_one: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class CalendarSeriesRule(Base):
    __tablename__ = "calendar_series_rules"
    __table_args__ = (
        UniqueConstraint(
            "connection_id",
            "series_id",
            name="uq_calendar_series_rules_conn_series",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    connection_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("calendar_connections.id", ondelete="CASCADE"), index=True
    )
    series_id: Mapped[str] = mapped_column(String(512))
    auto_record: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    effective_from: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    template_id: Mapped[str | None] = mapped_column(String(120), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class CalendarSyncedEvent(Base):
    __tablename__ = "calendar_synced_events"
    __table_args__ = (
        UniqueConstraint(
            "connection_id",
            "external_event_id",
            name="uq_calendar_synced_events_conn_ext",
        ),
        Index("ix_calendar_synced_events_conn_series", "connection_id", "series_id"),
        CheckConstraint(
            "calendar_provider IN ('google', 'microsoft')",
            name="calendar_synced_events_cal_provider",
        ),
        CheckConstraint(
            "meeting_provider IN ('webex', 'google_meet', 'teams', 'zoom')",
            name="calendar_synced_events_mtg_provider",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    connection_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("calendar_connections.id", ondelete="CASCADE"), index=True
    )
    owner_sub: Mapped[str | None] = mapped_column(String(256), index=True)
    owner_email: Mapped[str] = mapped_column(String(320), index=True)
    calendar_provider: Mapped[str] = mapped_column(String(32))
    external_event_id: Mapped[str] = mapped_column(String(512))
    ical_uid: Mapped[str | None] = mapped_column(String(512), nullable=True)
    series_id: Mapped[str | None] = mapped_column(String(512), nullable=True)
    is_private: Mapped[bool] = mapped_column(Boolean, default=False)
    attendee_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    template_id: Mapped[str | None] = mapped_column(String(120), nullable=True)
    title: Mapped[str | None] = mapped_column(String(200), nullable=True)
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    ends_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    organizer_email: Mapped[str | None] = mapped_column(String(320), nullable=True)
    is_self_organized: Mapped[bool] = mapped_column(Boolean, default=False)
    meeting_provider: Mapped[str] = mapped_column(String(32))
    meeting_url: Mapped[str] = mapped_column(String(2048))
    status: Mapped[str] = mapped_column(String(32), default="confirmed")
    default_auto_record: Mapped[bool] = mapped_column(Boolean, default=False)
    auto_record: Mapped[bool] = mapped_column(Boolean, default=False)
    user_override: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    recording_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("recordings.id", ondelete="SET NULL"), nullable=True
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class McpOAuthClient(Base):
    __tablename__ = "mcp_oauth_clients"

    client_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    client_secret_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    client_name: Mapped[str] = mapped_column(String(200))
    client_uri: Mapped[str | None] = mapped_column(String(512), nullable=True)
    redirect_uris: Mapped[list] = mapped_column(JSONB, default=list)
    token_endpoint_auth_method: Mapped[str] = mapped_column(String(32), default="none")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class McpOAuthAuthorization(Base):
    __tablename__ = "mcp_oauth_authorizations"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    client_id: Mapped[str] = mapped_column(
        ForeignKey("mcp_oauth_clients.client_id", ondelete="CASCADE"), index=True
    )
    redirect_uri: Mapped[str] = mapped_column(String(2048))
    client_state: Mapped[str | None] = mapped_column(String(512), nullable=True)
    code_challenge: Mapped[str] = mapped_column(String(128))
    requested_scopes: Mapped[list] = mapped_column(JSONB, default=list)
    granted_scopes: Mapped[list] = mapped_column(JSONB, default=list)
    resource: Mapped[str | None] = mapped_column(String(512), nullable=True)
    upstream_verifier: Mapped[str | None] = mapped_column(String(128), nullable=True)
    upstream_nonce: Mapped[str | None] = mapped_column(String(128), nullable=True)
    csrf_token: Mapped[str] = mapped_column(String(128))
    user_sub: Mapped[str | None] = mapped_column(String(256), nullable=True)
    user_email: Mapped[str | None] = mapped_column(String(320), nullable=True)
    user_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    is_operator: Mapped[bool] = mapped_column(Boolean, default=False)
    code_hash: Mapped[str | None] = mapped_column(
        String(64), unique=True, index=True, nullable=True
    )
    code_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    grant_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class McpOAuthGrant(Base):
    __tablename__ = "mcp_oauth_grants"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    client_id: Mapped[str] = mapped_column(
        ForeignKey("mcp_oauth_clients.client_id", ondelete="CASCADE"), index=True
    )
    client_name: Mapped[str] = mapped_column(String(200))
    owner_sub: Mapped[str | None] = mapped_column(String(256), index=True, nullable=True)
    owner_email: Mapped[str | None] = mapped_column(String(320), index=True, nullable=True)
    owner_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    is_operator: Mapped[bool] = mapped_column(Boolean, default=False)
    scopes: Mapped[list] = mapped_column(JSONB, default=list)
    resource: Mapped[str | None] = mapped_column(String(512), nullable=True)
    access_token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    access_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    refresh_token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    refresh_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class RecordingKeyframe(Base):
    __tablename__ = "recording_keyframes"
    __table_args__ = (
        UniqueConstraint("attempt_id", "sequence", name="uq_recording_keyframes_attempt_seq"),
        Index("ix_recording_keyframes_rec_captured", "recording_id", "captured_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    recording_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("recordings.id"), index=True)
    attempt_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("attempts.id"), index=True)
    sequence: Mapped[int] = mapped_column(Integer)
    provider_source_id: Mapped[str] = mapped_column(String(200))
    participant_id: Mapped[str] = mapped_column(String(200))
    participant_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    captured_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    byte_size: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    object_key: Mapped[str] = mapped_column(String(512))
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class GlossaryEntry(Base):
    __tablename__ = "glossary_entries"
    __table_args__ = (
        UniqueConstraint("owner_email", "term_key", name="uq_glossary_entries_owner_term"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_email: Mapped[str] = mapped_column(String(320), index=True, default="")
    term_key: Mapped[str] = mapped_column(String(80))
    term: Mapped[str] = mapped_column(String(80))
    aliases: Mapped[list] = mapped_column(JSONB, default=list)
    disabled: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class SummaryTemplate(Base):
    __tablename__ = "summary_templates"
    __table_args__ = (UniqueConstraint("slug", name="uq_summary_templates_slug"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(String(80))
    name: Mapped[str] = mapped_column(String(80))
    when_to_use: Mapped[str] = mapped_column(String(300), default="")
    auto_select: Mapped[bool] = mapped_column(Boolean, default=False)
    summary_guidance: Mapped[str] = mapped_column(String(300), default="")
    sections: Mapped[list] = mapped_column(JSONB, default=list)
    is_builtin: Mapped[bool] = mapped_column(Boolean, default=False)
    created_by_email: Mapped[str] = mapped_column(String(320), index=True, default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class ProtocolChunk(Base):
    __tablename__ = "protocol_chunks"
    __table_args__ = (
        UniqueConstraint("recording_id", "chunk_index", name="uq_protocol_chunks_rec_idx"),
        CheckConstraint(
            "chunk_kind IN ("
            "'decision', 'action_item', 'summary', 'topic', 'notes', 'slide', 'transcript'"
            ")",
            name="protocol_chunks_kind",
        ),
        Index("ix_protocol_chunks_rec", "recording_id"),
        Index("ix_protocol_chunks_search_tsv", "search_tsv", postgresql_using="gin"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    recording_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("recordings.id", ondelete="CASCADE"))
    chunk_index: Mapped[int] = mapped_column(Integer)
    chunk_kind: Mapped[str] = mapped_column(String(24))
    speaker_label: Mapped[str | None] = mapped_column(Text, nullable=True)
    start_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    end_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    wall_clock: Mapped[str | None] = mapped_column(String(32), nullable=True)
    keyframe_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    content: Mapped[str] = mapped_column(Text)
    search_tsv: Mapped[Any] = mapped_column(TSVECTOR)
    embedding_model: Mapped[str] = mapped_column(String(80))
    embedding_dim: Mapped[int] = mapped_column(Integer)
    embedding: Mapped[bytes] = mapped_column(LargeBinary)


class EmailAuthChallenge(Base):
    __tablename__ = "email_auth_challenges"
    __table_args__ = (
        Index("ix_email_auth_challenges_email_created", "email", "created_at"),
        Index("ix_email_auth_challenges_expires", "expires_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(320))
    code_hash: Mapped[str] = mapped_column(String(64))
    link_token_hash: Mapped[str] = mapped_column(String(64))
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    requested_ip_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )


class UserPasskey(Base):
    __tablename__ = "user_passkeys"
    __table_args__ = (
        UniqueConstraint("credential_id", name="uq_user_passkeys_credential_id"),
        Index("ix_user_passkeys_owner_email", "owner_email"),
        Index("ix_user_passkeys_owner_sub", "owner_sub"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_email: Mapped[str] = mapped_column(String(320))
    owner_sub: Mapped[str] = mapped_column(String(255))
    credential_id: Mapped[bytes] = mapped_column(LargeBinary)
    public_key: Mapped[bytes] = mapped_column(LargeBinary)
    sign_count: Mapped[int] = mapped_column(Integer, default=0)
    transports: Mapped[list] = mapped_column(JSONB, default=list)
    device_label: Mapped[str] = mapped_column(String(120), default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class WebAuthnChallenge(Base):
    __tablename__ = "webauthn_challenges"
    __table_args__ = (
        CheckConstraint("kind IN ('register', 'login')", name="ck_webauthn_challenges_kind"),
        Index("ix_webauthn_challenges_expires", "expires_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    kind: Mapped[str] = mapped_column(String(16))
    owner_email: Mapped[str | None] = mapped_column(String(320), nullable=True)
    challenge: Mapped[bytes] = mapped_column(LargeBinary)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), server_default=func.now()
    )
