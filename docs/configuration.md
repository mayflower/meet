# Configuration & Integration Guide — mAIstack meet

This guide walks through deployment recipes, URL/encryption basics, authentication, calendar OAuth2 sync and series controls, conference provider sessions, screen-share keyframes, in-call chat controls, Model Context Protocol (MCP) clients, speech/summary/Ask AI models, shared summary templates, structured audit logging, and IMAP/SMTP mail for a self-hosted **mAIstack meet** instance.

---

## 0. Deployment Recipes & Core Runtime Variables

### Common ASR + Infrastructure Setups

| Scenario | Command / Flags | ASR Image & Model |
| :--- | :--- | :--- |
| **Docker Compose — CPU / Apple Silicon** (default) | `docker compose up -d` | `meet-asr-cpu` (`parakeet`, `cpu`, `int8`, ~514 MB) |
| **Docker Compose — NVIDIA GPU (Qwen3)** | `docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d` | `meet-asr` (`qwen3`, `cuda`, `bfloat16`, 30 languages + glossary prompts) |
| **Docker Compose — NVIDIA GPU (Parakeet)** | `MEET_ASR_BACKEND=parakeet docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d` | `meet-asr` (`parakeet`, `cuda`, `fp32`, 25 EU languages, word timestamps) |
| **Helm — Evaluation / CPU-only** | `helm upgrade --install meet ./charts/meet -n meet --create-namespace --set host=meet.local --set bundled.enabled=true --set asr.backend=parakeet --set asr.device=cpu` | `meet-asr-cpu` (`parakeet`, `cpu`, `int8`, omits `nvidia.com/gpu`) |
| **Helm — Production NVIDIA GPU (Qwen3)** | `helm upgrade --install meet ./charts/meet -n meet --set host=meet.example.org` | `meet-asr` (`qwen3`, `cuda`, `bfloat16`, `nvidia.com/gpu: 1`) |
| **Helm — Production NVIDIA GPU (Parakeet)** | `helm upgrade --install meet ./charts/meet -n meet --set host=meet.example.org --set asr.backend=parakeet --set asr.device=cuda` | `meet-asr` (`parakeet`, `cuda`, `fp32`, `nvidia.com/gpu: 1`) |

### URLs, Secrets & Encryption

```dotenv
# Internal API base URL used by ephemeral browser workers to stream audio/keyframes back:
MEET_API_URL=http://meeting:8000/           # Or https://meet.example.org/ when routed externally
MEET_SDK_PAGE_URL=http://meeting:8000/sdk/

# Public browser-facing URL behind a reverse proxy (used for OAuth callbacks, calendar links, /privacy).
# When unset, falls back to MEET_API_URL.
MEET_PUBLIC_URL=https://meet.example.org/

# Dedicated encryption key for stored OAuth/calendar refresh tokens (HKDF-SHA256).
# Strongly recommended in production so rotating MEET_API_TOKEN never invalidates saved tokens.
MEET_ENCRYPTION_KEY=                        # Generate e.g. `openssl rand -base64 32`
```

---

## 1. Authentication Modes

### Single-User / API-Token Mode (Default)

When all three sign-in providers (`MEET_OIDC_ISSUER`, `MEET_ENTRA_AUTH_CLIENT_ID`, and `MEET_GOOGLE_AUTH_CLIENT_ID`) are left empty (`""`), mAIstack meet starts in single-operator mode. Open `/ui` and sign in using the `MEET_API_TOKEN` configured in your `.env` or `meet-runtime` Secret.

### Multi-User Sign-In (OIDC, Microsoft Entra ID, Google)

mAIstack meet supports three optional OAuth2 / OIDC sign-in providers — individually or side-by-side on the login screen and MCP OAuth flow. All enabled providers use Authorization Code + PKCE (`S256`), verify signed ID tokens via provider JWKS, and share the same `MEET_OIDC_ALLOWED_DOMAINS` / `MEET_OIDC_ADMIN_EMAILS` access policies.

All providers share the unified Redirect URI:
- `https://<your-meet-domain>/auth/callback`

#### Option A: Generic OIDC (Dex, Keycloak, Authentik, etc.)

