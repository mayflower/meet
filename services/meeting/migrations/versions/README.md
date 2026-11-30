# Alembic Migration Versions (`services/meeting/migrations/versions`)

## Overview
Linear chain of 34 PostgreSQL Alembic schema revisions (`0001` through `0034`) defining all durable tables, constraints, indexes, and data backfills for the `wortlaut` meeting service. Covers recordings, exclusive capture attempts, per-source audio streams/chunks/controls, ASR jobs and transcript segments, calendar IMAP and OAuth2 sync (including recurring series rules and skip defaults), SMTP delivery tracking, MCP OAuth 2.1 clients/grants, screen-share keyframes, domain glossary entries, shared team protocol summary templates, and hybrid full-text/embedding protocol RAG chunks.

## Interface
- **Revision Chain (`revision` ← `down_revision`) & Schema Evolution**:
  - `[0001_recordings.py:upgrade]` (`0001` ← `None`): Creates `recordings` (`id`, `idempotency_key` unique, `request_digest`, `meeting_url`, `starts_at`, `ends_at`, `participation`, `processing`, `active_attempt_id`) and `attempts` (`id`, `recording_id` FK, `credential_hash`, `credential_expires_at`, `worker_id`, `ended_at`, `end_reason`, `ix_attempts_recording_id`).
  - `[0002_worker_status.py:upgrade]` (`0002_worker_status` ← `0001`): Adds `attempts.last_heartbeat_at` and `attempts.diagnostics` (JSONB).
  - `[0003_audio.py:upgrade]` (`0003_audio` ← `0002_worker_status`): Creates `audio_streams` (unique `(attempt_id, stream_id, epoch)`, `ix_audio_streams_attempt_id`), `audio_chunks` (unique `object_key`, unique `(stream_id, sequence)`, `ix_audio_chunks_stream_id`), and `audio_controls` (`ix_audio_controls_stream_id`).
  - `[0004_asr.py:upgrade]` (`0004_asr` ← `0003_audio`): Adds `audio_streams.{scan_sample, scan_complete}`; creates `asr_jobs` (unique `(stream_id, core_start, core_end)`, `ix_asr_jobs_stream_id`, `ix_asr_jobs_status`) and `transcript_segments` (PK+FK `id` → `asr_jobs.id`, `result` JSONB).
  - `[0005_retention.py:upgrade]` (`0005_retention` ← `0004_asr`): Adds `recordings.{audio_closed_at, processing_finished_at, audio_deleted_at, transcript_deleted_at, processing_error}`, `audio_streams.last_scanned_at`, `audio_chunks.{deleted_at, object_size}` (backfilled via `UPDATE` then set `NOT NULL`).
  - `[0006_jobs.py:upgrade]` (`0006` ← `0005_retention`): Adds `recordings.{cancelled_at, participation_reason}` and `attempts.{job_name (uq_attempts_job_name), job_uid, pod_uids, process_ended_at, secret_deleted_at}`.
  - `[0007_job_intent.py:upgrade]` (`0007` ← `0006`): Adds `attempts.job_create_requested_at`.
  - `[0008_calendar.py:upgrade]` (`0008` ← `0007`): Creates `calendar_entries` (unique `(mailbox, uid, organizer, recurrence_key)`), `mail_cursors` (PK `mailbox`), `mail_imports` (unique `(mailbox, uidvalidity, message_uid)`); adds `recordings.calendar_entry_id` (FK `recordings_calendar_entry_fk`, unique `recordings_calendar_entry_unique`) and `recordings.calendar_conflict`.
  - `[0009_occurrences.py:upgrade]` (`0009` ← `0008`): Replaces `recordings_calendar_entry_unique` with `recordings_calendar_occurrence_unique (calendar_entry_id, recurrence_key)` and adds `recordings.recurrence_key` (backfilled `''` where `calendar_entry_id IS NOT NULL`).
  - `[0010_delivery.py:upgrade]` (`0010` ← `0009`): Creates `deliveries` (PK+FK `recording_id` → `recordings.id`, unique `message_id`, JSONB `recipients`/`accepted_recipients`/`refused_codes`).
  - `[0011_audio_activity.py:upgrade]` (`0011` ← `0010`): Adds `audio_chunks.accepted_at`.
  - `[0012_recurrence_anchor.py:upgrade]` (`0012` ← `0011`): Adds `calendar_entries.recurrence_anchor`.
  - `[0013_provider.py:upgrade]` (`0013` ← `0012`): Adds `recordings.provider` (default `'webex'`) and check constraint `recordings_provider`.
  - `[0014_processing.py:upgrade]` (`0014` ← `0013`): Adds `audio_controls.sequence` (backfilled from `contract->>'sequence'` for `kind='gap'`, `ix_audio_controls_stream_sequence`), `audio_streams.scan_retry_at`, `audio_chunks.{read_failures, processing_error}`, and `asr_jobs.created_at` (`ix_asr_jobs_claim_age (status, created_at, id)`).
  - `[0015_audio_connection.py:upgrade]` (`0015` ← `0014`): Adds `attempts.audio_connection_id`.
  - `[0016_export_reader.py:upgrade]` (`0016` ← `0015`): Adds `recordings.export_reader_nonce`.
  - `[0017_recording_list.py:upgrade]` (`0017` ← `0016`): Creates `ix_recordings_start_id` on `recordings(starts_at, id)`.
  - `[0018_audio_range.py:upgrade]` (`0018` ← `0017`): Creates `ix_audio_chunks_stream_start` and `ix_audio_controls_stream_start`.
  - `[0019_metadata_retention.py:upgrade]` (`0019` ← `0018`): Adds `recordings.metadata_deleted_at`.
  - `[0020_ingest_rate.py:upgrade]` (`0020` ← `0019`): Adds `attempts.{audio_ingest_tokens, audio_ingest_refilled_at}`.
  - `[0021_active_sources.py:upgrade]` (`0021` ← `0020`): Creates partial index `ix_audio_streams_active_attempt` on `audio_streams(attempt_id) WHERE final_sample IS NULL`.
  - `[0022_teams.py:upgrade]` (`0022` ← `0021`): Expands `recordings_provider` check to include `'teams'`.
  - `[0023_recording_metadata.py:upgrade]` (`0023` ← `0022`): Adds `recordings.{title, guest_name}`.
  - `[0024_recording_owner.py:upgrade]` (`0024` ← `0023`): Adds `recordings.{owner_sub, owner_email}` and `ix_recordings_owner_sub`, `ix_recordings_owner_email`.
  - `[0025_calendar_oauth.py:upgrade]` (`0025` ← `0024`): Creates `calendar_connections` (unique `uq_calendar_connections_owner_provider`, check `calendar_connections_provider` IN `('google', 'microsoft')`) and `calendar_synced_events` (FK `connection_id` CASCADE, FK `recording_id` SET NULL, unique `uq_calendar_synced_events_conn_ext`, provider check constraints, 4 indexes).
  - `[0026_zoom.py:upgrade]` (`0026` ← `0025`): Expands `recordings_provider` and `calendar_synced_events_mtg_provider` check constraints to `('webex', 'google_meet', 'teams', 'zoom')`.
  - `[0027_protocol_notes.py:upgrade]` (`0027` ← `0026`): Adds `recordings.protocol_meta` (JSONB, default `{}`).
  - `[0028_mcp_oauth.py:upgrade]` (`0028` ← `0027`): Creates `mcp_oauth_clients`, `mcp_oauth_authorizations` (FK `client_id` CASCADE, unique `code_hash`), and `mcp_oauth_grants` (FK `client_id` CASCADE, unique `access_token_hash`, unique `refresh_token_hash`).
  - `[0029_recording_keyframes.py:upgrade]` (`0029` ← `0028`): Creates `recording_keyframes` (FKs `attempt_id`, `recording_id`, unique `uq_recording_keyframes_attempt_seq (attempt_id, sequence)`, 3 indexes).
  - `[0030_glossary_entries.py:upgrade]` (`0030` ← `0029`): Creates `glossary_entries` (unique `uq_glossary_entries_owner_term (owner_email, term_key)`, `ix_glossary_entries_owner_email`).
  - `[0031_protocol_rag_chunks.py:upgrade]` (`0031` ← `0030`): Creates `protocol_chunks` (FK `recording_id` CASCADE, unique `uq_protocol_chunks_rec_idx (recording_id, chunk_index)`, check `protocol_chunks_kind` IN `('decision', 'action_item', 'summary', 'topic', 'notes', 'slide', 'transcript')`, `search_tsv` `TSVECTOR` with GIN index `ix_protocol_chunks_search_tsv`, raw `LargeBinary` `embedding`).
  - `[0032_calendar_series_rules.py:upgrade]` (`0032` ← `0031`): Adds `calendar_connections.{skip_private_events, skip_one_on_one}`, `calendar_synced_events.{series_id, is_private, attendee_count, template_id}` + `ix_calendar_synced_events_conn_series`, and creates `calendar_series_rules` (FK `connection_id` CASCADE, unique `uq_calendar_series_rules_conn_series`).
  - `[0033_calendar_series_effective_from.py:upgrade]` (`0033` ← `0032`): Adds `calendar_series_rules.effective_from` and `calendar_synced_events.default_auto_record` (with backfill from existing self-organized synced events).
  - `[0034_summary_templates.py:upgrade]` (`0034` ← `0033`): Creates `summary_templates` (unique `uq_summary_templates_slug`, `ix_summary_templates_created_by_email`, JSONB `sections`, `auto_select`, `is_builtin`) for collaborative team protocol templates.

