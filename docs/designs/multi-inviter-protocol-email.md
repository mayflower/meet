# ADR: One-Shot Multi-Inviter Protocol Email Delivery

- **Status:** Implemented — Phase 1 (2026-12-03, [Issue #42](https://github.com/mayflower/wortlaut/issues/42))
- **Scope:** [mail.py](../../services/meeting/src/wortlaut/mail.py), [models.py](../../services/meeting/src/wortlaut/models.py), [validation.py](../../services/meeting/src/wortlaut/validation.py), [exports.py](../../services/meeting/src/wortlaut/exports.py), [asr.py](../../services/meeting/src/wortlaut/asr.py)

## Decision

Deliver one individual SMTP email (`To: <single recipient>`, stable `Message-ID`) per completed recording to every recorded inviter of a meeting (capped at 25 recipients) without leaking login-free bearer tokens.

- **Schema (`deliveries` + `delivery_recipients`):** Keep `deliveries` 1:1 per `recording_id` as a rollup header (`pending | sending | delivered | partial | failed | suppressed`) and track per-recipient state, SMTP status code, and lease timestamps in `delivery_recipients` (Alembic migration `0035`). Durable inviter addresses are merged into `protocol_meta["inviter_emails"]` across OAuth calendar sync deduplication, IMAP `.ics`, REST, and MCP.
- **Zero bearer tokens in email or public chat:** Remove login-free bearer reader links and bearer `curl` snippets from outbound emails and in-call chat introductions. Internal OIDC recipients receive a plain Web-UI deep link (requiring login); external recipients receive the full summary/transcript and attachments with zero `wortlaut` URLs and a 3-tier attachment fallback (4 files → 1 ZIP → body-only).
- **Suppression & one-shot guarantees:** Never email on failed joins, cancelled-without-speech calls, or empty/fully-opted-out transcripts — persist terminal `status = "suppressed"` with a non-PII reason (`failed_join`, `cancelled`, `empty_transcript`). A 24-hour freshness guard and pre-migration cutoff tombstones prevent replaying historical recordings.
- **Bounded retries & role-scoped visibility:** Transient SMTP `4xx` / pre-`DATA` errors retry with backoff; permanent `5xx` bounces mark only that recipient `failed`. Transient LLM summary failures retry within a bounded window before finalization completes. Non-admin attendees cannot see other recipients' addresses or bounce codes and cannot invoke `POST /v1/recordings/{id}/delivery/retry`.

## Deferred (Phase 2)

Interactive Web-UI "Send protocol by email" sharing and in-call chat email opt-in commands for non-inviter attendees are deferred to Phase 2 on top of `delivery_recipients`.