1. Register an OIDC client with Redirect URI `https://<your-meet-domain>/auth/callback`, Authorization Code + PKCE (`S256`), scopes `openid profile email`.
2. Configure:
   ```dotenv
   MEET_OIDC_ISSUER=https://auth.example.org
   MEET_OIDC_CLIENT_ID=meet
   MEET_OIDC_CLIENT_SECRET=               # Optional (for confidential OIDC clients)
   MEET_OIDC_DISPLAY_NAME=                # Optional custom button label
   MEET_OIDC_ALLOWED_DOMAINS=["example.org"]
   MEET_OIDC_ADMIN_EMAILS=["admin@example.org"]
   ```
   *(If the backend container reaches the OIDC provider via an internal cluster DNS name while browsers use the public URL, set `MEET_OIDC_INTERNAL_ISSUER=http://dex.dex.svc.cluster.local:5556`.)*

#### Option B: Microsoft Entra ID (Azure AD)

1. Create an **App registration** in Microsoft Entra ID with Platform **Web** (or **Single-page application** for PKCE-only without secret) and Redirect URI `https://<your-meet-domain>/auth/callback`.
2. Grant delegated permissions `openid`, `profile`, `email`.
3. Configure:
   ```dotenv
   MEET_ENTRA_AUTH_CLIENT_ID=<application-client-id>
   MEET_ENTRA_AUTH_CLIENT_SECRET=<client-secret>   # Required for Web apps; omit for SPA/public PKCE
   MEET_ENTRA_AUTH_TENANT_ID=<tenant-uuid>         # Recommended single-tenant UUID/domain (or "organizations"/"common")
   MEET_ENTRA_AUTH_ALLOWED_TENANTS=[]              # Explicit tenant UUID allowlist when using "organizations"/"common"
   MEET_OIDC_ALLOWED_DOMAINS=["example.org"]
   MEET_OIDC_ADMIN_EMAILS=["admin@example.org"]
   ```
   *(Security note: mAIstack meet requires `MEET_ENTRA_AUTH_TENANT_ID` to be set explicitly. In single-tenant mode, token `iss`/`tid` are pinned to that tenant. In unrestricted multi-tenant mode without `MEET_ENTRA_AUTH_ALLOWED_TENANTS`, tokens are only accepted if Microsoft explicitly attests email verification via `xms_edov=1` or `email_verified=true` to prevent cross-tenant nOAuth email spoofing.)*

#### Option C: Google Sign-In