## Invariants
- **Single linear migration history**: Every revision chains strictly from `0001` to head `0034` with `branch_labels = None` and `depends_on = None` (no divergent heads).
- **PostgreSQL-native features**: Uses PostgreSQL `JSONB`, `TSVECTOR`, GIN indexes (`ix_protocol_chunks_search_tsv`), partial indexes (`ix_audio_streams_active_attempt`), and `CHECK` constraints (`recordings_provider`, `calendar_connections_provider`, `calendar_synced_events_cal_provider`, `calendar_synced_events_mtg_provider`, `protocol_chunks_kind`) without requiring `pgvector`.
- **Irreversible occurrence split**: `[0009_occurrences.py:downgrade]` intentionally raises `RuntimeError` because expanding series occurrences into per-occurrence recordings cannot be collapsed back cleanly.
- **ORM parity**: Resulting schema at revision `0034` must match `wortlaut.models.Base.metadata`.

## Side Effects
- Executes DDL (`CREATE/DROP TABLE`, `ADD/DROP COLUMN`, `CREATE/DROP INDEX`, `CHECK`/`UNIQUE`/`FK` constraints) and in-place data backfills (`[0005_retention.py:upgrade]`, `[0009_occurrences.py:upgrade]`, `[0014_processing.py:upgrade]`, `[0033_calendar_series_effective_from.py:upgrade]`) against the configured PostgreSQL database.

## Verification
- Run: `uv run --directory services/meeting pytest`
