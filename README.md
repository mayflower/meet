# wortlaut

[![Checks](https://github.com/mayflower/wortlaut/actions/workflows/checks.yml/badge.svg)](https://github.com/mayflower/wortlaut/actions/workflows/checks.yml)
[![Container Images](https://github.com/mayflower/wortlaut/actions/workflows/release.yml/badge.svg)](https://github.com/mayflower/wortlaut/pkgs/container/wortlaut-meeting)
[![Website](https://img.shields.io/badge/Website-wortlaut.cloud-10b981)](https://wortlaut.cloud)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

**English · [Deutsch](README.de.md)** | **Website:** [wortlaut.cloud](https://wortlaut.cloud) · **Docker Quickstart:** [`docker-compose.yml`](docker-compose.yml) · **Helm Chart:** [`charts/wortlaut`](charts/wortlaut/README.md) · **Configuration:** [`docs/configuration.md`](docs/configuration.md) · **Threat Model:** [`docs/security-threat-model.md`](docs/security-threat-model.md) · **Changelog:** [`CHANGELOG.md`](CHANGELOG.md) · **Security:** [`SECURITY.md`](SECURITY.md)

**Speaker-accurate meeting transcripts and protocols for Google Meet, Microsoft Teams, Cisco Webex, and Zoom — 100% self-hosted on your own infrastructure.**

`wortlaut` joins online calls as a transparent browser participant, captures each speaker’s isolated WebRTC audio stream **before conference mixing**, and transcribes everything locally on your own GPU or CPU — with automatic calendar invite writeback, live in-call chat opt-out, local LLM summaries, and `.md` / `.txt` / `.vtt` / `.json` exports.

![wortlaut transcript view showing executive summary, speaking share bars, speaker filter chips, and isolated audio snippet verification](docs/assets/transcript-view.png)

---

## Why `wortlaut`?

Commercial meeting bots (*Fireflies, Otter, Fathom, Read.ai*) route confidential conversations through third-party clouds, build biometric voiceprints, and force attendees into an all-or-nothing choice: accept full cloud recording or leave the call.

`wortlaut` is built for privacy-conscious engineering teams, consultancies, enterprises, and public-sector organizations:

| What teams actually need | How `wortlaut` solves it |
| :--- | :--- |
| **Zero third-party cloud leakage** | Speech-to-text (**Qwen3-ASR 1.7B** — 30 languages on GPU, or **Parakeet TDT 0.6B v3 ONNX** — 25 European languages fast on CPU & GPU) and optional summaries (**Ollama**) run 100% inside your own cluster or server. |
| **True speaker attribution — no guessing** | Instead of recording mixed audio and guessing speakers with brittle voice diarization, `wortlaut` taps isolated per-participant WebRTC receiver tracks (`RTCRtpReceiver`) before mixing. |
| **Individual opt-out right in the call** | Any participant who prefers not to be quoted simply types **`opt out`** or **`no`** (`nein`) in the meeting chat. The call continues seamlessly for everyone else while their track and prior statements are purged immediately. |
| **Protocols right where people look** | As soon as transcription finishes, `wortlaut` writes a read-only transcript link directly back into the **Google Calendar** or **Microsoft 365 / Outlook** event, emails the protocol, and offers `.md`, `.txt`, `.vtt`, and `.json` downloads. |
| **Click-to-listen verification** | Every statement has a clickable timestamp. During the 24-hour raw-audio retention window, operators can play back the exact isolated audio snippet in the browser before raw audio is automatically purged. |
| **Screen-share slide keyframes (never camera video)** | Captures settled static PNG snapshots (`<= 1280 × 720`) strictly from verified screen-share streams (`WORTLAUT_ENABLE_KEYFRAMES=true`) — participant camera feeds are rejected fail-closed. Slides appear inline on the transcript timeline and via MCP without recording creepy video. |

---

## How It Works in Daily Use

### 1. Three Ways to Record a Meeting

* **Automatic Calendar Sync, Series Controls & Previous-Meeting Context (Google Calendar & Microsoft 365):**
  Connect your calendar once via OAuth2 in the Web-UI (`/ui#view=calendar`). Self-organized meetings with confirmed guests auto-join automatically while private and 1:1 appointments default to skipped; recurring series rules can be toggled as a whole or per occurrence, and a display-only previous-meeting context card surfaces decisions and open action items from the last recorded session in the same series.
* **Instant Ad-Hoc Link:**
  Paste any **Google Meet**, **Microsoft Teams**, **Cisco Webex**, or **Zoom** URL on the home screen — `wortlaut` joins within ~15 seconds.
* **Email / `.ics` Invitation:**
  Invite the bot email address to any calendar invite like a regular attendee, or upload an `.ics` / `.eml` file directly.

![wortlaut calendar workspace with connected Google Calendar and Microsoft 365 accounts and 1-click auto-record toggles](docs/assets/calendar-view.png)

### 2. Transparent Presence, On-Screen Instructions & Live Chat Controls

* Upon joining, `wortlaut` displays the inviting person’s name — e.g. **`wortlaut (Elena Rostova)`** — renders live **on-screen chat instructions** directly on its `1280×720` WebRTC video tile ([video-tile.ts](worker/runtime/video-tile.ts)), and posts a concise notice in the meeting chat with a link to your instance’s [Privacy & Transparency Notice (`/privacy`)](services/meeting/src/wortlaut/ui.py) (explicitly noting when `WORTLAUT_ENABLE_KEYFRAMES=true` that participant camera video is never recorded and only settled screen-share snapshots are captured; see [`./docs/configuration.md`](./docs/configuration.md)).
* **Live Chat Opt-Out:** If any participant writes `no`, `opt out`, `optout`, or `stop` in the meeting chat during the call, their audio stream and screen-share sampler are halted on the spot and any already-transcribed segments and uploaded screen-share keyframes from that participant are purged immediately from PostgreSQL and S3 ([meet-page.ts](worker/src/meet-page.ts), [processing.py](services/meeting/src/wortlaut/processing.py)).
* **Off-the-Record Pause (`#pause` / `#resume`):** Typing `#pause` (or `/pause`, `!pause`, `#off-the-record`, `#pausieren`) in the meeting chat immediately zeroes audio capture in worker RAM and suspends screen-share keyframe sampling while switching `wortlaut`’s video tile to a high-visibility amber **OFF THE RECORD** indicator. Typing `#resume` (or `#weiter`, `/resume`) resumes recording without leaving the room ([capture.ts](worker/src/capture.ts), [meet-page.ts](worker/src/meet-page.ts)).
* **Live Audio Activity Indicator:** A real-time VU waveform meter on `wortlaut`’s `16:9` video tile and in the Web-UI shows immediately when audio is actively entering the recording pipeline.

### 3. Review, Ask, Customize & Share

* **Automatic Calendar Writeback:** Once completed, `wortlaut` appends the scoped read-only protocol link (`wortlaut-read-…`) directly into the Google Calendar or Microsoft 365 invite description ([calendar_oauth.py](services/meeting/src/wortlaut/calendar_oauth.py)).
* **Stateless Ask AI Q&A (`/v1/search/ask`):** When `WORTLAUT_ENABLE_LLM_SUMMARY=true`, users can ask single-turn natural-language questions across one protocol or their authorized archive. Answers run strictly over SQL RBAC-filtered Hybrid RAG chunks, enforce deterministic URL/control-character sanitization, attach server-mapped clickable citations to the exact transcript segment or slide keyframe, and abstain fail-closed (`no_evidence`) when evidence is insufficient ([qa.py](services/meeting/src/wortlaut/qa.py)).
* **Shared Team Summary Templates (`/ui#view=templates`):** Use built-in starter formats (*Standard Protocol*, *Scrum Daily*, *Technical Architecture Review*, *1:1 Check-in*, *Customer Discovery*) or create shared team templates with custom sections, optional LLM auto-selection, and non-destructive dry-run previews ([templates.py](services/meeting/src/wortlaut/templates.py)).
* **Hybrid Notes Scratchpad:** Capture private bullet notes during or after a call to anchor summary focus (`blend_notes_in_summary`) without ever re-introducing opted-out speakers.
* **Bilingual Web-UI (`EN` / `DE`) & Protocol Editor:** Switch between English and German at any time; search across all transcripts, rename guest speakers (`speaker_overrides`), and apply 1-click domain vocabulary replacements across the entire protocol.
* **Exports for Every Workflow:** Copy **GitHub-Flavored Markdown (`.md`)** straight into Notion, Confluence, GitHub, GitLab, or Jira, download `.txt`, `.vtt`, or `.json`, or share a zero-account **read-only link (`wortlaut-read-…`)** ([exports.py](services/meeting/src/wortlaut/exports.py)).

---

## Supported Conference Platforms

All four platforms work side-by-side in the same `wortlaut` deployment:

| Platform | Join Mode & Capabilities |
| :--- | :--- |
| **Google Meet** | Joins as guest or with a saved Google session ([meet.ts](worker/runtime/meet.ts), [meet-page.ts](worker/src/meet-page.ts), [capture.ts](worker/src/capture.ts)); isolated WebRTC receiver tracks, participant binding, `1280×720` (`16:9`) live transcript/activity video tile ([video-tile.ts](worker/runtime/video-tile.ts)), settled screen-share keyframes (`a=content:slides` + screencast DOM, camera tracks excluded), and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |
| **Microsoft Teams** | Joins via Teams web client in English or German ([teams-browser.ts](worker/runtime/teams-browser.ts)); isolated WebRTC receiver capture, CSI speaker binding, `1280×720` (`16:9`) live video tile, `applicationsharing-video` screen-share keyframes, and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |
| **Cisco Webex** | Joins as browser guest ([webex-browser.ts](worker/runtime/webex-browser.ts)) or via Service App SDK; multistream `AUDIO-MAIN` capture, `activeSpeakerNotification` binding, `1280×720` (`16:9`) live video tile + `VIDEO`/`SLIDES` screen-share keyframes in browser mode (`"unsupported"` in Guest-Issuer SDK mode), and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |
| **Zoom** | Joins via Zoom Web Client as guest or authenticated session ([zoom-browser.ts](worker/runtime/zoom-browser.ts), [zoom-url.ts](worker/src/zoom-url.ts)); waiting-room handling, Opus capture, `1280×720` (`16:9`) live video tile, `.sharing-layout-container` / `#sharee-container-canvas` screen-share keyframes bound to a unique roster presenter, and live chat controls (`no`/`opt out`, `#pause`/`#resume`). |

*(Whenever a conference provider does not expose a verified participant binding for a stream, `wortlaut` surfaces `attribution_unknown: true` transparently instead of guessing speaker names.)*

---

## Quickstart & Self-Hosting

`wortlaut` supports three runtime backends (`kubernetes`, `docker`, `local` — [runtime_backends.py](services/meeting/src/wortlaut/runtime_backends.py)) and runs with either an **NVIDIA GPU** (recommended for real-time throughput) or **CPU fallback**:

### Option 1: Docker Compose (Single Server / VM — Fastest Start)

Starts `wortlaut-meeting` (non-root, isolated via `docker-socket-proxy`), `wortlaut-asr`, PostgreSQL 17, and RustFS S3 ([docker-compose.yml](docker-compose.yml)):

```sh
cp .env.example .env
# Set WORTLAUT_API_TOKEN and passwords in .env, then launch:
docker compose up -d

# Recommended when an NVIDIA GPU is available (real-time Qwen3-ASR):
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d
# Open Web-UI: http://127.0.0.1:34601/ui
```

### Option 2: Kubernetes via Helm Chart (1-Command Evaluation & Production)

**Zero-dependency evaluation install** for K3s, kind, or homelabs (automatically provisions embedded PostgreSQL 17, RustFS S3, and persistent random Secrets):

```sh
helm upgrade --install wortlaut oci://ghcr.io/mayflower/charts/wortlaut \
  --namespace wortlaut --create-namespace \
  --set host=wortlaut.local \
  --set bundled.enabled=true \
  --set asr.backend=parakeet --set asr.device=cpu
```

**Production cluster install** with external PostgreSQL, S3, GPU node scheduling, and OIDC SSO (full guide in [charts/wortlaut/README.md](charts/wortlaut/README.md) and [docs/configuration.md](docs/configuration.md)):

```sh
helm upgrade --install wortlaut oci://ghcr.io/mayflower/charts/wortlaut \
  --namespace wortlaut --create-namespace \
  --set host=wortlaut.example.org \
  --set oidc.issuer=https://auth.example.org
```

### Option 3: Bare-Metal / Local Process (`WORTLAUT_CONTROLLER_BACKEND=local`)

```sh
./scripts/run-local.sh
```

---

## Speech-to-Text Models (`Qwen3-ASR` & `Parakeet TDT v3`)

The `wortlaut-asr` service ([services/asr/app.py](services/asr/app.py)) supports two switchable local ASR backends via `WORTLAUT_ASR_BACKEND` (`qwen3` or `parakeet`), `WORTLAUT_ASR_DEVICE` (`auto`, `cuda`, `cpu`, `mps`), and `WORTLAUT_ASR_QUANTIZATION` (`auto`, `int8`, `fp32`, `bfloat16`, `float16`, `float32`), each with a pinned Hugging Face revision (`WORTLAUT_ASR_MODEL_REPO` and `WORTLAUT_ASR_MODEL_REVISION` override both):

| Backend (`WORTLAUT_ASR_BACKEND`) | Default Checkpoint | Languages | Best For |
| :--- | :--- | :--- | :--- |
| **`qwen3`** (Helm default, GPU image) | [`Qwen/Qwen3-ASR-1.7B-hf`](https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf) | **30 languages** (`*`, switchable per recording) | NVIDIA GPU clusters, glossary/context prompt biasing (`WORTLAUT_ASR_GLOSSARY`), non-European languages |
| **`parakeet`** (Compose CPU default, GPU & slim multi-arch `wortlaut-asr-cpu` image) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) | **25 European languages** (auto-detected) | Fast CPU (`int8`, ~650 MB, amd64 & arm64) or ultra-fast GPU (`fp32`) inference with native word-level timestamps & log-prob confidence |

`Qwen3-ASR` supports all **30 languages** (`WORTLAUT_ASR_LANGUAGES=*`: Chinese, English, Cantonese, Arabic, German, French, Spanish, Portuguese, Indonesian, Italian, Korean, Russian, Thai, Vietnamese, Japanese, Turkish, Hindi, Malay, Dutch, Swedish, Danish, Finnish, Polish, Czech, Filipino, Persian, Greek, Hungarian, Macedonian, Romanian) and system context prompts from `WORTLAUT_ASR_GLOSSARY="TermA, TermB"`, meeting titles, and confirmed participant names. `Parakeet TDT 0.6B v3` runs via ONNX Runtime (`onnx-asr`), produces native word timestamps and token confidences without PyTorch in the slim `wortlaut-asr-cpu` image, and automatically omits `nvidia.com/gpu` requests in the Helm chart when `asr.backend=parakeet` and `asr.device=cpu` (or `asr.allowCpu=true`). Active meetings that run past their scheduled `ends_at` automatically extend in 15-minute increments up to `WORTLAUT_MAX_OVERTIME_SECONDS` (default `3600` = 60 minutes).

Set `WORTLAUT_DEFAULT_LOCALE=en` (already enabled in [`.env.example`](.env.example) and [`docker-compose.yml`](docker-compose.yml)) to default the Web-UI, `/privacy` page, and in-call chat announcements to English.

---

## Privacy & Retention by Design

1. **Short Raw-Audio Window (24 Hours):** Isolated speaker audio chunks are used strictly for asynchronous ASR and short snippet verification, then automatically deleted from S3 **24 hours after the meeting ends**.
2. **Automatic Transcript & Slide Keyframe Expiration (30 Days):** Transcripts, settled screen-share keyframes (`keyframes/{recording_id}/`), and metadata share the `WORTLAUT_TRANSCRIPT_RETENTION_DAYS` lifecycle (**30 days** by default in [settings.py](services/meeting/src/wortlaut/settings.py), counted toward `WORTLAUT_MAX_STORED_AUDIO_BYTES`) and can be deleted immediately as a whole (`DELETE /v1/recordings/{id}`) or slide-by-slide (`DELETE /v1/recordings/{id}/keyframes/{keyframe_id}`).
3. **Multi-Tenant Isolation & Scoped Share Tokens:** Users signed in via **OIDC** ([oidc.py](services/meeting/src/wortlaut/oidc.py) — Dex, Keycloak, Authentik, Zitadel, Entra ID, Google) only see their own recordings and calendar events they were invited to. Shared `wortlaut-read-<recording_id>.<hmac>` links grant read-only access to a single recording.

---

## Optional Integrations

### Authenticated Model Context Protocol (MCP) Server (`/mcp` + OAuth 2.1)

`wortlaut` includes a built-in **MCP Streamable HTTP** server (`POST /mcp`, [mcp_server.py](services/meeting/src/wortlaut/mcp_server.py)) protected by **OAuth 2.1 (`mcp auth`)** with RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, PKCE `S256`, and explicit user consent ([mcp_oauth.py](services/meeting/src/wortlaut/mcp_oauth.py)):

```sh
claude mcp add --transport http wortlaut https://wortlaut.example.org/mcp
```

* **Zero static API keys:** MCP clients (`Claude Code`, `Cursor`, `VS Code`, `Antigravity`) automatically discover OAuth endpoints, sign users in via your configured OIDC, Microsoft Entra ID, or Google Auth provider (or local instance token), and request `mcp:read` and optional `mcp:write` scopes.
* **Strict per-user isolation, hybrid RAG search, & revocation:** Every tool call (`search_protocols`, `list_recordings`, `get_recording`, `get_transcript`, `get_keyframe`, `list_calendar_events`, `get_previous_meeting_context`, `schedule_recording`, `cancel_recording`, `update_protocol`, `toggle_calendar_event_recording`) and `wortlaut://` resource (`protocol.md` plus screen-share slide snapshots via `wortlaut://recordings/{recording_id}/keyframes/{keyframe_id}.png`) is scoped to the authenticated user. `search_protocols` runs local CPU ONNX embeddings (`Snowflake/snowflake-arctic-embed-m-v2.0` `int8`, 256d MRL) fused with PostgreSQL 17 `tsvector` GIN full-text search via Kind-Weighted Reciprocal Rank Fusion and bounded Small-to-Big neighbor context (no `pgvector` or external `/v1/embeddings` API required). Active client grants can be reviewed and revoked at `/ui#view=mcp` (`GET/DELETE /v1/mcp/grants`).

### AI Executive Summaries, Stateless Ask AI & Single OpenAI-Compatible Endpoint (Ollama or OpenAI)

Point `wortlaut` at a self-hosted **Ollama** instance—or configure a single external **OpenAI-compatible** `/v1/chat/completions` endpoint—for post-call summaries, decisions, topics, action items, template auto-selection, slide text extraction, and stateless **Ask AI** Q&A (`POST /v1/search/ask`). Setting `WORTLAUT_OPENAI_BASE_URL` alone enables bounded query-only synonym expansion in `search_protocols` (no transcript passages are transmitted externally during search, and this can be disabled with `WORTLAUT_ENABLE_RAG_QUERY_EXPANSION=false`); transcript summarization, slide OCR, template auto-select, and Ask AI always require explicit `WORTLAUT_ENABLE_LLM_SUMMARY=true` opt-in and update `/privacy` transparently:

```dotenv
WORTLAUT_ENABLE_LLM_SUMMARY=true
# Option A — Self-hosted Ollama (default when WORTLAUT_OPENAI_BASE_URL is unset):
WORTLAUT_OLLAMA_URL=http://ollama.ollama.svc.cluster.local:11434
WORTLAUT_OLLAMA_MODEL=qwen3.8:latest
# Option B — Single external OpenAI-compatible chat endpoint (no /v1/embeddings needed):
# WORTLAUT_OPENAI_BASE_URL=https://api.openai.com/v1
# WORTLAUT_OPENAI_API_KEY=REPLACE_PRIVATELY
# WORTLAUT_OPENAI_MODEL=gpt-4o-mini
```

### Email Invitations (IMAP) & Protocol Delivery (SMTP)

Receive `.ics` calendar invitations (with DKIM verification) and automatically email finished protocols once per completed recording to all recorded inviters ([mail.py](services/meeting/src/wortlaut/mail.py), [calendar.py](services/meeting/src/wortlaut/calendar.py)). Internal OIDC recipients receive a plain Web-UI link (no login-free bearer tokens), external recipients receive linkless emails and `.md` exports, and failed joins / empty transcripts are suppressed without sending error emails (`WORTLAUT_MAIL_REPLY_TO_SENDER` is deprecated and ignored):

```dotenv
WORTLAUT_ENABLE_IMAP=true
WORTLAUT_IMAP_HOST=imap.example.org
WORTLAUT_IMAP_USERNAME=bot@example.org
WORTLAUT_IMAP_PASSWORD=REPLACE_PRIVATELY
WORTLAUT_MAIL_SENDER_AUTH=dkim
WORTLAUT_MAIL_ALLOWED_SENDER_DOMAINS=["example.org"]
WORTLAUT_ENABLE_SMTP=true
WORTLAUT_SMTP_HOST=smtp.example.org
WORTLAUT_SMTP_USERNAME=bot@example.org
WORTLAUT_SMTP_PASSWORD=REPLACE_PRIVATELY
WORTLAUT_SMTP_FROM=bot@example.org
```

---

## Architecture & REST API Overview

```mermaid
flowchart LR
    CALL["Conference Rooms<br/>(Meet · Teams · Webex · Zoom)"] -->|"Isolated WebRTC Tracks<br/>& Settled Slides"| WORKER["wortlaut-worker<br/>(Ephemeral Playwright/Chromium)"]
    WORKER -->|"Scoped Attempt Ingest"| MEETING["wortlaut-meeting<br/>(FastAPI · Web-UI · OIDC · MCP · Hybrid RAG)"]
    MEETING -->|"PCM16 / 16 kHz"| ASR["wortlaut-asr<br/>(Qwen3-ASR / Parakeet ONNX)"]
    MEETING --> PG["PostgreSQL 17"]
    MEETING --> S3["RustFS / S3<br/>(24h Audio · 30d Keyframes)"]
    CAL["Google / M365 Calendar<br/>& IMAP/SMTP"] <-->|"OAuth2 Sync & Writeback"| MEETING
    CLIENTS["Web-UI & MCP AI Agents<br/>(OAuth 2.1 PKCE)"] <-->|"HTTPS /mcp & /v1"| MEETING
```

`wortlaut` consists of three focused components:

* **Meeting Service** ([services/meeting](services/meeting), [app.py](services/meeting/src/wortlaut/app.py), [settings.py](services/meeting/src/wortlaut/settings.py)) — Multi-arch (`linux/amd64`, `linux/arm64`) Python/FastAPI service hosting the REST API, embedded Web-UI ([ui.py](services/meeting/src/wortlaut/ui.py)), OIDC PKCE auth ([oidc.py](services/meeting/src/wortlaut/oidc.py)), Google/M365 Calendar OAuth2 sync ([calendar_oauth.py](services/meeting/src/wortlaut/calendar_oauth.py)), scheduler, Kubernetes/Docker worker controller ([controller.py](services/meeting/src/wortlaut/controller.py)), audio ingest, exports ([exports.py](services/meeting/src/wortlaut/exports.py)), and IMAP/SMTP mail ([mail.py](services/meeting/src/wortlaut/mail.py)).
* **Browser Worker** ([worker](worker)) — Ephemeral TypeScript + Playwright + sandboxed Chromium job/container spawned per meeting to capture isolated pre-mix WebRTC receiver tracks.
* **ASR Service** ([services/asr](services/asr), [services/asr/app.py](services/asr/app.py)) — Shared local **Qwen3-ASR** or **Parakeet TDT v3 (ONNX)** speech recognition service (`WORTLAUT_ASR_BACKEND`, `WORTLAUT_ASR_DEVICE`, `WORTLAUT_ASR_QUANTIZATION`, `WORTLAUT_ASR_MODEL_REPO`, `WORTLAUT_ASR_MODEL_REVISION`, `WORTLAUT_ASR_ALLOW_CPU`).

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
| `POST /v1/recordings/{id}/reader-token` | Issue scoped read-only `wortlaut-read-…` share token |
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
    -H "Authorization: Bearer $WORTLAUT_API_TOKEN" \
    -H 'Content-Type: application/json' \
    -H "Idempotency-Key: $IDEMPOTENCY_KEY" --data-binary @-

# Download finished Markdown protocol:
curl --fail-with-body "http://127.0.0.1:34601/v1/recordings/$RECORDING_ID/exports/md" \
  -H "Authorization: Bearer $WORTLAUT_API_TOKEN" -o protocol.md
```

---

## Contributing & Local Development

External contributors only need Python 3.14 (`uv`), Node.js 26, and Docker (all tool versions are pinned in [`mise.toml`](mise.toml)) — **no Kubernetes cluster required** (see [CONTRIBUTING.md](CONTRIBUTING.md)):

```sh
make setup-local   # Install Python & Node dependencies, build bundles, and install git QA hooks
make qa            # Run fast secret, lint, typecheck, and Helm/workflow QA checks
make test-local    # Run linters + full PostgreSQL, S3, and worker integration tests in disposable containers
```

All configuration variables and defaults are documented in [settings.py](services/meeting/src/wortlaut/settings.py) and [docs/configuration.md](docs/configuration.md). Please report security vulnerabilities privately via [SECURITY.md](SECURITY.md).

---

## Subdirectories & System Boundaries

- `scripts`: [./scripts/README.md](./scripts/README.md) — Developer workflow, container build (`build.sh`), Kubernetes secret bootstrap (`dev-secrets.py`), isolated `kind` setup and Tilt dev-loop (`setup.sh`, `dev.sh`), standalone local runner (`run-local.sh`), disposable Docker test harness (`test-local.sh`), Git hooks (`install-hooks.sh`), and `kind` Helm E2E verification (`e2e-kind.sh`).
- `services`: [./services/README.md](./services/README.md) — Python 3.14 backend microservices separating the shared local speech-to-text inference service (`./services/asr/README.md`) from the stateful meeting control plane, PostgreSQL/Alembic schema (`0001`–`0035`), S3 ingest, Silero VAD segmentation, LLM/RAG/Ask AI pipelines, shared summary templates, OIDC & MCP OAuth 2.1 server, calendar sync, per-recipient SMTP delivery, embedded UI, and retention (`./services/meeting/README.md`).
- `site`: [./site/README.md](./site/README.md) — Zero-build static bilingual (`en`/`de`) product and open-source website (`wortlaut.cloud`) deployed directly to GitHub Pages with interactive client-side previews and no backend API calls.
- `worker`: [./worker/README.md](./worker/README.md) — TypeScript/Playwright/Chromium browser capture package building the vendored Webex SDK assets, HTTPS SDK receiver page, standalone conference capture IIFE (`dist/meet/capture.js`), embedded React 19 + TanStack Query Web-UI SPA (`dist/ui/`), and Node.js worker runtime (`dist-worker/runtime/main.js`) for Google Meet, Microsoft Teams, Cisco Webex, and Zoom.

## Global Invariants

- **Pre-mix per-source audio & fail-closed speaker attribution**: Every supported provider (`google_meet`, `teams`, `webex`, `zoom`) captures isolated per-`MediaStreamTrack` 16 kHz mono `pcm_s16le` audio before conference mixing (`worker/src/capture.ts`, `worker/src/meet-page.ts`) and processes each `AudioStream` independently through Silero VAD and ASR without audio mixing, voiceprints, or diarization (`services/meeting/src/wortlaut/processing.py`, `services/meeting/src/wortlaut/asr.py`). Ambiguous or unbound sources fail closed to `attribution_unknown: true` with no identity fields attached.
- **Fail-closed outbound media & screen-share privacy**: Browser workers reject outbound audio and non-virtual camera `RTCRtpSender` tracks, enforce strict origin/frame/schema checks on `wortlautMeetBridge`, and admit screen-share keyframes strictly from verified, non-camera, non-opted-out presenter streams (`<= 1280×720`, `<= 1.5 MiB` PNG, max 60 keyframes).
- **End-to-end opt-out & off-the-record enforcement**: Live chat opt-outs and `#pause` zero audio PCM in worker memory before bridge crossing, suppress virtual video tile voice/transcript telemetry, zero audio at ingest, fail-closed reject presenter keyframes, retroactively purge opted-out transcript segments/keyframes/S3 PCM, and fail-closed block audio snippets on opted-out ranges.
- **Browser-close-before-ended & crash-safe reconciliation**: Workers report terminal `ended` status only after confirmed `browser.close()`, while the meeting controller commits `Attempt`/`job_name` and `job_create_requested_at` prior to external Secret/Job creation, never treats missing Jobs/Pods as termination proof, and releases `wortlaut/termination-observed` finalizers only after persisting `process_ended_at`.
- **Single-flight ASR & no accidental CPU fallback**: `services/asr/app.py` requires `WORTLAUT_ASR_TOKEN` at startup, enforces constant-time bearer auth, serializes inference via a process-global non-blocking lock (`429` on contention), latches permanent `503` on fatal accelerator faults, and refuses silent CPU fallback in `auto` mode unless `WORTLAUT_ASR_DEVICE=cpu` or `WORTLAUT_ASR_ALLOW_CPU=true`.
- **Strict multi-tenant, prompt-isolation & token security (MAESTRO + OWASP AIVSS v0.8)**: Conference pages receive zero backend URLs or bearer credentials; Web-UI isolates scoped reader tokens (`sessionStorage`) from operator/OIDC tokens (`localStorage`) and strips `#token=` fragments; OIDC, Calendar OAuth2, and MCP OAuth 2.1 enforce PKCE `S256`, per-user SQL RBAC pre-filtering across API/exports/RAG/Ask AI/MCP, and SHA-256 hashed credential storage. All untrusted inputs (transcripts, slide context, user notes, custom summary templates, Ask AI questions/evidence, and search queries) are strictly separated from immutable system prompts via `llm.wrap_untrusted_data`, synthesized plain-text outputs strip external/executable URLs deterministically (`llm.sanitize_llm_plain_text`), and security-sensitive operations emit structured `wortlaut.audit` events (see [`docs/security-threat-model.md`](docs/security-threat-model.md)).
- **Isolated developer Kubernetes contexts**: Repository scripts (`scripts/setup.sh`, `scripts/dev.sh`, `scripts/build.sh`, `scripts/dev-secrets.py`, `scripts/e2e-kind.sh`) isolate kubeconfig files under `.dev/` (`0700`/`0600`), never modify `~/.kube/config`, and verify explicit `--context` and `--namespace` on every cluster operation.

## Global Side Effects

- **PostgreSQL 17**: Linear Alembic schema (`0001`–`0034`) across 21 ORM tables, advisory locks (`749836123`, `749836124`, `749836125`), `FOR UPDATE [SKIP LOCKED]` coordination, and PostgreSQL `tsvector` GIN full-text + packed float16 ONNX embedding storage for hybrid RAG and stateless Ask AI.
- **S3 / RustFS Object Storage**: Framed `WORTLAUT1` binary PCM chunks (`audio/{recording_id}/`) and screen-share PNGs (`keyframes/{recording_id}/`) managed through tiered retention and immediate opt-out/delete purging.
- **Compute & Runtime Orchestration**: Ephemeral Chromium/Xvfb/`xdotool` conference workers scheduled as Kubernetes Jobs/Pods/Secrets, Docker containers, or local Node subprocesses; Hugging Face model downloads and GPU/CPU/ONNX inference (`Qwen3-ASR`, `Parakeet TDT ONNX`, `Silero VAD`, `YuNet`, `snowflake-arctic-embed-m-v2.0` INT8 256d MRL).
- **External Integrations**: HTTPS/WebSocket/WebRTC connections to Google Meet, Microsoft Teams, Cisco Webex, and Zoom; OIDC/Entra/Google Auth, Google Calendar & Microsoft Graph OAuth2 sync/write-back, IMAP/DKIM & SMTP mail, optional Ollama/OpenAI-compatible chat completions, OTLP/HTTP trace export, and static GitHub Pages deployment for `site/`.

## System Verification

- Run: `make test-local` (full linters + disposable PostgreSQL 17 & RustFS integration tests across Python and worker suites)
- Run: `make lint` / `make qa` (static analysis, secret scan, typechecks, Helm & workflow QA)
- Run: `uv run --directory services/meeting pytest` (Meeting & ASR Python test suites)
- Run: `npm --prefix worker test && npm --prefix worker run build && npm --prefix worker run typecheck && npm --prefix worker run lint` (Worker & Web-UI unit/build/lint checks)