1. Create an **OAuth 2.0 Web application** credential in Google Cloud Console with Authorized redirect URI `https://<your-meet-domain>/auth/callback`.
2. Configure (both Client ID and Client Secret are required by Google's token endpoint):
   ```dotenv
   MEET_GOOGLE_AUTH_CLIENT_ID=<google-client-id>.apps.googleusercontent.com
   MEET_GOOGLE_AUTH_CLIENT_SECRET=<google-client-secret>
   MEET_OIDC_ALLOWED_DOMAINS=["example.org"]
   MEET_OIDC_ADMIN_EMAILS=["admin@example.org"]
   ```

---

## 2. Calendar Sync & Automatic Protocol Linking (OAuth2)

Connecting Google Calendar or Microsoft 365 allows users to automatically schedule mAIstack meet for upcoming meetings and writes the scoped read-only protocol link (`meet-read-…`) plus optional executive summary directly back into the calendar event after processing finishes.

Both providers share the unified callback URI:
```text
https://<your-meet-domain>/auth/callback
```

### Google Calendar (`calendar.events`)

1. In the **Google Cloud Console**, enable the **Google Calendar API**.
2. Under **Credentials → Create Credentials → OAuth client ID** (Web application):
   - Add Authorized Redirect URI: `https://<your-meet-domain>/auth/callback`
   - Request scope: `https://www.googleapis.com/auth/calendar.events`
3. Set in `.env` or `meet-runtime` Secret:
   ```dotenv
   MEET_GOOGLE_CALENDAR_CLIENT_ID=your-client-id.apps.googleusercontent.com
   MEET_GOOGLE_CALENDAR_CLIENT_SECRET=your-client-secret
   ```

### Microsoft 365 / Outlook (`Calendars.ReadWrite`)

1. In **Microsoft Entra Admin Center → App registrations → New registration**:
   - **Platform**: Single-page application (SPA) — or Web if using a client secret
   - **Redirect URI**: `https://<your-meet-domain>/auth/callback`
   - **API permissions**: Microsoft Graph → Delegated → `Calendars.ReadWrite`, `User.Read`, `offline_access`
2. Set in `.env` or `meet-runtime` Secret:
   ```dotenv
   MEET_MICROSOFT_CALENDAR_CLIENT_ID=00000000-0000-0000-0000-000000000000
   MEET_MICROSOFT_CALENDAR_TENANT_ID=common
   # Optional if registered as a Confidential Web client instead of SPA:
   # MEET_MICROSOFT_CALENDAR_CLIENT_SECRET=...
   ```

---

## 3. Conference Provider Configuration

All four conference platforms are **enabled by default** (`true`) out of the box and work side-by-side per recording (set any individual `MEET_ENABLE_<PROVIDER>=false` to disable a platform):

| Provider | Environment Flag (Default) | Default Join Mode | Optional Authenticated Session |
| --- | --- | --- | --- |
| **Google Meet** | `MEET_ENABLE_GOOGLE_MEET=true` | Browser guest (`meet (<Inviter>)`) | Kubernetes Secret `MEET_MEET_STORAGE_STATE_SECRET` with Playwright `storageState.json` |
| **Microsoft Teams** | `MEET_ENABLE_TEAMS=true` | Browser guest (`en-US` / `MEET_TEAMS_LOCALE`) | Guest lobby admission |
| **Zoom** | `MEET_ENABLE_ZOOM=true` | Browser Web Client guest (`MEET_ZOOM_LOCALE=en-US`) | Kubernetes Secret `MEET_ZOOM_STORAGE_STATE_SECRET` |
| **Cisco Webex** | `MEET_ENABLE_WEBEX_BROWSER=true` | Browser Web Client guest (or Webex Guest Issuer when `MEET_WEBEX_SERVICE_TOKEN` is set) | Service App / Guest Issuer token |

---

## 4. Screen-Share Slide Keyframes (`MEET_ENABLE_KEYFRAMES`)

By default (`MEET_ENABLE_KEYFRAMES=true`), browser workers capture static PNG snapshots (`<= 1280 × 720`, `<= 60` per recording) **strictly from verified screen-share tracks** whenever a shared slide or diagram settles for at least 3 seconds. Participant camera feeds, gallery tiles, and unattributed video tracks are rejected fail-closed (`dropped_unverified`).

```dotenv
# Default: true. Set to false to disable screen-share snapshot capture instance-wide.
MEET_ENABLE_KEYFRAMES=true
# Default: true. Blur detected faces in captured screen-share keyframes before storage.
MEET_REDACT_KEYFRAME_FACES=true
```

Key operational interactions:

- **Provider support**: Active in browser capture modes for **Google Meet**, **Microsoft Teams**, **Cisco Webex Browser** (`MEET_ENABLE_WEBEX_BROWSER=true`), and **Zoom Web Client**; reports `capability: "unsupported"` when running in headless Webex Guest-Issuer SDK mode.
- **Transparency (`/privacy` & `MEET_ENABLE_CHAT_INTRO`)**: When `MEET_ENABLE_KEYFRAMES=true`, both the public `/privacy` notice (`DE`/`EN`) and the in-call chat introduction (`MEET_ENABLE_CHAT_INTRO=true`) explicitly state that participant camera video is never recorded and only settled screen-share snapshots are stored. Setting `MEET_ENABLE_KEYFRAMES=false` restores audio-only wording automatically.
- **Live Opt-Out & Single-Slide Deletion**: Typing `no` / `nein` / `opt out` in the meeting chat (or updating `opted_out_speakers`) stops further snapshots from that presenter and synchronously purges their already-uploaded keyframes from S3 and PostgreSQL. Operators and recording owners can also delete individual slides via the Web-UI or `DELETE /v1/recordings/{id}/keyframes/{keyframe_id}`.
- **Retention & Storage Quota (`MEET_TRANSCRIPT_RETENTION_DAYS` & `MEET_MAX_STORED_AUDIO_BYTES`)**: Stored under `keyframes/{recording_id}/` in `MEET1`-framed S3 objects, slide keyframes survive the 24-hour raw-audio purge (`MEET_AUDIO_RETENTION_HOURS`) so 30-day protocols retain their visual slide context, and are automatically purged alongside transcripts when `MEET_TRANSCRIPT_RETENTION_DAYS` expires or `DELETE /v1/recordings/{id}` is called. Active keyframe bytes count toward `MEET_MAX_STORED_AUDIO_BYTES`.

---

## 5. In-Call Chat Controls, Live Video Tile & Transparency (`/privacy`)

During browser-captured calls (**Google Meet**, **Microsoft Teams**, **Cisco Webex Browser**, and **Zoom**), mAIstack meet transmits a `1280 × 720` WebRTC video tile displaying recent speaker-attributed turns, recording status, and available chat commands (`MEET_ASSISTANT_NAME`, default `meet`).

```dotenv
MEET_ASSISTANT_NAME=meet
MEET_DEFAULT_LOCALE=en          # "en" or "de" for UI, /privacy, video tile & chat intro
MEET_ENABLE_CHAT_INTRO=true     # Post concise transparency + command notice in meeting chat
MEET_PRIVACY_URL=               # Defaults to <MEET_API_URL>/privacy
```

Participants can control mAIstack meet directly from the conference chat without opening `/ui`:

| Chat Command | Effect |
| --- | --- |
| `no`, `opt out`, `optout`, `stop`, `widerspruch` | Immediately halts audio and screen-share capture for that participant and purges their prior transcript segments and slide keyframes from PostgreSQL and S3. |
| `#pause`, `/pause`, `!pause`, `#off-the-record`, `#pausieren` | Zeroes audio samples in worker RAM, suspends slide keyframe sampling, records a `pause_windows` entry, and switches the video tile to an amber **OFF THE RECORD** banner. |
| `#resume`, `/resume`, `!resume`, `#weiter`, `#fortsetzen` | Ends the off-the-record pause and resumes normal capture without leaving the room. |

---

## 6. Model Context Protocol (MCP) Server & OAuth 2.1 (`/mcp`)

mAIstack meet exposes a built-in **MCP Streamable HTTP** server at `POST /mcp` (`GET /mcp`, `DELETE /mcp`) with zero extra containers required:

- **OAuth 2.1 Auto-Discovery (`mcp auth`)**: Serves RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource/mcp`), RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`), and RFC 7591 Dynamic Client Registration (`/oauth/register`) with mandatory PKCE (`S256`) and an explicit browser consent screen (`/oauth/authorize`).
- **Scopes & Tenant Isolation**: `mcp:read` grants read access to the authenticated user’s own/invited recordings and synced OAuth 2.0 calendar events (`list_recordings` for chronological/status/provider browsing, `search_protocols` for hybrid semantic + full-text passage retrieval, `get_recording`, `get_transcript`, `get_keyframe`, `list_calendar_events`, `get_previous_meeting_context`, and binary slide keyframes `meet://recordings/{recording_id}/keyframes/{keyframe_id}.png`). `mcp:write` additionally enables scheduling/cancelling recordings (`schedule_recording`, `cancel_recording`), toggling synced calendar event/series recording (`toggle_calendar_event_recording`), and updating protocol metadata/summaries (`update_protocol`).
- **Hybrid RAG Search (`search_protocols`)**: `meet-meeting` chunks completed protocols (`decision`, `action_item`, `summary`, `topic`, `notes`, `slide`, and topic-enriched 600-character speaker-attributed `transcript` windows excluding opted-out speakers and `#pause` intervals), computes 256-d Matryoshka CPU ONNX embeddings (`Snowflake/snowflake-arctic-embed-m-v2.0` `int8`) locally without requiring an external `/v1/embeddings` API or PostgreSQL `pgvector`, and fuses cosine similarity with PostgreSQL 17 multi-language (`simple` + `german` + `english`) `tsvector` GIN ranking via Kind-Weighted Reciprocal Rank Fusion (RRF) plus bounded Small-to-Big neighbor turn context (`<= 24,000` chars). RBAC pre-filtering executes in SQL before ranking.
- **Connecting Clients**:
  ```sh
  claude mcp add --transport http meet https://<your-meet-domain>/mcp
  ```
  *(Headless scripts may also pass `Authorization: Bearer <MEET_API_TOKEN>` directly to `POST /mcp`.)*
