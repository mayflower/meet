<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/meet-logo-horizontal-on-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/meet-logo-horizontal-on-light.svg" />
  <img alt="mAIstack meet" src="docs/assets/brand/meet-logo-horizontal-on-light.svg" height="56" />
</picture>

# mAIstack meet

[![Checks](https://github.com/mayflower/meet/actions/workflows/checks.yml/badge.svg)](https://github.com/mayflower/meet/actions/workflows/checks.yml)
[![Security](https://github.com/mayflower/meet/actions/workflows/security.yml/badge.svg)](https://github.com/mayflower/meet/actions/workflows/security.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/mayflower/meet/badge)](https://scorecard.dev/viewer/?uri=github.com/mayflower/meet)
[![Container Images](https://github.com/mayflower/meet/actions/workflows/release.yml/badge.svg)](https://github.com/mayflower/meet/pkgs/container/meet-meeting)
[![Latest Release](https://img.shields.io/github/v/release/mayflower/meet)](https://github.com/mayflower/meet/releases)
[![Website](https://img.shields.io/badge/Website-mayflower.github.io/meet-205EA5)](https://mayflower.github.io/meet/)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

**English · [Deutsch](README.de.md)** | **Website:** [mayflower.github.io/meet](https://mayflower.github.io/meet/) · **Docker Quickstart:** [`docker-compose.yml`](docker-compose.yml) · **Helm Chart:** [`charts/meet`](charts/meet/README.md) · **Configuration:** [`docs/configuration.md`](docs/configuration.md) · **Compliance (GDPR / AI Act):** [`docs/compliance/`](docs/compliance/README.md) · **Operations:** [`docs/operations.md`](docs/operations.md) · **Threat Model:** [`docs/security-threat-model.md`](docs/security-threat-model.md) · **Changelog:** [`CHANGELOG.md`](CHANGELOG.md) · **Security:** [`SECURITY.md`](SECURITY.md)

**Speaker-accurate meeting transcripts and protocols for Google Meet, Microsoft Teams, Cisco Webex, and Zoom — 100% self-hosted on your own infrastructure.**

**mAIstack meet** joins online calls as a transparent browser participant, captures each speaker’s isolated WebRTC audio stream **before conference mixing**, and transcribes everything locally on your own GPU or CPU — with automatic calendar invite writeback, live in-call chat opt-out, local LLM summaries, and `.md` / `.txt` / `.vtt` / `.json` exports.

![mAIstack meet transcript view showing executive summary, speaking share bars, speaker filter chips, and isolated audio snippet verification](docs/assets/transcript-view.png)

---

## Why mAIstack meet?

Commercial meeting bots (*Fireflies, Otter, Fathom, Read.ai*) route confidential conversations through third-party clouds, build biometric voiceprints, and force attendees into an all-or-nothing choice: accept full cloud recording or leave the call.

**mAIstack meet** is built for privacy-conscious engineering teams, consultancies, enterprises, and public-sector organizations:

| What teams actually need | How mAIstack meet solves it |
| :--- | :--- |
| **Zero third-party cloud leakage** | Speech-to-text (**Qwen3-ASR 1.7B** — 30 languages on GPU, or **Parakeet TDT 0.6B v3 ONNX** — 25 European languages fast on CPU & GPU) and optional summaries (**Ollama**) run 100% inside your own cluster or server. |
| **True speaker attribution — no guessing** | Instead of recording mixed audio and guessing speakers with brittle voice diarization, mAIstack meet taps isolated per-participant WebRTC receiver tracks (`RTCRtpReceiver`) before mixing. |
| **Individual opt-out right in the call** | Any participant who prefers not to be quoted simply types **`no`** or **`opt out`** in the meeting chat. The call continues seamlessly for everyone else while their track and prior statements are purged immediately. |
| **Protocols right where people look** | As soon as transcription finishes, mAIstack meet writes a read-only transcript link directly back into the **Google Calendar** or **Microsoft 365 / Outlook** event, emails the protocol, and offers `.md`, `.txt`, `.vtt`, and `.json` downloads. |
| **Click-to-listen verification** | Every statement has a clickable timestamp. During the 24-hour raw-audio retention window, operators can play back the exact isolated audio snippet in the browser before raw audio is automatically purged. |
| **Screen-share slide keyframes (never camera video)** | Captures settled static PNG snapshots (`<= 1280 × 720`) strictly from verified screen-share streams (`MEET_ENABLE_KEYFRAMES=true`) — participant camera feeds are rejected fail-closed. Slides appear inline on the transcript timeline and via MCP without recording creepy video. |

---

## How It Works in Daily Use

### 1. Three Ways to Record a Meeting

* **Automatic Calendar Sync, Series Controls & Previous-Meeting Context (Google Calendar & Microsoft 365):**
  Connect your calendar once via OAuth2 in the Web-UI (`/ui#view=calendar`). Self-organized meetings with confirmed guests auto-join automatically while private and 1:1 appointments default to skipped; recurring series rules can be toggled as a whole or per occurrence, and a display-only previous-meeting context card surfaces decisions and open action items from the last recorded session in the same series.
* **Instant Ad-Hoc Link:**
  Paste any **Google Meet**, **Microsoft Teams**, **Cisco Webex**, or **Zoom** URL on the home screen — mAIstack meet joins within ~15 seconds.
* **Email / `.ics` Invitation:**
  Invite the bot email address to any calendar invite like a regular attendee, or upload an `.ics` / `.eml` file directly.

![mAIstack meet calendar workspace with connected Google Calendar and Microsoft 365 accounts and 1-click auto-record toggles](docs/assets/calendar-view.png)

### 2. Transparent Presence, On-Screen Instructions & Live Chat Controls

* Upon joining, mAIstack meet displays the inviting person’s name — e.g. **`meet (Elena Rostova)`** — renders live **on-screen chat instructions** directly on its `1280×720` WebRTC video tile ([video-tile.ts](worker/runtime/video-tile.ts)), and posts a concise notice in the meeting chat with a link to your instance’s [Privacy & Transparency Notice (`/privacy`)](services/meeting/src/meet/ui.py) (explicitly noting when `MEET_ENABLE_KEYFRAMES=true` that participant camera video is never recorded and only settled screen-share snapshots are captured; see [`./docs/configuration.md`](./docs/configuration.md)).
* **Live Chat Opt-Out:** If any participant writes `no`, `opt out`, `optout`, or `stop` in the meeting chat during the call, their audio stream and screen-share sampler are halted on the spot and any already-transcribed segments and uploaded screen-share keyframes from that participant are purged immediately from PostgreSQL and S3 ([meet-page.ts](worker/src/meet-page.ts), [processing.py](services/meeting/src/meet/processing.py)).
* **Off-the-Record Pause (`#pause` / `#resume`):** Typing `#pause` (or `/pause`, `!pause`, `#off-the-record`, `#pausieren`) in the meeting chat immediately zeroes audio capture in worker RAM and suspends screen-share keyframe sampling while switching mAIstack meet’s video tile to a high-visibility amber **OFF THE RECORD** indicator. Typing `#resume` (or `#weiter`, `/resume`) resumes recording without leaving the room ([capture.ts](worker/src/capture.ts), [meet-page.ts](worker/src/meet-page.ts)).
* **Live Audio Activity Indicator:** A real-time VU waveform meter on mAIstack meet’s `16:9` video tile and in the Web-UI shows immediately when audio is actively entering the recording pipeline.

### 3. Review, Ask, Customize & Share

* **Automatic Calendar Writeback:** Once completed, mAIstack meet appends the scoped read-only protocol link (`meet-read-…`) directly into the Google Calendar or Microsoft 365 invite description ([calendar_oauth.py](services/meeting/src/meet/calendar_oauth.py)).
* **Stateless Ask AI Q&A (`/v1/search/ask`):** When `MEET_ENABLE_LLM_SUMMARY=true`, users can ask single-turn natural-language questions across one protocol or their authorized archive. Answers run strictly over SQL RBAC-filtered Hybrid RAG chunks, enforce deterministic URL/control-character sanitization, attach server-mapped clickable citations to the exact transcript segment or slide keyframe, and abstain fail-closed (`no_evidence`) when evidence is insufficient ([qa.py](services/meeting/src/meet/qa.py)).
* **Shared Team Summary Templates (`/ui#view=templates`):** Use built-in starter formats (*Standard Protocol*, *Scrum Daily*, *Technical Architecture Review*, *1:1 Check-in*, *Customer Discovery*) or create shared team templates with custom sections, optional LLM auto-selection, and non-destructive dry-run previews ([templates.py](services/meeting/src/meet/templates.py)).
* **Hybrid Notes Scratchpad:** Capture private bullet notes during or after a call to anchor summary focus (`blend_notes_in_summary`) without ever re-introducing opted-out speakers.
* **Bilingual Web-UI (`EN` / `DE`) & Protocol Editor:** Switch between English and German at any time; search across all transcripts, rename guest speakers (`speaker_overrides`), and apply 1-click domain vocabulary replacements across the entire protocol.
* **Exports for Every Workflow:** Copy **GitHub-Flavored Markdown (`.md`)** straight into Notion, Confluence, GitHub, GitLab, or Jira, download `.txt`, `.vtt`, or `.json`, or share a zero-account **read-only link (`meet-read-…`)** ([exports.py](services/meeting/src/meet/exports.py)).

---

## Supported Conference Platforms

All four platforms work side-by-side in the same mAIstack meet deployment:

| Platform | Join Mode & Capabilities |
| :--- | :--- |
| **Google Meet** | Joins as guest or with a saved Google session ([meet.ts](worker/runtime/meet.ts), [meet-page.ts](worker/src/meet-page.ts), [capture.ts](worker/src/capture.ts)); isolated WebRTC receiver tracks, participant binding, `1280×720` (`16:9`) live transcript/activity video tile ([video-tile.ts](worker/runtime/video-tile.ts)), settled screen-share keyframes (`a=content:slides` + screencast DOM, camera tracks excluded), and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |
| **Microsoft Teams** | Joins via Teams web client in English or German ([teams-browser.ts](worker/runtime/teams-browser.ts)); isolated WebRTC receiver capture, CSI speaker binding, `1280×720` (`16:9`) live video tile, `applicationsharing-video` screen-share keyframes, and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |
| **Cisco Webex** | Joins as browser guest ([webex-browser.ts](worker/runtime/webex-browser.ts)) or via Service App SDK; multistream `AUDIO-MAIN` capture, `activeSpeakerNotification` binding, `1280×720` (`16:9`) live video tile + `VIDEO`/`SLIDES` screen-share keyframes in browser mode (`"unsupported"` in Guest-Issuer SDK mode), and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |
| **Zoom** | Joins via Zoom Web Client as guest or authenticated session ([zoom-browser.ts](worker/runtime/zoom-browser.ts), [zoom-url.ts](worker/src/zoom-url.ts)); waiting-room handling, Opus capture, `1280×720` (`16:9`) live video tile, `.sharing-layout-container` / `#sharee-container-canvas` screen-share keyframes bound to a unique roster presenter, and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |

*(Whenever a conference provider does not expose a verified participant binding for a stream, mAIstack meet surfaces `attribution_unknown: true` transparently instead of guessing speaker names.)*

---

## Quickstart & Self-Hosting

mAIstack meet supports three runtime backends (`kubernetes`, `docker`, `local` — [runtime_backends.py](services/meeting/src/meet/runtime_backends.py)) and runs with either an **NVIDIA GPU** (recommended for real-time throughput) or **CPU fallback**:

### Option 1: Docker Compose (Single Server / VM — Fastest Start)

Starts `meet-meeting` (non-root, isolated via `docker-socket-proxy`), `meet-asr`, PostgreSQL 17, and RustFS S3 ([docker-compose.yml](docker-compose.yml)):

```sh
cp .env.example .env
# Set MEET_API_TOKEN and passwords in .env, then launch:
docker compose up -d

# Recommended when an NVIDIA GPU is available (real-time Qwen3-ASR):
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d
# Open Web-UI: http://127.0.0.1:34601/ui
```

### Option 2: Kubernetes via Helm Chart (1-Command Evaluation & Production)

**Zero-dependency evaluation install** for K3s, kind, or homelabs (automatically provisions embedded PostgreSQL 17, RustFS S3, and persistent random Secrets):

```sh
helm upgrade --install meet oci://ghcr.io/mayflower/charts/meet \
  --namespace meet --create-namespace \
  --set host=meet.local \
  --set bundled.enabled=true \
  --set asr.backend=parakeet --set asr.device=cpu
```

**Production cluster install** with external PostgreSQL, S3, GPU node scheduling, and OIDC SSO (full guide in [charts/meet/README.md](charts/meet/README.md) and [docs/configuration.md](docs/configuration.md)):

```sh
helm upgrade --install meet oci://ghcr.io/mayflower/charts/meet \
  --namespace meet --create-namespace \
  --set host=meet.example.org \
  --set oidc.issuer=https://auth.example.org
```

### Option 3: Bare-Metal / Local Process (`MEET_CONTROLLER_BACKEND=local`)

```sh
./scripts/run-local.sh
```

---

## Speech-to-Text Models (`Qwen3-ASR` & `Parakeet TDT v3`)

The `meet-asr` service ([services/asr/app.py](services/asr/app.py)) supports two switchable local ASR backends via `MEET_ASR_BACKEND` (`qwen3` or `parakeet`), `MEET_ASR_DEVICE` (`auto`, `cuda`, `cpu`, `mps`), and `MEET_ASR_QUANTIZATION` (`auto`, `int8`, `fp32`, `bfloat16`, `float16`, `float32`), each with a pinned Hugging Face revision (`MEET_ASR_MODEL_REPO` and `MEET_ASR_MODEL_REVISION` override both):

| Backend (`MEET_ASR_BACKEND`) | Default Checkpoint | Languages | Best For |
| :--- | :--- | :--- | :--- |
| **`qwen3`** (Helm default, GPU image) | [`Qwen/Qwen3-ASR-1.7B-hf`](https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf) | **30 languages** (`*`, switchable per recording) | NVIDIA GPU clusters, glossary/context prompt biasing (`MEET_ASR_GLOSSARY`), non-European languages |
| **`parakeet`** (Compose CPU default, GPU & slim multi-arch `meet-asr-cpu` image) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) | **25 European languages** (auto-detected) | Fast CPU (`int8`, ~650 MB, amd64 & arm64) or ultra-fast GPU (`fp32`) inference with native word-level timestamps & log-prob confidence |

`Qwen3-ASR` supports all **30 languages** (`MEET_ASR_LANGUAGES=*`: Chinese, English, Cantonese, Arabic, German, French, Spanish, Portuguese, Indonesian, Italian, Korean, Russian, Thai, Vietnamese, Japanese, Turkish, Hindi, Malay, Dutch, Swedish, Danish, Finnish, Polish, Czech, Filipino, Persian, Greek, Hungarian, Macedonian, Romanian) and system context prompts from `MEET_ASR_GLOSSARY="TermA, TermB"`, meeting titles, and confirmed participant names. `Parakeet TDT 0.6B v3` runs via ONNX Runtime (`onnx-asr`), produces native word timestamps and token confidences without PyTorch in the slim `meet-asr-cpu` image, and automatically omits `nvidia.com/gpu` requests in the Helm chart when `asr.backend=parakeet` and `asr.device=cpu` (or `asr.allowCpu=true`). Active meetings that run past their scheduled `ends_at` automatically extend in 15-minute increments up to `MEET_MAX_OVERTIME_SECONDS` (default `3600` = 60 minutes).

Set `MEET_DEFAULT_LOCALE` (e.g. `en` — already enabled in [`.env.example`](.env.example) and [`docker-compose.yml`](docker-compose.yml) — or any of the **30 Qwen3-ASR languages**: `de`, `en`, `fr`, `es`, `it`, `pt`, `nl`, `pl`, `cs`, `da`, `sv`, `fi`, `hu`, `ro`, `el`, `mk`, `ru`, `tr`, `ar`, `fa`, `hi`, `zh`, `yue`, `ja`, `ko`, `th`, `vi`, `id`, `ms`, `fil`, including RTL layout for Arabic & Persian) to default the Web-UI, `/privacy` page, OAuth consent screens, protocol emails, live video tile, and in-call chat announcements. Users can also switch languages live in the Web-UI via the compact Globe selector.

---

## Privacy & Retention by Design

1. **Short Raw-Audio Window (24 Hours):** Isolated speaker audio chunks are used strictly for asynchronous ASR and short snippet verification, then automatically deleted from S3 **24 hours after the meeting ends**.
2. **Automatic Transcript & Slide Keyframe Expiration (30 Days):** Transcripts, settled screen-share keyframes (`keyframes/{recording_id}/`), and metadata share the `MEET_TRANSCRIPT_RETENTION_DAYS` lifecycle (**30 days** by default in [settings.py](services/meeting/src/meet/settings.py), counted toward `MEET_MAX_STORED_AUDIO_BYTES`) and can be deleted immediately as a whole (`DELETE /v1/recordings/{id}`) or slide-by-slide (`DELETE /v1/recordings/{id}/keyframes/{keyframe_id}`).
3. **Multi-Tenant Isolation & Scoped Share Tokens:** Users signed in via **OIDC** ([oidc.py](services/meeting/src/meet/oidc.py) — Dex, Keycloak, Authentik, Zitadel, Entra ID, Google) only see their own recordings and calendar events they were invited to. Shared `meet-read-<recording_id>.<hmac>` links grant read-only access to a single recording.

---

## Optional Integrations

### Authenticated Model Context Protocol (MCP) Server (`/mcp` + OAuth 2.1)

mAIstack meet includes a built-in **MCP Streamable HTTP** server (`POST /mcp`, [mcp_server.py](services/meeting/src/meet/mcp_server.py)) protected by **OAuth 2.1 (`mcp auth`)** with RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, PKCE `S256`, and explicit user consent ([mcp_oauth.py](services/meeting/src/meet/mcp_oauth.py)):

```sh
claude mcp add --transport http meet https://meet.example.org/mcp
```

* **Zero static API keys:** MCP clients (`Claude Code`, `Cursor`, `VS Code`, `Antigravity`) automatically discover OAuth endpoints, sign users in via your configured OIDC, Microsoft Entra ID, or Google Auth provider (or local instance token), and request `mcp:read` and optional `mcp:write` scopes.
* **Strict per-user isolation, hybrid RAG search, & revocation:** Every tool call (`search_protocols`, `list_recordings`, `get_recording`, `get_transcript`, `get_keyframe`, `list_calendar_events`, `get_previous_meeting_context`, `schedule_recording`, `cancel_recording`, `update_protocol`, `toggle_calendar_event_recording`) and `meet://` resource (`protocol.md` plus screen-share slide snapshots via `meet://recordings/{recording_id}/keyframes/{keyframe_id}.png`) is scoped to the authenticated user. `search_protocols` runs local CPU ONNX embeddings (`Snowflake/snowflake-arctic-embed-m-v2.0` `int8`, 256d MRL) fused with PostgreSQL 17 `tsvector` GIN full-text search via Kind-Weighted Reciprocal Rank Fusion and bounded Small-to-Big neighbor context (no `pgvector` or external `/v1/embeddings` API required). Active client grants can be reviewed and revoked at `/ui#view=mcp` (`GET/DELETE /v1/mcp/grants`).

### AI Executive Summaries, Stateless Ask AI & Single OpenAI-Compatible Endpoint (Ollama or OpenAI)

Point mAIstack meet at a self-hosted **Ollama** instance—or configure a single external **OpenAI-compatible** `/v1/chat/completions` endpoint—for post-call summaries, decisions, topics, action items, template auto-selection, slide text extraction, and stateless **Ask AI** Q&A (`POST /v1/search/ask`). Setting `MEET_OPENAI_BASE_URL` alone enables bounded query-only synonym expansion in `search_protocols` (no transcript passages are transmitted externally during search, and this can be disabled with `MEET_ENABLE_RAG_QUERY_EXPANSION=false`); transcript summarization, slide OCR, template auto-select, and Ask AI always require explicit `MEET_ENABLE_LLM_SUMMARY=true` opt-in and update `/privacy` transparently:

```dotenv
MEET_ENABLE_LLM_SUMMARY=true
# Option A — Self-hosted Ollama (default when MEET_OPENAI_BASE_URL is unset):
MEET_OLLAMA_URL=http://ollama.ollama.svc.cluster.local:11434
MEET_OLLAMA_MODEL=qwen3.8:latest
# Option B — Single external OpenAI-compatible chat endpoint (no /v1/embeddings needed):
# MEET_OPENAI_BASE_URL=https://api.openai.com/v1
# MEET_OPENAI_API_KEY=REPLACE_PRIVATELY
# MEET_OPENAI_MODEL=gpt-4o-mini
```

### Email Invitations (IMAP) & Protocol Delivery (SMTP)

Receive `.ics` calendar invitations (with DKIM verification) and automatically email finished protocols once per completed recording to all recorded inviters ([mail.py](services/meeting/src/meet/mail.py), [calendar.py](services/meeting/src/meet/calendar.py)). Internal OIDC recipients receive a plain Web-UI link (no login-free bearer tokens), external recipients receive linkless emails and `.md` exports, and failed joins / empty transcripts are suppressed without sending error emails (`MEET_MAIL_REPLY_TO_SENDER` is deprecated and ignored):

```dotenv
MEET_ENABLE_IMAP=true
MEET_IMAP_HOST=imap.example.org
MEET_IMAP_USERNAME=bot@example.org
MEET_IMAP_PASSWORD=REPLACE_PRIVATELY
MEET_MAIL_SENDER_AUTH=dkim
MEET_MAIL_ALLOWED_SENDER_DOMAINS=["example.org"]
MEET_ENABLE_SMTP=true
MEET_SMTP_HOST=smtp.example.org
MEET_SMTP_USERNAME=bot@example.org
MEET_SMTP_PASSWORD=REPLACE_PRIVATELY
MEET_SMTP_FROM=bot@example.org
```

---

## Architecture & REST API Overview

```mermaid
flowchart LR
    CALL["Conference Rooms<br/>(Meet · Teams · Webex · Zoom)"] -->|"Isolated WebRTC Tracks<br/>& Settled Slides"| WORKER["meet-worker<br/>(Ephemeral Playwright/Chromium)"]
    WORKER -->|"Scoped Attempt Ingest"| MEETING["meet-meeting<br/>(FastAPI · Web-UI · OIDC · MCP · Hybrid RAG)"]
    MEETING -->|"PCM16 / 16 kHz"| ASR["meet-asr<br/>(Qwen3-ASR / Parakeet ONNX)"]
    MEETING --> PG["PostgreSQL 17"]
    MEETING --> S3["RustFS / S3<br/>(24h Audio · 30d Keyframes)"]
    CAL["Google / M365 Calendar<br/>& IMAP/SMTP"] <-->|"OAuth2 Sync & Writeback"| MEETING
    CLIENTS["Web-UI & MCP AI Agents<br/>(OAuth 2.1 PKCE)"] <-->|"HTTPS /mcp & /v1"| MEETING
```

mAIstack meet consists of three focused components:

* **Meeting Service** ([services/meeting](services/meeting), [app.py](services/meeting/src/meet/app.py), [settings.py](services/meeting/src/meet/settings.py)) — Multi-arch (`linux/amd64`, `linux/arm64`) Python/FastAPI service hosting the REST API, embedded Web-UI ([ui.py](services/meeting/src/meet/ui.py)), OIDC PKCE auth ([oidc.py](services/meeting/src/meet/oidc.py)), Google/M365 Calendar OAuth2 sync ([calendar_oauth.py](services/meeting/src/meet/calendar_oauth.py)), scheduler, Kubernetes/Docker worker controller ([controller.py](services/meeting/src/meet/controller.py)), audio ingest, exports ([exports.py](services/meeting/src/meet/exports.py)), and IMAP/SMTP mail ([mail.py](services/meeting/src/meet/mail.py)).
* **Browser Worker** ([worker](worker)) — Ephemeral TypeScript + Playwright + sandboxed Chromium job/container spawned per meeting to capture isolated pre-mix WebRTC receiver tracks.
* **ASR Service** ([services/asr](services/asr), [services/asr/app.py](services/asr/app.py)) — Shared local **Qwen3-ASR** or **Parakeet TDT v3 (ONNX)** speech recognition service (`MEET_ASR_BACKEND`, `MEET_ASR_DEVICE`, `MEET_ASR_QUANTIZATION`, `MEET_ASR_MODEL_REPO`, `MEET_ASR_MODEL_REVISION`, `MEET_ASR_ALLOW_CPU`).

### Key REST Endpoints (Interactive OpenAPI Docs at `/docs`)

| Endpoint | Purpose |
| :--- | :--- |
| `POST /v1/recordings` | Schedule or immediately start a meeting recording (with `Idempotency-Key`) |
| `GET /v1/recordings` | List recordings & search full text or speaker names (`?q=`) |
| `GET /v1/recordings/{id}` | Recording status, track diagnostics (`live_status`, `live_status.paused`), and `opted_out_speakers` |
| `POST /v1/recordings/{id}/cancel` / `/rejoin` | Stop an active/scheduled recording or dispatch a fresh worker to rejoin an ongoing meeting |
| `PATCH /v1/recordings/{id}` | Update title, notes, `speaker_overrides`, `term_replacements`, action items, or `opted_out_speakers` |
| `DELETE /v1/recordings/{id}` | Immediately purge recording, transcript, S3 audio chunks, and slide keyframes |
| `GET /v1/recordings/{id}/transcript` | Retrieve speaker-attributed segments, word confidences, `keyframes`, and `pause_windows` |
| `GET /v1/recordings/{id}/exports/{format}` | Download protocol as `md`, `txt`, `vtt`, or `json` |
| `GET /v1/recordings/{id}/audio-snippet` | Stream isolated WAV snippet for statement verification (24h window) |
| `GET /v1/recordings/{id}/keyframes/{kf_id}.png` (`DELETE …/{kf_id}`) | Fetch (`Authorization: Bearer`) or permanently delete a settled screen-share slide PNG |
| `POST /v1/recordings/{id}/summary` | Generate LLM executive summary & action items using a default, explicit, or auto-selected template |
| `POST /v1/search/ask` | Stateless single-turn Ask AI Q&A over one protocol or the authorized archive with server-mapped citations |
| `GET / POST / PATCH / DELETE /v1/summary-templates` | List built-in and shared custom summary templates, or create, edit, and delete custom templates (`POST …/preview` for dry-run preview) |
| `POST /v1/recordings/{id}/calendar-link` | Write protocol link into the linked Google Calendar / M365 event |
| `POST /v1/recordings/{id}/reader-token` | Issue scoped read-only `meet-read-…` share token |
| `POST /v1/calendar/messages` | Import `.ics` or RFC822 `.eml` calendar invitations |
| `GET /v1/calendar` | List connected OAuth2 calendars, synced events, series rules, and `.ics` invitations |
| `POST /v1/calendar/oauth/exchange` | Connect Google Calendar (`calendar.events`) or M365 (`Calendars.ReadWrite`) via PKCE |
| `POST /v1/calendar/oauth/events/{id}/toggle` (`PATCH …/series/{id}`, `GET …/events/{id}/previous`) | Toggle event or recurring-series auto-recording and inspect read-only previous-meeting series context |
| `POST /mcp` (`GET/DELETE /v1/mcp/grants`) | Authenticated MCP Streamable HTTP server (OAuth 2.1 `mcp:read` / `mcp:write`) & grant revocation |
| `GET /privacy` / `GET /metrics` | Public privacy notice (`?lang=en` / `?lang=de`) and Prometheus metrics |

#### Example: Dispatch & Export via CLI

```sh
IDEMPOTENCY_KEY=$(uuidgen)
jq -n --arg url "$MEETING_URL" --arg start "$STARTS_AT" --arg end "$ENDS_AT" \
  '{provider:"google_meet", meeting_url:$url, starts_at:$start, ends_at:$end}' |
  curl --fail-with-body http://127.0.0.1:34601/v1/recordings \
    -H "Authorization: Bearer $MEET_API_TOKEN" \
    -H 'Content-Type: application/json' \
    -H "Idempotency-Key: $IDEMPOTENCY_KEY" --data-binary @-

# Download finished Markdown protocol:
curl --fail-with-body "http://127.0.0.1:34601/v1/recordings/$RECORDING_ID/exports/md" \
  -H "Authorization: Bearer $MEET_API_TOKEN" -o protocol.md
```

---

## Supply-Chain Verification, Compliance & Operations

- **Signed Images, OCI Helm Chart & CycloneDX SBOMs:** Every container image (`ghcr.io/mayflower/meet-{meeting,worker,asr,asr-cpu}`) and OCI Helm chart (`oci://ghcr.io/mayflower/charts/meet`) is signed keylessly via **Sigstore Cosign** and ships with **SLSA Build Provenance** + **CycloneDX SBOM** attestations (verification commands in [`SECURITY.md`](SECURITY.md)).
- **Enterprise Compliance Pack (EN / DE):** Copy-ready GDPR RoPA (Art. 30), TOM catalog (Art. 32), DPIA template (Art. 35), participant privacy notices (Art. 13/14), EU AI Act mapping, works-council guarantee sheet, and model works-agreement clauses in [`docs/compliance/`](docs/compliance/README.md).
- **Production Operations & Zero-Egress:** Backup/restore, secret rotation, and air-gapped `NetworkPolicy` hardening in [`docs/operations.md`](docs/operations.md); dependency & model licenses in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

## Contributing & Local Development

External contributors only need Python 3.14 (`uv`), Node.js 26, and Docker (all tool versions are pinned in [`mise.toml`](mise.toml)) — **no Kubernetes cluster required** (see [CONTRIBUTING.md](CONTRIBUTING.md)):

```sh
make setup-local   # Install Python & Node dependencies, build bundles, and install git QA hooks
make qa            # Run fast secret, lint, typecheck, and Helm/workflow QA checks
make test-local    # Run linters + full PostgreSQL, S3, and worker integration tests in disposable containers
```

All configuration variables and defaults are documented in [settings.py](services/meeting/src/meet/settings.py) and [docs/configuration.md](docs/configuration.md). Please report security vulnerabilities privately via [SECURITY.md](SECURITY.md).
