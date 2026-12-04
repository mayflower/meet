# One-Shot Multi-Inviter Protocol Email Delivery & Bearer-Link Removal (Issue #42, Phase 1)

*   **Author:** @mariahaubner / @johannhartmann
*   **Status:** Implemented (Phase 1)
*   **Date:** 2026-12-03

## Overview

`wortlaut` sends a completed-protocol email through SMTP containing the LLM summary, inline transcript, and four export files (`.md`, `.txt`, `.vtt`, `.json`). This design covers Phase 1 of [GitHub Issue #42](https://github.com/mayflower/wortlaut/issues/42). It updates backend protocol email delivery to send one email per completed recording to every user who invited `wortlaut`, removes login-free bearer links from outbound emails and in-call chat introductions, suppresses failed-join and empty-transcript emails, and adds per-recipient delivery tracking that prevents replaying historical emails on upgrade.

Sharing protocols with non-inviter attendees (such as a Web-UI send button or an in-call chat opt-in command) is deferred to Phase 2 and will reuse the per-recipient table and external linkless renderer established here.

## The Problem

The current email delivery pipeline has six operational and security defects:

1.  **Co-inviters on deduplicated meetings receive no email:** When multiple users enable OAuth calendar auto-recording for the same meeting, OAuth calendar sync deduplicates their events onto one `Recording` row, leaving only the first user in `Recording.owner_email`. The mail worker reads only the IMAP calendar organizer or `Recording.owner_email`, so co-inviters never receive the protocol. Querying synced calendar events by `recording_id` is also inaccurate because calendar link writeback attaches `recording_id` onto synced events where `auto_record` is disabled, and disconnecting a calendar deletes those event rows.
2.  **Login-free bearer links leak via email and public meeting chat:** Outbound emails embed a login-free bearer reader URL whenever a recording has a reader nonce, and mint a new bearer token plus `curl` commands whenever zipped exports exceed the attachment size limit. The bot's in-call chat introduction also posts a login-free bearer link into the public meeting chat. Anyone forwarding an email or copying a chat link obtains unauthenticated read access for the 30-day retention window.
3.  **Single-message delivery leaks addresses and cannot separate internal vs. external audiences:** The `deliveries` table stores one row per recording and sends one email with every recipient in a shared `To:` header. Sending one message per recording prevents giving internal users an OIDC Web-UI deep link while giving external recipients no links. It also exposes recipient addresses to one another and causes a permanent SMTP `5xx` bounce on one address to trigger repeated retries and degrade delivery status for all other recipients.
4.  **Unsolicited error emails and stuck `Pending` states:** The mail worker sends `"Keine Aufnahme: … fehlgeschlagen"` error emails when joins fail or capture no audio. Suppressing them by skipping `Delivery` row creation leaves the API returning `status = "pending"` indefinitely and forces the 15-second mail loop to re-scan those recordings for 30 days. Checking raw audio chunks or raw transcript segment counts also fails because failed joins still mark processing `"completed"` with zero audio, and discarded ASR hallucinations store empty-text segment rows.
5.  **One-shot delivery and upgrade safety gaps:** The mail worker scans every completed recording lacking a `Delivery` row across the 30-day retention period, risking retroactive emails for historical recordings on deploy. Rejoining a completed recording deletes its `Delivery` row (allowing duplicate sends), and transient LLM summary errors still transition processing to `"completed"`, permanently sending a one-shot email without a summary.
6.  **Missing shared summary sanitization, role scoping, and observability:** LLM summary fields are only HTML-escaped in outbound emails rather than sanitized at the shared summary layer (allowing clickable phishing URLs in DKIM-signed email bodies, `.md`/`.txt`/`.json` attachments, and summary read endpoints). Both the recording list and detail endpoints expose recipient email addresses and bounce codes to non-admin attendees, non-admin attendees can trigger manual retries, and the mail worker emits no structured logs, audit records, or Prometheus metrics.

## Goals

*   **Multi-inviter one-shot delivery:** Every recorded inviter of a deduplicated meeting (across OAuth calendar sync, IMAP `.ics` invites, and manual or MCP scheduling, excluding non-routable placeholders such as `operator@local`) receives one individual SMTP email (`To: <single recipient>`, unique `Message-ID`) once processing completes with non-empty exported transcript segments.
*   **No bearer links in email or public meeting chat:** Remove all login-free bearer reader URLs and bearer `curl` fallbacks from outbound emails and the in-call chat introduction. Internal recipients (classified fail-closed) receive the full email plus an OIDC-authenticated Web-UI deep link; external recipients receive the full email and `.md` attachment with no `wortlaut` URLs and a token-free attachment fallback.
*   **Suppression of failed-join and empty-transcript recordings:** Never send failed-join or empty-transcript emails. Persist a terminal `status = "suppressed"` record with a bounded non-PII reason so the Web-UI displays the suppressed state and the mail loop stops re-scanning those recordings.
*   **Zero-replay upgrade and rollback-safe schema:** Add a per-recipient child table while keeping the parent `deliveries` table 1:1 on `recording_id`, backfill pre-migration cutoff tombstones for existing completed and failed recordings, and enforce a 24-hour freshness guard when creating new deliveries.
*   **Bounded LLM summary resilience and rejoin safety:** Retry transient LLM summary errors within a bounded window before marking a recording `"completed"`, preserve non-suppressed deliveries across rejoins, clear stale `suppressed` rows when a cancelled recording is reactivated, and evaluate audio streams across all attempts of a recording on worker exit.
*   **Shared summary sanitization, role scoping, and observability:** Sanitize LLM summary strings via one shared helper across export, email, Web-UI, MCP, and previous-meeting context consumers; retry only SMTP `4xx` and pre-`DATA` errors (marking `5xx` permanently `failed`); enforce a per-recording recipient cap (`25`); role-scope delivery visibility and admin-only retries across both list and detail endpoints; and emit zero-PII structured logs, audit entries, and Prometheus gauges.

## Non-Goals

*   **Phase 2 attendee sharing triggers:** Web-UI `"Send protocol by email"` actions and in-call chat email opt-in commands across Meet, Teams, Webex, and Zoom are out of scope for Phase 1. No browser-worker code changes are included.
*   **Calendar writeback and explicit reader-token API:** OAuth calendar event link writeback and the explicit reader-token endpoint remain unchanged (login-free bearer links remain limited to calendar writeback and explicit user-initiated share links).
*   **Full DE/EN email localization:** Outbound email templates remain German in Phase 1 (matching the existing German date and duration formatters); bilingual email localization is deferred to a focused follow-up.
*   **Re-sending after later edits:** Regenerating a summary, editing speaker names, or updating notes after delivery never triggers a second email.
*   **Cross-channel recording deduplication:** Deduplicating manual REST, MCP, and IMAP `.ics` bookings against one another is out of scope; Phase 1 records inviters on all creation paths and merges co-inviters on existing OAuth deduplication.
*   **Per-user email preferences or custom SMTP templates:** Users cannot individually mute or customize email layouts in Phase 1.

## Open Questions

None. All Phase 1 architectural questions are resolved (including omitting the protocol link from the in-call chat introduction, retaining only bot identification, inviter name, chat opt-out/pause controls, and the `/privacy` link).

## Critical User Journeys (CUJs)

### CUJ 1: Deduplicated OAuth Meeting with Multiple Co-Inviters

*   **Given:** Users A and B (internal OIDC users) both have OAuth calendar sync enabled with `auto_record` on for the same meeting; User C also syncs the same calendar event with `auto_record` off. SMTP delivery is enabled.
*   **When:** The meeting ends, ASR produces non-empty transcript segments, LLM summarization succeeds, calendar link writeback runs, and the mail pass executes.
*   **Then:**
    *   Users A and B each receive a separate SMTP email addressed only to that user (`To: <user>`), containing the sanitized LLM summary, full inline transcript, export attachments, and the plain OIDC Web-UI deep link (no bearer token).
    *   User C receives no email even though calendar writeback linked the recording to User C's synced calendar event.
    *   Later edits to speaker names or summary regeneration do not send a second email.

### CUJ 2: Failed Join, Cancelled Without Audio, or Fully Opted-Out Transcript

*   **Given:** A scheduled recording either fails to join (`lobby_timeout`), is cancelled before any speech is captured, records only silence or discarded ASR hallucinations, or has all speakers opt out in chat.
*   **When:** Processing finishes and the mail pass inspects the recording.
*   **Then:**
    *   No emails are sent to any inviter.
    *   The parent `deliveries` row persists `status = "suppressed"` with a non-PII reason (`failed_join`, `cancelled`, or `empty_transcript`), no recipient rows are created, the Web-UI Diagnostics tab displays the suppressed state (rather than remaining `"Pending"`), and subsequent mail ticks skip the recording.
    *   By contrast, if a meeting is manually stopped early *after* capturing real speech, the recording still has non-empty exported transcript segments and sends its protocol email normally.

### CUJ 3: External Recipient and Oversized Export Without Bearer Tokens

*   **Given:** A recording has an external recipient (an address outside the internal OIDC domain) and exports whose combined ZIP archive exceeds `WORTLAUT_MAIL_ATTACHMENT_LIMIT_BYTES` (default 10 MiB).
*   **When:** The mail pass builds and dispatches the email.
*   **Then:**
    *   No reader nonce is minted and no `wortlaut` URLs, Web-UI action buttons, or `curl` bearer snippets appear anywhere in the external email body or `.md` attachment.
    *   The external email degrades from 4 raw files to 1 ZIP archive and, if still oversized, to a body-only email containing the sanitized summary, speaker breakdown, and a notice directing the recipient to contact the meeting organizer.
    *   An internal recipient on the same recording receives the sanitized summary, speaker breakdown, and the plain OIDC Web-UI deep link with no bearer token.

### CUJ 4: Zero-Replay Upgrade, Partial SMTP `5xx` Bounce, and Role-Scoped Visibility

*   **Given:** Production has 180 completed recordings from the past 30 days (some with legacy `deliveries` rows, some without), and a new recording has two inviters where Inviter 1's mailbox accepts (`250 OK`) and Inviter 2's mailbox rejects permanently (`550 User unknown`).
*   **When:** The database migration runs on deploy and the mail pass processes the new recording.
*   **Then:**
    *   No historical recordings from before the migration receive emails (`pre_migration_cutoff` tombstones and the 24-hour freshness guard block replay).
    *   On the new recording, Inviter 1's recipient row is committed with `status = "delivered"` immediately; Inviter 2's row is committed with terminal `status = "failed"` and `smtp_code = 550` on attempt 1 without retrying; the parent `deliveries` rollup reports `status = "partial"`.
    *   Calling `POST /v1/recordings/{id}/delivery/retry` as an OIDC admin or API-token operator retries only Inviter 2 without re-sending to Inviter 1 (even after >24 hours); a non-admin OIDC attendee receives `403` on retry and sees no other recipient email addresses or bounce codes on either `GET /v1/recordings` or `GET /v1/recordings/{id}`.

### CUJ 5: Transient LLM Summary Outage and Recording Rejoin

*   **Given:** LLM summarization is enabled. During finalization, the LLM endpoint returns HTTP 502 once before recovering 10 seconds later; on a separate already-delivered recording, a user triggers **Rejoin** and the rejoin attempt ends with no additional audio.
*   **When:** Finalization retries summary generation, and the rejoined recording ends.
*   **Then:**
    *   The first recording retries summary generation within the bounded retry window, succeeds, and sends the one-shot email with the summary included.
    *   The rejoined recording keeps its delivered delivery records, sends no duplicate emails, and evaluates audio streams across all attempts of the recording so a failed rejoin does not bypass finalization or summarization.

## Technical Plan (Architecture)

Phase 1 changes only the meeting service (`services/meeting`) and the read-only delivery diagnostics in the Web-UI (`worker/src/ui`). No browser-worker capture drivers or Playwright code are modified.

```mermaid
flowchart TD
    A["Recording Creation / OAuth Sync / IMAP .ics"] -->|"record inviter (skip non-routable)"| B["Recording inviter list"]
    C["Post-Call Finalization"] -->|"bounded transient LLM retry"| D["Recording processing = 'completed' or 'failed'"]
    D -->|"if completed"| E["Calendar Link Writeback (unchanged)"]
    D --> F["Mail Pass (advisory lock, 15s tick)"]
    B --> F
    F --> G{"New delivery: fresh (<24h), completed, non-empty export & recipients?"}
    G -->|"No"| H["Persist Delivery(status='suppressed', error=reason)"]
    G -->|"Yes"| I["Resolve recipients (cap 25) & fail-closed internal/external"]
    I --> J["Render sanitized export_data() + attachments once per recording"]
    J --> K["Persist Delivery header + delivery_recipients rows"]
    K --> L["Stateless per-recipient SMTP send (single To:, unique Message-ID)"]
    L -->|"4xx / pre-DATA error"| M["Retry with backoff up to mail_max_attempts"]
    L -->|"5xx bounce"| N["Terminal status='failed' (no retry)"]
    L -->|"post-DATA disconnect / stale lease"| O["status='delivery_unknown' (manual retry only)"]
    L -->|"250 OK"| P["status='delivered', log + audit"]
    M & N & O & P --> Q["Recompute 1:1 Delivery rollup header"]
```

### 1. Data Model, Rollup State Machine & Zero-Replay Upgrade

The existing `deliveries` table keeps `recording_id` as its 1:1 primary key so `GET /v1/recordings` pagination and single-row lookups stay intact. A new child table `delivery_recipients` stores per-recipient delivery state (recipient address, `internal`/`external` audience class, `inviter`/`result_recipient` provenance, unique `Message-ID`, status, attempt count, backoff timestamp, SMTP code, bounded non-PII error code, sending lease timestamp, and delivery timestamp), constrained uniquely on `(recording_id, recipient_email)`.

*   **Single source of truth (no dual-write):** For new deliveries, `deliveries` acts as the 1:1 rollup header (`status`, `error`, `attempts`, `retry_at`, `delivered_at`) while its legacy JSONB arrays (`recipients`, `accepted_recipients`, `refused_codes`) remain empty (`[]`/`{}`). Legacy pre-migration rows remain untouched as legacy-finalized (never re-expanded into child rows and never retried via the new path).
*   **Parent `deliveries` rollup precedence:** Recomputed from all child rows in priority order:
    1.  Any child `sending` → `sending`
    2.  All children `delivered` → `delivered`
    3.  Any child `delivered` and any remaining child in (`pending`, `failed`, `delivery_unknown`) → `partial`
    4.  No child `delivered`, and any child `pending` → `pending`
    5.  No child `delivered` or `pending`, and any child `delivery_unknown` → `delivery_unknown`
    6.  All children `failed` → `failed`
    *(Derived parent header fields: `delivered_at` is the latest delivered child timestamp, preserved across `partial` retries; `attempts` is the maximum child attempt count; `retry_at` is the earliest pending child backoff timestamp; `error` is `None` for `delivered`/`pending`/`sending`, otherwise the first `delivery_unknown` child error or first `failed` child error in sorted email order.)*
*   **Zero-replay cutover & safe rollback:** On migration upgrade, any in-flight legacy `sending` rows transition to `delivery_unknown` (`process_interrupted`), any legacy `pending` rows transition to `suppressed` (`pre_migration_cutoff`), and every existing `completed` or `failed` recording lacking a `deliveries` row receives a `Delivery(status="suppressed", error="pre_migration_cutoff")` tombstone (idempotently with `ON CONFLICT DO NOTHING`). On migration downgrade, `pre_migration_cutoff` tombstones are **preserved** (preventing a rolled-back server from replaying 30 days of historical emails) and any `partial` parent rows are remapped to `failed`.

### 2. Durable Multi-Inviter Tracking & Recipient Routing

Because calendar link writeback attaches `recording_id` onto synced events where `auto_record` is disabled—and disconnecting a calendar deletes those synced events—inviters are tracked durably on each recording at scheduling and OAuth deduplication time using pure helpers in the leaf validation module (avoiding circular imports between domain and calendar modules).

*   **Inviter capture, lock ordering & removal:** Recording creation (OAuth calendar sync, IMAP `.ics`, instant-invite email scheduling, manual REST, MCP, and uploaded `.ics` messages) locks `Recording` rows directly with `FOR UPDATE` in canonical `Recording.id ASC` order (avoiding `FOR KEY SHARE` → `FOR UPDATE` deadlocks) before adding routable inviter addresses (rejecting control characters, `.local`/`.localhost`/`.invalid`, and UI import placeholders while accepting RFC 2606 test domains). For OAuth connections owned by a single-operator API token (`operator@local`), the real connected mailbox account email is used instead. When OAuth deduplication merges a superseded recording onto a canonical recording, its inviters are merged as well. When a user turns `auto_record` off (or disconnects a calendar) while `participation != "ended"`, that user is removed from the inviter list unless another active synced event on the same recording resolves to that email.
*   **Pre-deploy scheduled recordings:** When a recording created prior to upgrade finishes without an explicit `inviter_emails` key in metadata, recipient resolution falls back once at read time to the legacy inviter fields (calendar organizer, recording owner, and confirmed `auto_record = True` synced events).
*   **Configuration precedence (breaking change from opt-in default):**
    *   Multi-inviter delivery is active by default whenever SMTP is enabled. `WORTLAUT_MAIL_REPLY_TO_SENDER` is kept as a deprecated compatibility no-op (documented as a breaking change for deployments that previously kept it `false`).
    *   `WORTLAUT_MAIL_ALLOWED_SENDER_DOMAINS` remains limited to inbound IMAP sender authentication and never blocks outbound delivery.
    *   `WORTLAUT_RESULT_RECIPIENTS` follows one rule: case-insensitive organizer/inviter-keyed entries (excluding `"default"`) are added alongside inviters, whereas `"default"` is used as a fallback **only** when zero routable inviters exist (such as API-token-only recordings).
    *   Total recipients per recording are capped at `25`, ordering sorted `inviter` addresses before sorted `result_recipient` addresses and logging a PII-free warning if truncated.

### 3. Fail-Closed Audience Classification, Link Policy & Shared Summary Sanitization

*   **Fail-closed internal vs. external classification:** `wortlaut` supports three authentication modes: an **API-token operator** (shared static bearer token with full admin privileges), **OIDC users** (signed in via Entra ID, Google, or generic OIDC, either admin or regular non-admin), and **reader tokens** (recording-scoped read-only bearer tokens). A recipient is classified `internal` only when at least one OIDC provider is configured AND one of the following holds:
    1.  The address is in `oidc_admin_emails`.
    2.  `WORTLAUT_OIDC_ALLOWED_DOMAINS` is non-empty and matches the address's domain.
    3.  `WORTLAUT_OIDC_ALLOWED_DOMAINS` is empty AND the address matches a verified OIDC account in the database (`owner_sub IS NOT NULL` on any `Recording`, `CalendarConnection`, or active non-revoked `McpOAuthGrant` row, matched case-insensitively).
    All other recipients default to `external`.
*   **RBAC isolation:** Delivery-based Web-UI recording access checks only `internal` `delivery_recipients` rows (plus legacy pre-migration `deliveries` rows with no child rows), never granting OIDC access from `external` recipient rows.
*   **Link removal & 3-tier token-free attachment fallback:**
    *   All login-free bearer reader tokens and bearer `curl` fallbacks are removed from outbound emails.
    *   The in-call chat introduction omits the protocol URL, keeping only bot display name, inviter label, chat opt-out/pause controls, and the `/privacy` link.
    *   Internal emails include the plain OIDC Web-UI deep link (`/ui#view=meetings&id=<uuid>`). External emails contain no `wortlaut` URLs anywhere (omitting Web-UI links, action buttons, `"in der Web-Ansicht"` text, slide-count notes, and links inside the attached `.md` export).
    *   Attachments degrade against total MIME message size (`WORTLAUT_MAIL_ATTACHMENT_LIMIT_BYTES`, default 10 MiB) in three tiers (all preserving HTML and plain-text alternatives) without minting a bearer token:
        1.  **Tier 1 (`raw`):** Full HTML + plain body with all 4 attachments (`.md`, `.txt`, `.vtt`, `.json`).
        2.  **Tier 2 (`zip_all`):** Compact HTML + plain body (without inline transcript) with one compressed `wortlaut-{id}.zip` containing all 4 exports.
        3.  **Tier 3 (`body_only`):** Summary + speaker breakdown with no attachments (internal: OIDC Web-UI link; external: notice to contact the meeting organizer). Fails with `message_too_large` only if Tier 3 still exceeds the limit.
*   **Shared LLM summary sanitization:** All LLM summary fields (`summary`, `decisions[].text`, `topics[].title`, `topics[].details`, `action_items[].owner`, `action_items[].task`, `action_items[].due`) are sanitized via one shared helper (preserving paragraph newlines on `summary` and collapsing newlines on single-line items) across `export_data()`, email bodies and export attachments, Web-UI, MCP, previous-meeting context, and summary preview/generation endpoints (alongside existing calendar writeback sanitization).

### 4. One-Shot Lifecycle, Suppression, Rejoin & Bounded LLM Summary Retry

*   **Suppression rules & freshness guard:** The mail pass selects recordings lacking a terminal `Delivery` row via SQL `LEFT JOIN deliveries` (filtering out existing parent rows in SQL).
    *   **Freshness guard (new deliveries only):** Applies only when `delivery is None` (never blocking next-day admin retries on existing `pending` recipient rows). Uses `recording.processing_finished_at` (falling back to `recording.ends_at` if `NULL`); if older than 24 hours, persists `Delivery(status="suppressed", error="delivery_window_expired")` without calling `export_data()`.
    *   **Processing failure check:** If `recording.processing == "failed"`, persists `Delivery(status="suppressed", error="processing_failed")` without calling `export_data()`.
    *   **Exported transcript check (`processing == "completed"`):** Computes `export_data()` once (which already excludes opted-out speakers and low-confidence/empty ASR segments). If zero non-empty exported transcript segments remain, persists `Delivery(status="suppressed", error=reason)` where `reason` is:
        *   `"cancelled"` if `recording.cancelled_at is not None`
        *   `"failed_join"` if effective participation reason is in `FAILURE_REASONS`
        *   `"empty_transcript"` otherwise
        *(A manually stopped recording with non-empty exported segments sends its protocol email normally.)*
    *   **Empty recipients check:** If zero routable recipients resolve, persists `Delivery(status="suppressed", error="no_recipients")`.
*   **Bounded transient LLM summary retry:** During post-call finalization (polled periodically by the background processing loop without re-running ASR), ASR failure is checked first. If ASR succeeded and LLM summarization fails with a **transient** error (timeout, unreachable host, HTTP `429`, HTTP `500–599`, empty summary, or invalid JSON—never `401`/`403`/`404` or config errors), finalization increments `summary_retry_count` (up to 3 total attempts: 2 retries after `15s` and `45s`), reuses the existing `summary_claim_until` timestamp to gate the next claim pass, and keeps `processing = "processing"`. On summary success, ASR failure, non-transient LLM errors, or retry exhaustion, finalization clears `summary_retry_count` and transitions normally so one-shot delivery proceeds without stalling.
*   **Rejoin & cancelled-recording reactivation:** Rejoining a recording or reactivating a previously cancelled calendar recording deletes an existing `Delivery` row **only** if its status is `"suppressed"`; delivered or in-progress delivery rows are never deleted. Rejoining clears `summary_retry_count`, and worker completion checks audio streams across all attempts of the recording so a failed rejoin attempt does not bypass finalization or summarization.

### 5. Stateless Per-Recipient SMTP Execution, Visibility & Observability

*   **Concurrency & crash recovery:** The mail pass acquires a PostgreSQL session-level advisory lock on an `AUTOCOMMIT` connection and releases it in `finally:` (invalidating the pooled connection if unlock fails). Inside that lock, a single lease-recovery query transitions any `delivery_recipients` row stuck in `status == "sending"` for more than 2 minutes (well above the 15-second SMTP timeout) to `status = "delivery_unknown", error = "process_interrupted"` and recomputes its parent rollup.
*   **Stateless per-recipient delivery & 4xx/5xx classification:** `export_data()` and export buffers are rendered once per recording per pass (cached across candidate creation and pending dispatch within the same tick). Before committing `status = "sending"`, the per-recipient message is assembled (mapping build/size errors immediately to terminal `failed` without calling SMTP). Claiming `pending` → `sending` locks `Recording` → `Delivery` → `DeliveryRecipient` in canonical order and verifies `transcript_deleted_at IS NULL` and `metadata_deleted_at IS NULL`. Each send opens a stateless 15-second TLS SMTP connection (single `To:`, unique `Message-ID`), mapping outcomes and RCPT-level codes to bounded non-PII errors:
    *   `250 OK` → `status = "delivered"`
    *   `400–499` (including RCPT-level `4xx` in `SMTPRecipientsRefused`) or pre-`DATA` connection error → `status = "pending"` with `60s * attempts` backoff up to `WORTLAUT_MAIL_MAX_ATTEMPTS` (default `3`), then terminal `status = "failed"` (`retry_at = None`)
    *   `500–599` (including RCPT-level `5xx` and auth `535`) or missing SMTP config → immediate terminal `status = "failed"` on attempt 1 (`retry_at = None`, `smtp_code = code`)
    *   Post-`DATA` disconnect → `status = "delivery_unknown"` (manual retry only)
*   **Bounded non-PII `error` enums (never storing raw SMTP text that may echo email addresses):**
    *   `suppressed` reasons (parent `deliveries.error`): `pre_migration_cutoff`, `delivery_window_expired`, `processing_failed`, `cancelled`, `failed_join`, `empty_transcript`, `no_recipients`.
    *   Recipient failure codes (`delivery_recipients.error`): `smtp_4xx`, `smtp_5xx`, `recipients_refused`, `smtp_disconnected`, `smtp_host_missing`, `smtp_credentials_missing`, `mail_configuration_invalid`, `message_too_large`, `process_interrupted`, `transcript_deleted`.
*   **Role-scoped API & Web-UI visibility:**

| Caller Role | `GET /v1/recordings` (`delivery`) | `GET /v1/recordings/{id}` (`delivery`) | `POST /delivery/retry` |
| :--- | :--- | :--- | :--- |
| **API-token operator / OIDC admin** | Rollup `{status, error, delivered_at}` | Rollup + `recipient_counts` + `recipients` list (all recipients; empty list on legacy rows) | Allowed (`409` if parent not in `failed`/`partial`/`delivery_unknown` or zero retryable children, including legacy rows) |
| **Non-admin OIDC user** | Rollup `{status, error, delivered_at}` | Rollup `{status, error, delivered_at}` + `recipients` containing only caller's own entry (0 or 1 item); no `recipient_counts`, no other addresses | Forbidden (`403`) |
| **Reader token** | N/A | Rollup `{status, error, delivered_at}` only (no emails, no `message_id`) | Forbidden (`403` / `401`) |

*   **Retention & delete safety:** Both transcript retention purge and metadata erasure acquire `Recording` → `Delivery` locks and defer while any parent `deliveries` or child `delivery_recipients` row has `status == "sending"`. Metadata erasure deletes all `delivery_recipients` rows alongside scrubbing `deliveries` and `protocol_meta`. `DELETE /v1/recordings/{id}` checks for active `sending` rows and returns `409` *before* deleting any S3 audio, keyframes, or database rows.
*   **Zero-PII observability:** Emit structured `wortlaut.mail` log records (`recording_id`, `recipient_id`, `recipient_class`, `source`, `attachment_tier`, `status`, `smtp_code`, `error`, `has_summary`—no email addresses), emit `wortlaut.audit` structured log events via a shared `audit.py` module on dispatches and admin retries, and expose two DB-queried Prometheus gauges on `/metrics`: `wortlaut_mail_deliveries_total{status}` (parent rollup) and `wortlaut_mail_delivery_recipients_total{status}` (per-recipient state, ensuring `delivery_unknown` inside `partial` recordings is directly alertable).

## Risks & Limits

*   **Recipient cap overflow (`25` per recording):** Meetings with more than 25 combined inviters and configured result recipients truncate entries past 25 (prioritizing sorted inviters first) and log a PII-free warning.
*   **24-hour freshness guard on extended outages:** If the meeting service or SMTP worker is down for more than 24 hours after a recording finishes, new recordings past the window are marked `suppressed` (`delivery_window_expired`); already-created `pending`/`failed` deliveries remain retryable by admins indefinitely.
*   **`delivery_unknown` requires manual admin intervention:** Post-`DATA` disconnects and crashed sends (>2 minutes in `sending`) transition to `delivery_unknown` and never auto-retry to prevent duplicate emails; operators monitor `wortlaut_mail_delivery_recipients_total{status="delivery_unknown"}`.
*   **Permanent summary-less email after extended LLM outage:** If the LLM provider stays unavailable past 3 attempts (`~60s` total backoff), the one-shot email is sent without a summary and will not be resent when the LLM recovers.
*   **False `external` downgrade when `WORTLAUT_OIDC_ALLOWED_DOMAINS` is unset:** On single-tenant IdP deployments that leave `WORTLAUT_OIDC_ALLOWED_DOMAINS` empty, an internal user who has never signed in to `wortlaut` (no `owner_sub` record in `Recording`, `CalendarConnection`, or `McpOAuthGrant`) is classified fail-closed as `external` and receives the full linkless email until they authenticate once or the operator configures `WORTLAUT_OIDC_ALLOWED_DOMAINS`.
*   **Breaking config & failure-notice shift:** Existing deployments with `WORTLAUT_ENABLE_SMTP = true` and `WORTLAUT_MAIL_REPLY_TO_SENDER = false` will begin emailing recorded inviters by default (instead of only `WORTLAUT_RESULT_RECIPIENTS`), and headless IMAP-only users will no longer receive SMTP failure bounces on lobby timeouts or empty rooms (failures remain visible in the Web-UI).
*   **Stateless SMTP pacing under peak bursts:** With `max_active_meetings = 15`, top-of-the-hour completions open one short TLS connection per recipient sequentially inside the advisory lock; SMTP relays with per-minute limits (e.g., Exchange Online's 30 msg/min) may return temporary `4xx` codes, which are absorbed by retry backoff.

## Alternatives Considered

### Alternative A: Shipping In-Call `#protokoll <email>` Chat Opt-In in Phase 1

*   **Pros:** Allows non-inviter calendar attendees (including external guests) to opt in during the call without post-call action from the organizer.
*   **Cons:** Requires browser-worker changes across four conference providers (chat pane restoration on Webex and when chat intro is disabled, tail scanning beyond 128 chat messages, and command parsing across DOM, JSON, and protobuf feeds). Exposes participant email addresses in public meeting chat, allows any participant to submit another calendar invitee's address (including `declined` invitees), cannot confirm typos without creating an email-enumeration oracle, fails on manual/MCP recordings with empty attendee lists, and expands Phase 1 scope and regression risk.
*   **Reason for Rejection:** Deferred to Phase 2 so Phase 1 fixes multi-inviter delivery, bearer-link exposure, empty-recording suppression, and migration safety with no worker changes. Phase 2 can evaluate a Web-UI `"Send protocol by email"` action alongside or instead of hardened chat opt-in on top of the same `delivery_recipients` infrastructure.

### Alternative B: Keeping a Protocol Link in `build_chat_intro()` (Bearer Link or Plain OIDC Link)

*   **Pros:** Leaving the existing login-free bearer link gives every attendee in chat instant access without login; replacing it with a plain OIDC link gives internal users a clickable shortcut in chat.
*   **Cons:** Keeping the login-free bearer link in public meeting chat contradicts removing bearer links from external emails and exposes unauthenticated 30-day read access to anyone in the call. Posting a plain OIDC link creates login-wall confusion for external guests and produces dead links on API-token-only instances where no OIDC provider is configured.
*   **Reason for Rejection:** Omitting the protocol URL from `build_chat_intro()` keeps the chat notice short, uniform for internal and external guests, and free of leaked tokens or broken links while retaining the `/privacy` link and in-call chat controls.

### Alternative C: Altering `deliveries` Primary Key In-Place or Packing Per-Recipient State into JSONB

*   **Pros:** Changing `deliveries` PK in-place to `(recording_id, recipient_email)` avoids adding a new table; packing per-recipient state into JSONB columns on the existing 1:1 `deliveries` row avoids a schema migration.
*   **Cons:** Replacing `deliveries` PK in-place breaks `GET /v1/recordings` keyset pagination via row multiplication, breaks existing 1:1 lookups, and makes rollback destructive. Packing per-recipient state into JSONB complicates per-recipient `4xx`/`5xx` retry scheduling, `delivery_unknown` isolation, unique `Message-ID` constraints, and SQL RBAC predicates.
*   **Reason for Rejection:** Adding a child table `delivery_recipients` with a 1:1 parent `deliveries` rollup header keeps pagination and rollback intact while providing normalized per-recipient state and direct SQL predicates.

### Alternative D: Shared `To:` Email, Stateful SMTP Pooling, and Keeping Failed-Join Error Emails

*   **Pros:** One SMTP call per recording or pooled TLS reuse minimizes connections; failed-join emails notify headless IMAP-only users when a bot times out in the lobby.
*   **Cons:** A shared `To:` header cannot deliver separate internal (OIDC link) and external (linkless) bodies, exposes recipient addresses to one another, and couples partial bounces across recipients. Stateful cross-recording TLS pooling risks out-of-sync SMTP session errors after `5xx`/partial `DATA` failures for negligible throughput gain at `max_active_meetings = 15`. Failed-join emails generated unwanted error notifications without adding information beyond the Web-UI.
*   **Reason for Rejection:** Stateless per-recipient SMTP messages (reusing one rendered export pass per recording) preserve audience isolation and protocol simplicity, and suppressing failed-join/empty-transcript emails with a persisted `suppressed` state eliminates unwanted error mail without leaving stuck `"Pending"` entries.

### Alternative E: Sending One-Shot Email Immediately on Transient LLM Summary Failure

*   **Pros:** Avoids adding retry state to post-call finalization.
*   **Cons:** A transient 1–5 second Ollama or OpenAI 429/502 error causes finalization to mark processing `"completed"` without a summary, permanently sending a one-shot email without a summary that cannot be resent later.
*   **Reason for Rejection:** A bounded 3-attempt transient retry window (`15s`, `45s` backoff reusing `summary_claim_until`) protects the one-shot email against brief LLM outages while still allowing completion during extended LLM downtime.

## Non-Functional Requirements

*   **Security & Privacy:**
    *   Internal vs. external recipient classification fails closed to `external` when no OIDC provider is configured, and when `WORTLAUT_OIDC_ALLOWED_DOMAINS` is empty for any address not matching a verified internal account (`owner_sub IS NOT NULL`).
    *   No login-free `wortlaut-read-...` bearer tokens appear in outbound emails or `build_chat_intro()`.
    *   All LLM-generated summary fields are sanitized via a shared helper (`llm.sanitize_llm_plain_text()`) across `export_data()`, email bodies, export attachments, previous-meeting context, and summary preview/generation endpoints (Threat Model Chain 3).
    *   Each recipient receives an individual SMTP message (single `To:`); external recipients are excluded from OIDC recording RBAC; `GET /v1/recordings`, `GET /v1/recordings/{id}`, and `POST /v1/recordings/{id}/delivery/retry` enforce role-scoped visibility.
    *   Data retention defers transcript and metadata erasure while any `delivery_recipients` row is `sending` and deletes all `delivery_recipients` rows plus `inviter_emails` at retention expiry; `DELETE /v1/recordings/{id}` rejects deletion with `409` before mutating S3 or DB state while any recipient is `sending`.
    *   Logs and metrics never contain plaintext email addresses, raw SMTP rejection text, subjects, or transcript bodies; `wortlaut.audit` logs every dispatch and admin retry.
*   **Performance & Quotas:**
    *   `export_data()` and export serialization/ZIP compression execute once per recording per pass (cached across candidate creation and pending dispatch within the same tick).
    *   The mail pass runs under a PostgreSQL advisory lock on an `AUTOCOMMIT` connection (explicitly unlocked in `finally:`), holds short per-recording DB transactions never spanning SMTP I/O, enforces a `25`-recipient ceiling per recording, uses stateless 15-second TLS `transmit()` calls, and classifies SMTP `5xx` replies as terminal without retry.
*   **Rollout, Backward Compatibility & Rollback:**
    *   The schema migration is expand-only (adds `delivery_recipients` without altering `deliveries` PK), transitions legacy `sending` rows to `delivery_unknown` and legacy `pending` rows to `suppressed`, and inserts `pre_migration_cutoff` tombstones (`ON CONFLICT DO NOTHING`) for all existing completed and failed recordings without a `Delivery` row; the mail pass additionally enforces a 24-hour freshness guard on newly created deliveries.
    *   Migration downgrade drops `delivery_recipients`, remaps `partial` parent rows to `failed`, and **preserves** `pre_migration_cutoff` tombstones so rolling back never replays historical emails.
    *   `WORTLAUT_MAIL_REPLY_TO_SENDER` remains accepted in configuration as a deprecated no-op; `FAILURE_REASONS` remains exported from `wortlaut.mail`; both the default multi-inviter activation and failed-join suppression are documented as breaking behavioral changes.

## Additional Resources

*   [GitHub Issue #42](https://github.com/mayflower/wortlaut/issues/42): `[Feature]: Email an Meeting-Teilnehmer mit Link auf das Protokoll`
*   [docs/security-threat-model.md](../security-threat-model.md): MAESTRO Threat Model (Chain 3 external egress sanitization & T8 auditability)
*   [docs/configuration.md](../configuration.md): SMTP, IMAP, OIDC, and calendar OAuth configuration reference

## Future Improvements

*   **Phase 2 — Non-Inviter & External Attendee Sharing:** Add a post-review Web-UI `"Send protocol by email"` action (`POST /v1/recordings/{id}/send-email`) allowing an authenticated inviter to select attendees from `protocol_meta.attendee_emails` (or add an external address) after verifying the transcript, and/or evaluate a hardened in-call `#protokoll <email>` chat command across Meet, Teams, Webex, and Zoom — reusing Phase 1's `delivery_recipients` table and external linkless renderer.
*   **Bilingual DE/EN Email Localization:** Add English date/duration formatters alongside the existing German helpers in `exports.py` and localize `mail.py` HTML/plain templates based on `WORTLAUT_DEFAULT_LOCALE`.
*   **Cross-Channel Recording Deduplication:** Extend OAuth recording deduplication to manual REST, MCP, and IMAP `.ics` scheduling so co-inviters across mixed channels collapse onto one recording.
*   **Per-User Email Notification Preferences:** Allow individual OIDC users to opt out of automatic protocol emails while keeping calendar sync and Web-UI access active.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Execute in four sequential, buildable phases with a validation checkpoint after each phase.

### Phase A: Schema, ORM, Leaf Validation & Shared Audit Module

#### 1. `services/meeting/migrations/versions/0035_delivery_recipients.py` (Create)

*   **Type / Scope**: Alembic Database Migration (`revision = "0035"`, `down_revision = "0034"`)
*   **Proposed Changes**:
    *   Create table `delivery_recipients`:
        *   `id` (`Uuid`, PK)
        *   `recording_id` (`Uuid`, FK → `deliveries.recording_id` `ON DELETE CASCADE`, NOT NULL)
        *   `recipient_email` (`String(320)`, NOT NULL)
        *   `recipient_class` (`String(16)`, NOT NULL, `CHECK (recipient_class IN ('internal', 'external'))`)
        *   `source` (`String(32)`, NOT NULL, `CHECK (source IN ('inviter', 'result_recipient'))`)
        *   `message_id` (`String(300)`, UNIQUE, NOT NULL)
        *   `status` (`String(32)`, NOT NULL, `server_default="pending"`, `CHECK (status IN ('pending', 'sending', 'delivered', 'failed', 'delivery_unknown'))`)
        *   `attempts` (`Integer`, NOT NULL, `server_default="0"`)
        *   `retry_at` (`DateTime(timezone=True)`, nullable)
        *   `smtp_code` (`Integer`, nullable)
        *   `error` (`String(64)`, nullable)
        *   `sending_started_at` (`DateTime(timezone=True)`, nullable)
        *   `delivered_at` (`DateTime(timezone=True)`, nullable)
        *   `UniqueConstraint("recording_id", "recipient_email", name="uq_delivery_recipients_recording_email")`
        *   Index `ix_delivery_recipients_recording_id` on `(recording_id)` and partial index `ix_delivery_recipients_active` on `(status, retry_at)` with `postgresql_where=sa.text("status IN ('pending', 'sending')")`.
    *   In `upgrade()`:
        *   Execute `UPDATE deliveries SET status = 'delivery_unknown', error = 'process_interrupted' WHERE status = 'sending'` so no legacy in-flight row wedges retention or deletion.
        *   Execute `UPDATE deliveries SET status = 'suppressed', error = 'pre_migration_cutoff', retry_at = NULL WHERE status = 'pending'` so legacy pending rows do not remain stuck without children.
        *   Backfill `pre_migration_cutoff` tombstone rows idempotently via `INSERT INTO deliveries (recording_id, message_id, status, recipients, accepted_recipients, refused_codes, attempts, error) SELECT r.id, '<wortlaut.cutoff.' || replace(r.id::text, '-', '') || '@local>', 'suppressed', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 0, 'pre_migration_cutoff' FROM recordings r WHERE r.processing IN ('completed', 'failed') ON CONFLICT (recording_id) DO NOTHING`.
    *   In `downgrade()`: drop `ix_delivery_recipients_active`, `ix_delivery_recipients_recording_id`, and `delivery_recipients`; execute `UPDATE deliveries SET status = 'failed' WHERE status = 'partial'`; **preserve** `error = 'pre_migration_cutoff'` tombstone rows so rolling back cannot replay 30 days of historical emails.

#### 2. `services/meeting/src/wortlaut/models.py` (Modify)

*   **Type / Scope**: SQLAlchemy ORM Model
*   **Proposed Changes**:
    *   Add `DeliveryRecipient` mapped to `delivery_recipients` mirroring all columns, `ForeignKey("deliveries.recording_id", ondelete="CASCADE")`, `UniqueConstraint`, all three `CheckConstraint`s, and both `Index` declarations (`ix_delivery_recipients_recording_id` and `ix_delivery_recipients_active`) in `__table_args__`.
    *   Keep `Delivery` 1:1 on `recording_id` PK (`deliveries` legacy JSONB fields stay empty `[]`/`{}` on new deliveries).

#### 3. `services/meeting/src/wortlaut/validation.py` (Modify)

*   **Type / Scope**: Leaf Validation & Inviter Metadata Helpers (depends only on `wortlaut.settings`; avoids circular imports)
*   **Proposed Changes**:
    *   Add `normalize_routable_email(raw: str | None) -> str | None`: strip whitespace and lowercase the input; reject empty strings, length `> 320`, whitespace, CR/LF or other control characters, `addr.count("@") != 1`, empty local part, leading/trailing dots or missing `.` in domain, non-routable suffixes (`.local`, `.localhost`, `.invalid` or exact `local`/`localhost`/`invalid`), and `ui-import@wortlaut.example.org`, while accepting RFC 2606 `@example.org` and `@example.com` addresses for tests.
    *   Add `add_inviter_email(meta: dict[str, Any] | None, email: str | None) -> dict[str, Any]`: always return a new shallow-copied `dict`. When `normalize_routable_email(email)` is `None`, return the copy unchanged **without** creating an empty `"inviter_emails": []` key (preserving pre-deploy fallback when an API-operator recording later links a `CalendarEntry`). Otherwise add the normalized address to a sorted deduplicated `meta["inviter_emails"]` list and return the copy.
    *   Add `remove_inviter_email(meta: dict[str, Any] | None, email: str | None) -> dict[str, Any]`: return a new shallow-copied `dict`, removing the normalized address from `meta["inviter_emails"]` and **retaining** `"inviter_emails": []` when the last inviter is removed (so toggling `auto_record=False` does not fall back to `recording.owner_email`).

#### 4. `services/meeting/src/wortlaut/audit.py` (Create) and Callers (`app.py`, `mcp_server.py`, `templates.py`)

*   **Type / Scope**: Shared Structured Audit Logger Module
*   **Proposed Changes**:
    *   Create `services/meeting/src/wortlaut/audit.py` with:
        *   `audit_safe(value: object, *, max_len: int = 160) -> str` (neutralizing CR/LF and control characters identically to existing `app.py:1307`).
        *   `emit_audit_event(event: str, **fields: object) -> None` logging `audit_event=<event> k1=v1 ...` to `logging.getLogger("wortlaut.audit")` with every value passed through `audit_safe()`.
    *   Update `app.py`, `mcp_server.py`, and `templates.py` to import `audit_safe` from `wortlaut.audit` and re-export `_audit_safe = audit_safe` (preserving existing log lines and `test_ai_security.py:473-485` direct attribute checks).

*   **Phase A Checkpoint**: Run `alembic upgrade head`, `alembic downgrade 0034`, `alembic upgrade head` against disposable PostgreSQL 17; run `make lint` and `uv run --directory services/meeting pytest tests/test_ai_security.py`.

---

### Phase B: Inviter Tracking, Shared Summary Sanitization & Transient LLM Retry

#### 5. `services/meeting/src/wortlaut/exports.py` (Modify)

*   **Type / Scope**: Shared LLM Summary Sanitization & Linkless Markdown Export
*   **Proposed Changes**:
    *   Extract `sanitize_summary_payload(raw_summary: dict[str, Any]) -> dict[str, Any]` calling `llm.sanitize_llm_plain_text()` with `preserve_newlines=True` on `summary["summary"]` and `preserve_newlines=False` on `decisions[].text`, `topics[].title`, `topics[].details`, `action_items[].owner`, `action_items[].task`, and `action_items[].due`.
    *   Call `sanitize_summary_payload()` inside `_resolve_summary()` (`exports.py:1819-1895`, after `_apply_text_replacements()`), sanitizing newly generated and previously stored summaries for `export_data()`, email bodies, export attachments, Web-UI, and MCP.
    *   Add optional keyword parameter `include_links: bool = True` to `render_export(data, fmt, *, include_links: bool = True)`. When `fmt == "md"` and `include_links is False`, omit `{public_base}/ui#view=meetings&id=...` URLs from transcript timestamps (`exports.py:1955-1965`) and screen-share keyframe citations (`exports.py:2075-2082`).

#### 6. `services/meeting/src/wortlaut/calendar_oauth.py` (Modify)

*   **Type / Scope**: OAuth Calendar Sync, Deduplication, Reactivation & Previous-Context Sanitization
*   **Proposed Changes**:
    *   Add imports: `delete` from `sqlalchemy`, `Delivery` from `wortlaut.models`, `add_inviter_email` and `remove_inviter_email` from `wortlaut.validation`, and `sanitize_summary_payload` from `wortlaut.exports`.
    *   Add `conn: CalendarConnection | None = None` to `_reconcile_synced_event_recording()` (resolving via `db.get(CalendarConnection, ev.connection_id)` if `None`), and pass `conn` from all **6** call sites (`calendar_oauth.py:1365`, `1413`, `1554`, `1590`, `1623`, and `1873` `update_calendar_connection_settings`). Resolve inviter address as `conn.account_email` when `ev.owner_email == "operator@local"`, else `ev.owner_email`.
    *   Eliminate `FOR KEY SHARE` → `FOR UPDATE` deadlocks: replace `.with_for_update(key_share=True)` with direct `.with_for_update()` in `_find_canonical_meeting_recording()` (`1025`), idempotency lookup (`1117`), and `apply_synced_events()` (`1388`), and lock both `recording` and `canonical` in canonical `Recording.id ASC` order `FOR UPDATE` before mutating `protocol_meta["inviter_emails"]`.
    *   Call `add_inviter_email()` when creating or linking a confirmed `auto_record=True` event, merge `protocol_meta["inviter_emails"]` from any superseded recording during deduplication (`calendar_oauth.py:1086-1089`), and call `remove_inviter_email()` when `auto_record` is turned off while `recording.participation != "ended"` (skipping removal if another active `CalendarSyncedEvent` on the same recording resolves to the same inviter email).
    *   When reactivating a previously cancelled `Recording` (`calendar_oauth.py:1159-1166`), execute `delete(Delivery).where(Delivery.recording_id == recording.id, Delivery.status == "suppressed")`.
    *   In `_format_previous_series_context()` (`calendar_oauth.py:1879-1936`), sanitize `rec.protocol_meta["summary"]` via `sanitize_summary_payload()`.
    *   Do not modify `publish_protocol_link_to_calendar_events()` or `build_protocol_reader_url()` (calendar writeback already applies `_sanitize_calendar_summary_text()`).

#### 7. `services/meeting/src/wortlaut/calendar.py` & `services/meeting/src/wortlaut/recurrence.py` (Modify)

*   **Type / Scope**: IMAP `.ics`, Instant-Invite Scheduling & Series Expansion
*   **Proposed Changes**:
    *   In `import_event()` in `calendar.py` (which also handles `instant_calendar()` invites): relax the `if attendee_emails or agenda:` guard (`calendar.py:398`) so `protocol_meta` is updated unconditionally; lock `Recording` `FOR UPDATE`; record `entry.organizer` (and the authenticated sender address on single-occurrence invites when distinct and routable) via `validation.add_inviter_email()`; and include `entry.organizer` in `protocol_meta["attendee_emails"]`.
    *   In `recurrence.py`: import `delete` from `sqlalchemy` and `Delivery` from `wortlaut.models`; record `entry.organizer` in `inviter_emails` and `attendee_emails` on expanded occurrences (without modifying `calendar_entries`); and delete any `Delivery` row with `status == "suppressed"` when restoring a cancelled occurrence (`recurrence.py:163-167`).

#### 8. `services/meeting/src/wortlaut/mcp_server.py` (Modify)

*   **Type / Scope**: MCP `schedule_recording` Tool
*   **Proposed Changes**:
    *   When `schedule_recording` creates a recording for an authenticated user, record `recording.owner_email` via `validation.add_inviter_email()` into `protocol_meta["inviter_emails"]`.

#### 9. `services/meeting/src/wortlaut/asr.py` (Modify)

*   **Type / Scope**: Finalization & Bounded Transient LLM Summary Retry
*   **Proposed Changes**:
    *   In `finalize_processing()` (`asr.py:964-1084`): reuse existing `protocol_meta["summary_claim_until"]` (`asr.py:980-986`) for transient retry backoff.
    *   Check `_streams_and_jobs_ready()` `failed` (`asr.py:991, 1052`) **before** applying LLM retry deferral so a failed ASR job is never masked by an LLM retry; pop `summary_retry_count` on ASR failure and on summary success.
    *   Classify LLM errors matching `llm.py:212, 258`: retry only transient errors (`*_timeout`, `*_unreachable`, `*_empty_summary`, `*_invalid_json`, `httpx.HTTPError`, `TimeoutError`, and `*_http_<code>` where `code == 429` or `500 <= code <= 599`); never retry `*_http_401`, `*_http_403`, `*_http_404`, `llm_not_configured`, or `llm_summary_disabled`.
    *   On a transient error with `summary_retry_count < 2` (3 total attempts: initial + 2 retries at `15s` and `45s`), increment `protocol_meta["summary_retry_count"]`, set `protocol_meta["summary_claim_until"] = (now + timedelta(seconds=backoff)).isoformat()`, and keep `recording.processing = "processing"`.
    *   Once `summary_retry_count >= 2` or on a non-transient error, pop `summary_retry_count` and `summary_claim_until` and transition to `recording.processing = "completed"`.

*   **Phase B Checkpoint**: Run `make lint` and `uv run --directory services/meeting pytest tests/test_calendar.py tests/test_recurrence.py tests/test_processing.py tests/test_mcp.py`.

---

### Phase C: Audience Classification, Per-Recipient SMTP Engine, API Guards & Retention

#### 10. `services/meeting/src/wortlaut/settings.py` (Modify)

*   **Type / Scope**: Application Configuration (`Settings`)
*   **Proposed Changes**:
    *   Keep `mail_reply_to_sender: bool = False` with a deprecation comment noting it is ignored (multi-inviter delivery is active whenever `enable_smtp=True` and `smtp_host` is set) so existing `.env` files boot without errors.
    *   Do not add environment variables for the 24-hour freshness guard or the 25-recipient cap; define both as module constants in `mail.py`.

#### 11. `services/meeting/src/wortlaut/oidc.py` (Modify)

*   **Type / Scope**: Fail-Closed Audience Classification & RBAC Predicates
*   **Proposed Changes**:
    *   Add imports: `CalendarConnection`, `DeliveryRecipient`, and `McpOAuthGrant` from `wortlaut.models`.
    *   Add optional `settings: Settings | None = None` to `get_configured_auth_providers()`, `has_any_auth_provider()`, and `is_admin_email(email, settings=None)` (defaulting to `get_settings()`) so callers passing `settings` get consistent evaluation across all checks.
    *   Add `is_internal_recipient(db: Session, email: str, settings: Settings | None = None) -> bool`:
        *   Normalize `clean = email.strip().lower()`, and resolve `cfg = settings or get_settings()`.
        *   Return `False` if `not has_any_auth_provider(cfg)`.
        *   Return `True` if `is_admin_email(clean, cfg)`.
        *   If `cfg.oidc_allowed_domains` is non-empty, compute `allowed = {d.strip().lower() for d in cfg.oidc_allowed_domains if d.strip()}` and return `domain in allowed`.
        *   Otherwise (when `oidc_allowed_domains` is empty), return `True` if a row with `owner_sub IS NOT NULL` and `func.lower(Model.owner_email) == clean` exists in `Recording`, `CalendarConnection`, or active `McpOAuthGrant` (`revoked_at IS NULL` and `refresh_expires_at > now`); otherwise return `False`.
    *   Update `user_recording_access_predicate()` (`can_access_recording()` already delegates to it at `oidc.py:776-780`): match `DeliveryRecipient` rows where `func.lower(DeliveryRecipient.recipient_email) == user_email` and `DeliveryRecipient.recipient_class == "internal"`, plus legacy `Delivery` rows with zero `DeliveryRecipient` children where `Delivery.recipients.contains([user_email])`. Never grant OIDC access from `external` recipient rows.

#### 12. `services/meeting/src/wortlaut/mail.py` (Modify)

*   **Type / Scope**: Core Email Renderer, Multi-Inviter Resolver & Stateless Per-Recipient SMTP Engine
*   **Proposed Changes**:
    *   Remove unused imports (`shlex`, `urlsplit`, `export_reader_token`) so `ruff` passes.
    *   Define module constants `_DELIVERY_FRESHNESS_WINDOW = timedelta(hours=24)`, `_MAX_RECIPIENTS_PER_RECORDING = 25`, `_SENDING_LEASE_TIMEOUT = timedelta(minutes=2)`, and `_SMTP_ADVISORY_LOCK_KEY = 0x574F52544D41494C`.
    *   Keep `FAILURE_REASONS` and `NORMAL_COMPLETED_REASONS` exported; remove `_build_failed_join_bodies()`, legacy `build_message()`, and all `export_reader_token()` / `export_reader_nonce` / `reader_url` / `curl` bearer snippets.
    *   Add `render_recording_payload(db, recording) -> RecordingMailPayload` computing `export_data(db, recording)` (already sanitized by `exports.py`), checking non-empty exported segments (`any((s.get("text") or "").strip() for s in data["segments"])`), and building once per recording: shared `.txt`/`.vtt`/`.json` byte buffers, `md_internal` (`render_export(data, "md", include_links=True)`), `md_external` (`render_export(data, "md", include_links=False)`), and corresponding `zip_internal` / `zip_external` archives.
    *   Add `build_recipient_message(payload, recording, recipient_row) -> tuple[EmailMessage, Literal["raw", "zip_all", "body_only"]]`:
        *   Set single `To: <recipient_row.recipient_email>` and unique `Message-ID: <wortlaut.{rec_hex}.{recipient_id_hex[:12]}@{domain}>`.
        *   Append a one-line German provenance footer (`"Sie erhalten diese E-Mail, weil Sie wortlaut für dieses Meeting eingeplant haben."` for `inviter` vs. `"Sie erhalten diese E-Mail als konfigurierter Protokoll-Empfänger dieser wortlaut-Instanz."` for `result_recipient`).
        *   For `internal` recipients, include `{public_base}/ui#view=meetings&id={recording.id}` and use `md_internal` / `zip_internal`. For `external` recipients, omit all `wortlaut` URLs, Web-UI action buttons, `"in der Web-Ansicht"` text, and slide-count notes, and use `md_external` / `zip_external`.
        *   Apply the 3-tier token-free attachment fallback (`raw` → `zip_all` → `body_only`), keeping HTML + plain-text alternatives and tier-appropriate German attachment footers in all three tiers, checking `len(message.as_bytes()) <= settings.mail_attachment_limit_bytes`. Raise `_MessageTooLargeError` if Tier 3 still exceeds the limit.
    *   Add `resolve_delivery_recipients(db, recording, settings) -> list[tuple[str, str, str]]` (`(email, recipient_class, source)`):
        *   If `"inviter_emails"` exists in `protocol_meta`, read it; otherwise (pre-deploy scheduled recording fallback) collect `recording.owner_email`, `CalendarEntry.organizer`, and `CalendarSyncedEvent` (`status == "confirmed"` and `auto_record is True`, resolving `conn.account_email` for `operator@local`).
        *   Add explicit case-insensitive `settings.result_recipients` entries keyed by `CalendarEntry.organizer`, `recording.owner_email`, or any resolved inviter (excluding key `"default"`, normalizing each entry via `normalize_routable_email()`, `source="result_recipient"`).
        *   If zero routable inviters resolved, add `settings.result_recipients.get("default", [])` (`source="result_recipient"`).
        *   Deduplicate (preferring `source="inviter"`), sort by `(0 if source == "inviter" else 1, email)`, cap at `[:_MAX_RECIPIENTS_PER_RECORDING]` (logging a PII-free warning on truncation), and classify each via `oidc.is_internal_recipient(db, email, settings)`.
    *   Update `transmit(message, recipient_email) -> tuple[Literal["accepted", "retryable", "permanent_failed", "unknown"], int | None, str | None]`: open a new stateless 15-second TLS SMTP connection per send and map outcomes to bounded non-PII error codes:
        *   Missing `smtp_host` → `("permanent_failed", None, "smtp_host_missing")`; missing `smtp_password` → `("permanent_failed", None, "smtp_credentials_missing")`.
        *   `SMTPRecipientsRefused` or non-empty `refused` dict: inspect recipient's SMTP code (`400 <= code < 500` → `("retryable", code, "smtp_4xx")`; `500 <= code < 600` → `("permanent_failed", code, "smtp_5xx")`).
        *   `SMTPAuthenticationError` / `SMTPResponseException`: `400 <= code < 500` → `("retryable", code, "smtp_4xx")`; `500 <= code < 600` → `("permanent_failed", code, "smtp_5xx")`.
        *   `OSError` / other `SMTPException`: `("unknown", None, "smtp_disconnected")` if post-`DATA`, else `("retryable", None, "smtp_disconnected")`.
    *   Add `recompute_delivery_rollup(delivery, recipients)` implementing the 6-level rollup precedence (`sending` → `delivered` → `partial` → `pending` → `delivery_unknown` → `failed`), setting `delivery.delivered_at = max(delivered timestamps)` (preserved during `partial` retry `sending`), `delivery.attempts = max(attempts)`, `delivery.retry_at = min(pending retry_at)`, and `delivery.error = None` for `delivered`/`pending`/`sending` (else first `delivery_unknown` error or first `failed` error in sorted email order), keeping legacy `delivery` JSONB fields empty (`[]`/`{}`).
    *   Refactor `smtp_pass(engine)`:
        *   Acquire `pg_try_advisory_lock(_SMTP_ADVISORY_LOCK_KEY)` on an `AUTOCOMMIT` connection, and always run `pg_advisory_unlock(_SMTP_ADVISORY_LOCK_KEY)` in `finally:` (calling `lock_conn.invalidate()` if unlock raises, matching `rag.py:1225-1270`).
        *   Inside the lock, recover any `delivery_recipients` row stuck in `status == "sending"` with `sending_started_at < now - _SENDING_LEASE_TIMEOUT` to `status = "delivery_unknown", error = "process_interrupted"` and recompute parent rollups.
        *   Keep a per-pass `rendered_cache: dict[uuid.UUID, RecordingMailPayload]` so a newly completed recording renders `export_data()` and ZIP buffers only once across candidate creation and pending dispatch.
        *   Query candidate recordings lacking a `Delivery` row (`LEFT JOIN deliveries WHERE deliveries.recording_id IS NULL AND processing IN ('completed', 'failed') AND transcript_deleted_at IS NULL AND metadata_deleted_at IS NULL`), using `domain = parseaddr(settings.smtp_from)[1].rsplit("@", 1)[-1] if "@" in parseaddr(settings.smtp_from)[1] else "localhost"` for parent `Delivery.message_id = f"<wortlaut.{recording.id.hex}@{domain}>"`:
            *   If `processing == "failed"` → persist `Delivery(status="suppressed", error="processing_failed")`.
            *   Else if `(recording.processing_finished_at or recording.ends_at) < now - _DELIVERY_FRESHNESS_WINDOW` → persist `Delivery(status="suppressed", error="delivery_window_expired")`.
            *   Else compute `payload = render_recording_payload(db, recording)`. If exported segments are empty, persist `Delivery(status="suppressed", error=...)` (`"cancelled"` if `cancelled_at` is set, `"failed_join"` if `effective_participation_reason(payload.data) in FAILURE_REASONS`, or `"empty_transcript"` otherwise).
            *   Else resolve recipients; if empty, persist `Delivery(status="suppressed", error="no_recipients")`.
            *   Else create parent `Delivery` + child `DeliveryRecipient` rows and store `payload` in `rendered_cache[recording.id]`.
        *   Query recordings with pending `DeliveryRecipient` rows (`status == "pending"` and `(retry_at IS NULL OR retry_at <= now)`) joined with `Recording`:
            *   If `recording.transcript_deleted_at is not None` or `recording.metadata_deleted_at is not None`, mark pending children terminal `failed` (`error = "transcript_deleted"`) and recompute rollup.
            *   Otherwise fetch `payload` from `rendered_cache` (or render once) and iterate over pending child rows:
                *   Build `(message, attachment_tier) = build_recipient_message(...)` **before** committing `status = "sending"`; on `_MessageTooLargeError` or `ValueError`/`TypeError`/`UnicodeError`, mark child terminal `failed` (`message_too_large` / `mail_configuration_invalid`), recompute rollup, commit, and skip `transmit()`.
                *   Lock `Recording` → `Delivery` → `DeliveryRecipient` (`FOR UPDATE`), verify `transcript_deleted_at is None and metadata_deleted_at is None`, commit `status = "sending", sending_started_at = now, attempts += 1`.
                *   Call stateless `transmit(message, recipient_email)`.
                *   Reload child + parent (`if row is None: continue`), apply `accepted` / `retryable` / `permanent_failed` / `unknown` transition, recompute parent rollup, commit, and emit a PII-free `wortlaut.mail` log entry and `audit.emit_audit_event("mail.delivery.dispatch", recording_id=..., recipient_id=..., recipient_class=..., source=..., attachment_tier=..., status=..., smtp_code=..., error=...)`.
    *   Update `delivery_json(delivery, recipients=None, *, principal=None, include_recipients=False)`:
        *   When `delivery is None`: return `{"status": "not_configured"}` if `not settings.enable_smtp` else `{"status": "pending", "error": None, "delivered_at": None}`.
        *   Base rollup (returned on `GET /v1/recordings`, for reader tokens, and fail-closed whenever `not include_recipients` or `principal is None`): `{"status": delivery.status, "error": delivery.error, "delivered_at": delivery.delivered_at}`.
        *   When `include_recipients=True` and `(principal.is_admin or principal.kind == "operator")`: add `"recipient_counts": {"total", "pending", "sending", "delivered", "failed", "delivery_unknown"}` and `"recipients": [{"id", "recipient_email", "recipient_class", "source", "status", "attempts", "smtp_code", "error", "retry_at", "delivered_at"}]` (empty list and zero counts on legacy rows lacking children).
        *   When `include_recipients=True` and non-admin OIDC user (`principal.kind == "user" and not principal.is_admin`): omit `"recipient_counts"` and add `"recipients"` containing only the caller's own matching entry (0 or 1 item).

#### 13. `services/meeting/src/wortlaut/app.py` (Modify)

*   **Type / Scope**: FastAPI Routes, Chat Intro, Rejoin, Delete Guard & Metrics
*   **Proposed Changes**:
    *   Add imports: `DeliveryRecipient` from `wortlaut.models`, `add_inviter_email` and `remove_inviter_email` from `wortlaut.validation`, `emit_audit_event` from `wortlaut.audit`, and `sanitize_summary_payload` from `wortlaut.exports`.
    *   `create_recording()` and `import_calendar_message()` (`app.py:1091-1112`): lock `Recording` `FOR UPDATE` and record `recording.owner_email` (and authenticated uploader `principal.email` unconditionally in `import_calendar_message()`) via `add_inviter_email()` into `protocol_meta["inviter_emails"]`.
    *   `create_recording_summary()` (`app.py:2413-2447`) and `preview_summary_template_endpoint()` (`app.py:1339-1368`): sanitize returned summary payloads via `sanitize_summary_payload()`.
    *   `calendar_oauth_disconnect()` (`app.py:1204-1244`): collect distinct `ev.recording_id`, lock `Recording` rows in `Recording.id ASC` order `FOR UPDATE`, resolve inviter (`conn.account_email if conn.owner_email == "operator@local" else conn.owner_email`), and call `remove_inviter_email()` for all `rec.participation != "ended"` unless another active `CalendarSyncedEvent` on `rec` (different `connection_id`) resolves to the same email.
    *   `build_chat_intro(display_name, inviter, _recording, settings)` (`app.py:2937-2980`): keep the 4-argument signature (`_recording: Recording | None = None` so `vulture` and callers pass cleanly), remove `chat_reader_token()` and `recording_url`, and emit only bot name, inviter label, chat controls (`"no"` / `"opt out"` | `#pause` / `#resume`), and `/privacy` URL (`?lang=en` for English).
    *   `rejoin_recording()` (`app.py:2144-2156`): delete an existing `Delivery` only when `existing_delivery.status == "suppressed"`; preserve all non-suppressed `Delivery` / `delivery_recipients` rows; pop `summary_retry_count` from `protocol_meta`.
    *   `worker_status()` (`app.py:3208-3210`): check `AudioStream` joined through `Attempt` across all attempts for `recording.id` (`Attempt.recording_id == recording.id`) so a failed rejoin attempt cannot bypass `finalize_processing()` and LLM summarization when an earlier attempt captured audio.
    *   `list_recordings()` (`app.py:1712`): call `delivery_json(delivery, include_recipients=False)`.
    *   `get_recording()` (`app.py:1781-1786`): fetch `DeliveryRecipient` rows for `recording.id` and call `delivery_json(delivery, recipients, principal=principal, include_recipients=True)`.
    *   `retry_delivery()` (`app.py:1944-1960`):
        *   Check `principal.is_admin or principal.kind == "operator"` first (return `403` otherwise).
        *   Lock `Delivery` `FOR UPDATE`; require `delivery.status in ("failed", "delivery_unknown", "partial")` (return `409` otherwise).
        *   Lock **all** `DeliveryRecipient` rows for `recording_id` (`order_by(DeliveryRecipient.id.asc()).with_for_update()`), select subset in `("failed", "delivery_unknown")`, and return `409` if empty (including legacy pre-migration rows).
        *   Reset the subset (`status = "pending"`, `error = None`, `retry_at = None`, `smtp_code = None`, `sending_started_at = None`, `attempts = 0`), call `recompute_delivery_rollup(delivery, all_children)`, commit, emit `emit_audit_event("mail.delivery.retry", recording_id=recording_id, actor_kind=principal.kind, actor_sub=principal.sub or "", retried_count=len(retryable))`, and return `delivery_json(delivery, all_children, principal=principal, include_recipients=True)`.
    *   `delete_recording()` (`app.py:2069`, immediately after active-recording `409` at `L2067-2068` and **before** S3 deletion at `L2071`): lock `Delivery` `FOR UPDATE`, check `Delivery.status == "sending"` or any `DeliveryRecipient.status == "sending"`, and return `409` if true; otherwise proceed to S3 cleanup and delete `Delivery` (which cascades to `delivery_recipients`).
    *   `/metrics` (`app.py:1399-1470`): expose two DB-queried Prometheus gauges: `wortlaut_mail_deliveries_total{status}` (grouped by `Delivery.status`) and `wortlaut_mail_delivery_recipients_total{status}` (grouped by `DeliveryRecipient.status`).

#### 14. `services/meeting/src/wortlaut/retention.py` (Modify)

*   **Type / Scope**: Tiered Data Retention & PII Scrubbing
*   **Proposed Changes**:
    *   Import `DeliveryRecipient` from `wortlaut.models`.
    *   Add `_has_sending_delivery(db, recording_id) -> bool` locking `Delivery` `FOR UPDATE` (under existing `Recording` `FOR UPDATE`) and checking `Delivery.status == "sending"` or any `DeliveryRecipient.status == "sending"`.
    *   Guard both transcript expiry (`retention.py:258-281`) and `remove_audio_metadata()` (`retention.py:38-40`) with `_has_sending_delivery()`.
    *   In `remove_audio_metadata()`, delete all `DeliveryRecipient` rows for `recording.id` alongside clearing legacy `Delivery` JSONB fields and `recording.protocol_meta = {}`.

*   **Phase C Checkpoint**: Run `make lint` and `uv run --directory services/meeting pytest tests/test_mail.py tests/test_retention.py tests/test_recordings.py tests/test_ai_security.py`.

---

### Phase D: Web-UI, `/privacy`, Tests & Documentation

#### 15. `services/meeting/src/wortlaut/ui.py` (Modify)

*   **Type / Scope**: Embedded `/privacy` Page (DE & EN)
*   **Proposed Changes**:
    *   Update `ui.py:335-336` (DE: remove `"und verlinkt das Protokoll"`) and `ui.py:621-623` (EN: remove `"and shares a direct link to the transcript"`) so `/privacy` accurately reflects linkless chat introductions.
    *   Document automated one-shot protocol email delivery to meeting inviters (noting external emails contain no Web-UI login links) in both German and English `/privacy` disclosures.

#### 16. `worker/src/ui/types.ts`, `worker/src/ui/i18n.tsx`, `worker/src/ui/api.ts`, `worker/src/ui/components/MeetingDetailView.tsx`, `worker/src/ui/components/DiagnosticsTab.tsx` (Modify)

*   **Type / Scope**: Web-UI Delivery Diagnostics Display & Role-Scoped Retry Gating
*   **Proposed Changes**:
    *   `types.ts`: extend `DeliveryInfo` with `status` values `not_configured | pending | sending | delivered | partial | failed | delivery_unknown | suppressed`, optional `recipient_counts`, and optional `recipients` array matching `delivery_json()`.
    *   `i18n.tsx` & `api.ts`: add DE/EN labels for `not_configured`, `delivered` (replacing/aliasing legacy `sent`), `partial`, and `suppressed`, plus localized labels for all 7 suppression reasons.
    *   `MeetingDetailView.tsx` & `DiagnosticsTab.tsx`: pass `isAdmin` (`authMode.kind === 'operator' && (!authMode.user || authMode.user.isAdmin)`) rather than `isOperator`; gate `canRetryMail` on `isAdmin && Boolean(recording.delivery?.recipients?.some((r) => r.status === 'failed' || r.status === 'delivery_unknown'))` (preventing broken retry buttons on legacy rows); render `suppressed` (with reason), `partial`, and per-recipient details for admins while showing non-admin OIDC users only their own delivery status with the retry button hidden.

#### 17. Tests (`services/meeting/tests/{test_mail,test_retention,test_recordings,test_ai_security,test_processing}.py`, `worker/test/ui-chat-controls.test.ts`) (Modify)

*   **Type / Scope**: Real PostgreSQL 17, Real Local SMTP Test Server, RustFS (local S3-compatible object store), and Web-UI Tests
*   **Proposed Changes**:
    *   `test_mail.py`:
        *   *Fixtures & SMTP helper:* Update `finished_capture()` to insert a non-empty `TranscriptSegment` directly (without inserting a colliding `AsrJob(core_start=0, core_end=16000)` that breaks `test_mail.py:283-297`); extend `Receiver` (`test_mail.py:26-43`) with `handle_RCPT` per-recipient response mapping (`250`, `451`, `550`); update existing assertions in `test_mail.py:154, 165, 179, 190, 199-209, 220` to match `DeliveryRecipient`, fail-closed external vs. OIDC-enabled internal classification, `suppressed` state, and Tier 3 vs. `message_too_large` limits.
        *   *Suppression & cancellation:* Invert `test_failed_join_without_audio_sends_notification_mail` to verify zero emails and `status="suppressed"` (`failed_join`); verify manually stopped recordings (`cancelled_at` set with non-empty transcript) send the protocol email while `cancelled_at` with empty transcript suppresses (`cancelled`).
        *   *Links & 3-tier attachment fallback:* Split large-export bearer test into reader-token endpoint scoping plus internal/external 3-tier fallback tests verifying zero `wortlaut` URLs in external email bodies and `.md` attachments.
        *   *Recipient resolution, classification & retry:* Test multi-inviter OAuth dedup (`auto_record=False` excluded, `operator@local` resolved to `conn.account_email`, toggle-off removal, cancelled-recording reactivation clearing `suppressed`), pre-deploy fallback when `inviter_emails` is absent, `WORTLAUT_RESULT_RECIPIENTS` explicit organizer union vs. `default`-only fallback, 25-recipient cap prioritizing sorted inviters, fail-closed `is_internal_recipient()` when `oidc_allowed_domains == []` (including revoked `McpOAuthGrant`), per-recipient `To:` isolation, immediate terminal `550` vs. `451` retry, `partial` admin retry (`403` for non-admin attendee, `409` on legacy rows or zero retryable children), non-admin recipient redaction on both `GET /v1/recordings` and `GET /v1/recordings/{id}`, >2-minute stale lease recovery (`delivery_unknown`), 24-hour freshness guard (not blocking >24-hour admin retries), `/metrics` gauges, `wortlaut.audit` events, zero-PII `wortlaut.mail` logs, `0035` `upgrade()`/`downgrade()` cutover, and `rejoin_recording()` one-shot preservation.
    *   `test_recordings.py`: update `build_chat_intro()` assertions at `test_recordings.py:1731-1734` and `2141-2176` to verify zero `#token=wortlaut-read-` or `/ui#view=meetings` links in DE and EN chat intros while preserving `/privacy` and chat controls; add tests for multi-attempt rejoin stream check and `DELETE /v1/recordings/{id}` returning `409` (with S3 untouched) while `DeliveryRecipient.status == "sending"`.
    *   `test_processing.py`: test bounded transient LLM summary retry (`15s`/`45s` via `summary_claim_until`), immediate non-retry on permanent `401`/`404`, cleanup of `summary_retry_count` on success/ASR failure, and fallback completion after 3 attempts.
    *   `test_retention.py`: verify both transcript purge and `remove_audio_metadata()` block while any `DeliveryRecipient.status == "sending"` and delete all `delivery_recipients` rows plus `inviter_emails` on expiry.
    *   `test_ai_security.py`: verify URLs injected into LLM summary fields (`summary`, `decisions`, `topics`, `action_items`) are stripped in `export_data()`, email bodies, `.md`/`.txt`/`.json` attachments, and `_format_previous_series_context()`, and verify `external` `DeliveryRecipient` rows never grant OIDC Web-UI access.
    *   `worker/test/ui-chat-controls.test.ts`: verify Diagnostics tab renders `suppressed`, `partial`, `delivered`, and `not_configured` states and hides retry and other recipients for non-admin OIDC users (`authMode.kind === 'operator'`, `user.isAdmin === false`).

#### 18. Documentation (`docs/configuration.md`, `docs/security-threat-model.md`, `README.md`, `README.de.md`, `CHANGELOG.md`, `services/meeting/src/wortlaut/README.md`) (Modify)

*   **Type / Scope**: Operator Documentation, Threat Model & Release Notes
*   **Proposed Changes**:
    *   In `docs/configuration.md`, `README.md`, `README.de.md`, and `CHANGELOG.md`: document the deprecation of `WORTLAUT_MAIL_REPLY_TO_SENDER` (breaking change: multi-inviter delivery is active by default), the `WORTLAUT_RESULT_RECIPIENTS` and `WORTLAUT_MAIL_ALLOWED_SENDER_DOMAINS` rules, the removal of failed-join error emails (breaking change), and the new `mail.delivery.dispatch` / `mail.delivery.retry` entries in `docs/configuration.md:253-259`.
    *   In `docs/security-threat-model.md`: update Chain 3 (`export_data()` and `sanitize_summary_payload()` summary sanitization), bearer-link removal from `mail.py` and `build_chat_intro()`, and `wortlaut.audit` mail delivery events.
    *   In `services/meeting/src/wortlaut/README.md`: document `DeliveryRecipient`, migration `0035`, `validation.py` inviter helpers, `audit.py`, and replacement of `build_message()` with `build_recipient_message()`.

*   **Phase D Checkpoint**: Run the full Verification Plan below.

### Verification Plan

*   **Database Migration Verification**: Run `alembic upgrade head`, `alembic downgrade 0034`, and `alembic upgrade head` against a disposable PostgreSQL 17 instance seeded with pre-migration completed, failed, legacy `sending`, and legacy `pending` recordings (with and without existing `deliveries` rows). Verify that `smtp_pass()` sends zero emails after both upgrade and downgrade, that downgrade remaps `partial` rows to `failed`, and that `make qa` passes the Alembic single-head check.
*   **Static Analysis, Formatting & Security Gates**: Run `make format && make lint && make qa` (Ruff check/format, `basedpyright`, `vulture`, TypeScript `tsc`, Biome, Knip, Alembic single-head, Helm lint, Hadolint, Trivy, gitleaks, actionlint, zizmor).
*   **Full Local Integration Test Suite**: Run `make test-local` (all Python tests against real PostgreSQL 17, RustFS, and local SMTP test server, plus all worker and Web-UI tests).
*   **Targeted Regression Verification**: Run `uv run --directory services/meeting pytest tests/test_mail.py tests/test_retention.py tests/test_recordings.py tests/test_processing.py tests/test_ai_security.py` and `npm --prefix worker run build && npm --prefix worker test`; verify all tests pass, covering the 3-tier attachment fallback, 4xx/5xx classifier, fail-closed `is_internal_recipient()`, export-layer summary sanitization, and migration cutover logic.

--------------------------------------------------------------------------------

*Drafted with EGM*