- **Origin Allowlist (`MEET_MCP_ALLOWED_ORIGINS`)**: Optional JSON list of additional allowed browser `Origin` values for `POST /mcp` (in addition to `MEET_PUBLIC_URL`; loopback `http://localhost` origins are implicitly allowed only when the server itself runs on loopback, while native CLI clients without an `Origin` header remain allowed).
- **Least Agency, Rate Limits & Audit Logging**: OAuth discovery defaults to `mcp:read` and the consent screen leaves `mcp:write` unchecked by default. Write tool calls (`schedule_recording`, `cancel_recording`, `update_protocol`, `toggle_calendar_event_recording`) are rate-limited per principal/grant via `MEET_MCP_WRITE_RATE_LIMIT_PER_MINUTE` (default `30`) and emit structured `meet.audit` log lines (`audit_event=mcp.tool.write`). Behind a reverse proxy/Ingress, set `MEET_TRUSTED_PROXY_IPS` (JSON list of proxy IPs/CIDRs) so `/oauth/register` rate limits apply per client IP.
- **Revocation**: Users and operators can inspect and revoke active MCP client grants anytime at `/ui#view=mcp` (`GET /v1/mcp/grants`, `DELETE /v1/mcp/grants/{grant_id}`).

---

## 7. Speech-to-Text (`meet-asr`), Glossary, Local Summaries & Retention

```dotenv
# --- meet-asr & meet-meeting services ---
MEET_ASR_BACKEND=qwen3              # "qwen3" (Qwen3-ASR 1.7B, 30 languages) or "parakeet" (Parakeet TDT 0.6B v3 ONNX, 25 EU languages, fast on CPU/GPU)
MEET_ASR_DEVICE=auto                # "auto", "cuda", "cpu", or "mps"
MEET_ASR_QUANTIZATION=auto          # "auto" (int8 for Parakeet/CPU, fp32 for Parakeet/CUDA, bfloat16 for Qwen3/CUDA, float32 for Qwen3/CPU)
MEET_ASR_MODEL_REPO=                # Optional HF repo override (empty = backend's pinned default)
MEET_ASR_MODEL_REVISION=            # Optional HF revision override (empty = backend's pinned default)
MEET_ASR_LANGUAGES=*                # "*" = auto-detect all supported languages (or e.g. "German,English"); switchable per recording
MEET_ASR_ALLOW_CPU=false            # Backward-compatible CPU opt-in when MEET_ASR_DEVICE=auto

# --- meet-meeting service ---
MEET_ASR_GLOSSARY=                  # Optional comma-separated or JSON list of domain terms/acronyms
MEET_MAX_OVERTIME_SECONDS=3600      # Auto-extend active meetings past ends_at (15m steps, up to 60m)
MEET_ENABLE_LLM_SUMMARY=false       # Mandatory explicit opt-in for summaries, slide OCR, template auto-select & Ask AI Q&A
MEET_ENABLE_RAG_QUERY_EXPANSION=true # Set false to keep search queries & glossary 100% local even when MEET_OPENAI_BASE_URL is set
MEET_OLLAMA_URL=http://ollama:11434
MEET_OLLAMA_MODEL=qwen3.8:latest
MEET_OPENAI_BASE_URL=               # Optional external OpenAI-compatible /v1 base URL (query-only expansion; summaries & Ask AI require MEET_ENABLE_LLM_SUMMARY=true)
MEET_OPENAI_API_KEY=                # Optional Bearer secret (store in ignored .env or Kubernetes Secret only)
MEET_OPENAI_MODEL=gpt-4o-mini
MEET_OPENAI_TIMEOUT_SECONDS=120
MEET_RAG_QUERY_EXPANSION_TIMEOUT_SECONDS=1.5
MEET_AUDIO_RETENTION_HOURS=24       # Purge raw S3 audio chunks 24h after meeting end
MEET_FAILED_AUDIO_RETENTION_HOURS=24
MEET_TRANSCRIPT_RETENTION_DAYS=30   # Purge transcripts, slide keyframes, and RAG chunks after 30 days
MEET_MAX_ACTIVE_MEETINGS=15
MEET_MAX_STORED_AUDIO_BYTES=8589934592
MEET_LOBBY_TIMEOUT_SECONDS=600      # Stop waiting in conference lobby after 10 minutes
MEET_EMPTY_ROOM_TIMEOUT_SECONDS=300 # Leave empty meeting after 5 minutes
MEET_WORKER_SECCOMP_TYPE=Unconfined # "Unconfined" (default for Chromium sandbox) or "Localhost" (+ MEET_WORKER_SECCOMP_PROFILE; see charts/meet/examples/worker-seccomp-chromium.json)
MEET_MCP_WRITE_RATE_LIMIT_PER_MINUTE=30
MEET_TRUSTED_PROXY_IPS=[]           # Optional JSON list of reverse-proxy / Ingress IPs or CIDRs trusted for X-Forwarded-For on /oauth/register
MEET_OTLP_ENDPOINT=                 # Optional OpenTelemetry OTLP exporter endpoint
```

---

## 8. Stateless Ask AI Q&A, Shared Summary Templates & Hybrid Notes

- **Stateless Ask AI (`POST /v1/search/ask`)**: Enabled whenever `MEET_ENABLE_LLM_SUMMARY=true` and either Ollama or `MEET_OPENAI_BASE_URL` is configured. Executes a single-turn, zero-tool-calling JSON synthesis strictly over SQL RBAC-filtered Hybrid RAG chunks (`recording_id` scoped or archive-wide), returns `Cache-Control: no-store`, strips control characters and external/executable URLs from answers (`[link removed]`), maps citations exclusively server-side against retrieved evidence, and abstains fail-closed (`status: "no_evidence"`) if evidence is insufficient. Protected by a bounded concurrency semaphore (`4` concurrent requests) and per-principal sliding-window rate limiting (`12` requests/minute).
- **Shared Summary Templates (`/ui#view=templates`, `/v1/summary-templates`)**: Ships read-only built-in starter formats alongside custom team templates (creator-or-admin edit/delete RBAC, up to `8` sections and `100` custom templates). Custom template instructions are isolated inside `<untrusted_template_guidance>` in `user_prompt` (never elevated into `system_prompt`), support optional LLM auto-selection (`auto_select: true`), and offer non-destructive dry-run previews via `POST /v1/summary-templates/preview`.
- **Hybrid Notes Scratchpad & Calendar Series Controls**: Each recording supports private Markdown notes (`notes`, `blend_notes_in_summary` capped at `6,000` characters for summary anchoring and wrapped in `<untrusted_user_notes>`). Synced OAuth2 calendars default private and 1:1 appointments to skipped, support per-series recording rules (`PATCH /v1/calendar/oauth/series/{id}`), and expose a display-only previous-meeting context endpoint (`GET /v1/calendar/oauth/events/{id}/previous`) that is never recursed into LLM prompts.

---

## 9. Structured Security Audit Logging (`meet.audit`)

Security-sensitive actions emit structured `key=value` records on the `meet.audit` logger suitable for forwarding to an append-only SIEM (never logging secrets, tokens, or plaintext questions/answers/prompt bodies):

| Event (`audit_event`) | Trigger | Key Fields |
| :--- | :--- | :--- |
| `mcp.tool.write` | MCP write tools (`schedule_recording`, `cancel_recording`, `update_protocol`, `toggle_calendar_event_recording`) | `tool`, `outcome`, `principal_kind`, `principal_sub`, `principal_email`, `grant_id`, `recording_id`, `detail` |
| `rag.ask` | Stateless Ask AI Q&A (`POST /v1/search/ask`) | `status`, `scope`, `recording_id`, `citation_count`, `principal_kind`, `principal_sub`, `principal_email`, `duration_ms` |
| `template.create` / `template.update` / `template.delete` | Custom summary template mutations (`/v1/summary-templates`) | `template_id`, `slug`, `auto_select`, `section_count`, `principal_kind`, `principal_sub`, `principal_email` |
| `template.preview` | Dry-run template preview (`POST /v1/summary-templates/preview`) | `recording_id`, `principal_kind`, `principal_sub`, `principal_email` |
| `summary.generate` | Explicit protocol summary generation (`POST /v1/recordings/{id}/summary`) | `recording_id`, `template_id`, `principal_kind`, `principal_sub`, `principal_email` |
| `mail.delivery.dispatch` | Per-recipient outbound SMTP delivery outcome (`smtp_pass`) | `recording_id`, `recipient_id`, `recipient_class`, `source`, `attachment_tier`, `status`, `smtp_code`, `error` |
| `mail.delivery.retry` | Admin/operator manual delivery retry (`POST /v1/recordings/{id}/delivery/retry`) | `recording_id`, `actor_kind`, `actor_sub`, `retried_count` |

*(See [`docs/security-threat-model.md`](security-threat-model.md) for the complete CSA / OWASP MAESTRO + OWASP AIVSS v0.8 architecture and risk register.)*

---

## 10. Email Invitations (IMAP) & Protocol Delivery (SMTP)

```dotenv
# Inbound .ics calendar invitations via IMAP
MEET_ENABLE_IMAP=false
MEET_IMAP_HOST=imap.example.org
MEET_IMAP_PORT=993
MEET_IMAP_USERNAME=bot@example.org
MEET_IMAP_PASSWORD=                 # Store in ignored .env or Kubernetes Secret (meet-mail)
MEET_IMAP_FOLDER=INBOX
MEET_MAIL_SENDER_AUTH=gateway       # "gateway" (requires MEET_TRUSTED_SENDER_HEADER) or "dkim"
MEET_MAIL_ALLOWED_SENDER_DOMAINS=["example.org"] # Inbound IMAP sender authentication only (never restricts outbound SMTP)
# MEET_MAIL_REPLY_TO_SENDER=false   # Deprecated compatibility no-op: multi-inviter SMTP delivery is active by default whenever MEET_ENABLE_SMTP=true

# Outbound finished protocol emails via SMTP
MEET_ENABLE_SMTP=false
MEET_SMTP_HOST=smtp.example.org
MEET_SMTP_PORT=587
MEET_SMTP_TLS=starttls              # "starttls", "implicit", or "none"
MEET_SMTP_USERNAME=bot@example.org
MEET_SMTP_PASSWORD=                 # Store in ignored .env or Kubernetes Secret (meet-mail)
MEET_SMTP_FROM=bot@example.org
```

Operational notes on outbound protocol delivery:

- **Multi-inviter one-shot delivery (breaking change from opt-in `MEET_MAIL_REPLY_TO_SENDER`)**: Whenever `MEET_ENABLE_SMTP=true` and `MEET_SMTP_HOST` is set, every recorded inviter of a completed meeting (across OAuth calendar sync, IMAP `.ics`, REST, and MCP) receives one individual SMTP email (`To: <single recipient>`, capped at `25` recipients per recording). `MEET_MAIL_REPLY_TO_SENDER` is retained as a deprecated no-op.
- **`MEET_RESULT_RECIPIENTS` & `MEET_MAIL_ALLOWED_SENDER_DOMAINS`**: Case-insensitive organizer/inviter-keyed entries in `MEET_RESULT_RECIPIENTS` (excluding `"default"`) are delivered alongside inviters; `"default"` is used as a fallback only when zero routable inviters exist. `MEET_MAIL_ALLOWED_SENDER_DOMAINS` applies strictly to inbound IMAP authentication and never filters outbound recipients.
- **No bearer links & fail-closed internal vs. external classification**: Login-free `#token=meet-read-…` bearer links and `curl` snippets are never embedded in outbound emails or the in-call chat introduction. Internal recipients (classified fail-closed via configured OIDC provider + `MEET_OIDC_ALLOWED_DOMAINS` / verified `owner_sub`) receive a plain OIDC Web-UI deep link; external recipients receive linkless emails and `.md` exports with a 3-tier token-free attachment fallback (`raw` → `zip_all` → `body_only`).
- **Suppression of failed joins & empty transcripts (breaking change)**: Recordings that fail to join, cancel without speech, fail processing, or produce zero non-empty exported transcript segments send no email and persist `status="suppressed"` with a non-PII reason visible in the Web-UI Diagnostics tab.

*(See [`services/meeting/src/meet/settings.py`](../services/meeting/src/meet/settings.py) for the complete typed settings schema and defaults.)*
