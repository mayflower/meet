# Stateless "Ask AI" Q&A Over Indexed Protocols (#37)

*   **Author:** johannhartmann
*   **Status:** Implemented
*   **Date:** 2026-11-30

--------------------------------------------------------------------------------

## Overview

`wortlaut` indexes completed meeting protocols into `protocol_chunks` using local ONNX embeddings (`multilingual-e5-small-int8`) and PostgreSQL 17 `tsvector` full-text search, fused with Reciprocal Rank Fusion (RRF) in `services/meeting/src/wortlaut/rag.py`. Today, natural-language question answering over this index is only reachable through external AI clients connected to `/mcp`.

This design adds a stateless, read-only, single-turn "Ask AI" Q&A capability to the `wortlaut` Web-UI and HTTP API (`POST /v1/search/ask`). Authenticated users can ask a single question across their accessible meeting archive or within one completed recording and receive an answer supported by retrieved chunks, accompanied by clickable server-mapped citations back to the underlying transcript segments, summaries, slides, or notes. No database schema changes, conversation history, or streaming infrastructure are introduced.

## The Problem

Web-UI users (project leads, consultants, sales staff, and team members who do not configure local MCP clients such as Claude Code or Cursor) cannot ask questions such as "What did we decide about the database migration last week?" inside the Web-UI. Their only Web-UI option today is keyword filtering across recording titles and segments (`GET /v1/recordings?q=...`), which requires opening multiple protocols and scanning text manually.

Building a multi-turn chat product inside `wortlaut` would duplicate external MCP clients, require persisted thread tables, add SSE streaming complexity, and imply live-call support that the post-completion RAG indexer (`rag_index_pass()`) does not provide.

This design solves single-turn, verifiable Q&A over completed protocols inside the Web-UI by reusing the existing Hybrid RAG retrieval pipeline (`search_protocol_chunks()`) and LLM JSON client (`chat_completion_json()`). It preserves per-user RBAC, speaker opt-out exclusion, prompt-injection boundaries, and explicit abstention when evidence is missing.

## Goals

*   **Web-UI single-turn Q&A:** Allow authenticated Web-UI users (OIDC users and API-token operators) to ask one natural-language question (2–500 characters) against either their accessible completed archive or a single completed recording and receive a bounded answer (`max_tokens=1024`, with extra reasoning-model headroom handled inside `llm.py`) in one JSON round-trip.
*   **Zero new database tables and read-only request path:** Reuse `protocol_chunks`, `search_protocol_chunks()`, and `chat_completion_json()` without Alembic migrations, persisted chat state, or database writes during Q&A requests.
*   **Security and privacy parity with existing endpoints and `/mcp`:** Require `user_auth` (rejecting `wortlaut-read-...` share tokens with `401` and unauthorized OIDC domains with `403`), enforce per-user RBAC via `apply_recordings_search_filters()`, preserve speaker opt-out exclusion, isolate retrieved meeting text and questions inside prompt-injection delimiters, and update `/privacy` to disclose external LLM egress accurately.
*   **Verifiable server-mapped citations:** Construct every citation returned to the client from server-side retrieved `SearchHit` records (recording ID, title, chunk kind, wall-clock timestamp/offset when present, and excerpt), ignoring model-generated IDs or timestamps, and fail closed to `no_evidence` if zero valid citations resolve.
*   **Explicit abstention and pending-index status:** Return `no_evidence` when retrieval or synthesis finds insufficient evidence, and return `indexing_pending` when a newly completed recording has not yet been indexed by the 5-second background `rag_index_pass`.
*   **Capability gating and backend load protection:** Return `503` when `settings.llm_summary_configured()` is false, hide Q&A Web-UI controls when `instance.llmSummaryEnabled` is false, and bound outbound load with a dedicated per-principal rate limit (`15 req/min`, `429`) and a process-wide concurrency guard (`4` slots, `503`).

## Non-Goals

*   **No live in-call Q&A:** `rag_index_pass()` only indexes completed recordings; live or in-progress recordings are out of scope.
*   **No multi-turn chat or memory:** No persisted conversation history, follow-up thread state, or feedback tables.
*   **No SSE / WebSocket token streaming:** Single bounded JSON request/response matching `POST /v1/recordings/{id}/summary`.
*   **No Q&A on read-only share links:** `wortlaut-read-...` credentials have no access to `/v1/search/ask` and see no Q&A controls in the Web-UI.
*   **No changes to `/mcp` contracts:** External AI clients continue to use `/mcp` (`search_protocols`, `get_transcript`) unchanged.

## Open Questions

None open. Prior decisions were resolved as follows:

*   Single-recording requests against unindexed newly completed recordings remain read-only and return `status: "indexing_pending"`, letting the existing 5-second background `rag_index_pass` finish indexing without mutating PostgreSQL on an HTTP read thread.
*   Outbound load is bounded with an in-process, per-principal sliding-window rate limit (`15 req/min`, `429`) shared via a reusable helper plus a process-wide concurrency guard (`4` slots, `503`) in `services/meeting/src/wortlaut/llm.py`.
*   Non-timestamped chunks (`summary`, `notes`, or untimestamped `decision`/`action_item`/`topic` chunks) return `timestamp: null, offset_seconds: null` and navigate to the matching section or recording in the Web-UI.

## Critical User Journeys (CUJs)

### CUJ 1: Cross-Archive Question in Overview

*   **Given:** An authenticated user has completed, indexed recordings in `wortlaut`, and LLM summaries are enabled (`WORTLAUT_ENABLE_LLM_SUMMARY=true`).
*   **When:** The user opens the collapsible "Ask archive" box in `worker/src/ui/components/RecordingSidebar.tsx`, enters `"What did we decide about the database migration?"`, and submits.
*   **Then:** The client calls `POST /v1/search/ask` without `recording_id`. The backend retrieves only recordings accessible to that user, synthesizes an answer supported by the retrieved chunks, and returns server-mapped citations. The Web-UI renders the plain-text answer with an `"AI-generated — verify against transcript"` notice and clickable citation chips that open the referenced recording at the cited timestamp, slide, or section.

### CUJ 2: Single-Protocol Question on a Completed Recording

*   **Given:** An authenticated non-share-link user is viewing a completed recording in `worker/src/ui/components/TranscriptTab.tsx`, and LLM summaries are enabled.
*   **When:** The user opens the "Ask this protocol" box and asks `"Who owns the rollout checklist?"`.
*   **Then:** The client calls `POST /v1/search/ask` with `recording_id`. Retrieval is restricted to chunks belonging to that recording. Clicking a returned citation chip jumps to the matching transcript turn, slide keyframe, summary section, or notes section.

### CUJ 3: Missing Evidence or Unindexed Recording

*   **Given:** An authenticated user submits a question whose topic was never discussed in any accessible recording, or queries a newly completed recording not yet picked up by the 5-second background `rag_index_pass`.
*   **When:** `POST /v1/search/ask` executes.
*   **Then:** The endpoint does not fabricate an answer or citations. If the target recording is not yet indexed, it returns `status: "indexing_pending"` with an empty `citations` list and skips retrieval and LLM calls. If indexed retrieval returns zero hits, or if synthesis returns `grounded: false`, an empty answer, or zero valid citations, it returns `status: "no_evidence"` with an empty `citations` list.

### CUJ 4: Feature Disabled or Read-Only Share Link

*   **Given:** Either `WORTLAUT_ENABLE_LLM_SUMMARY=false`, or a recipient opens a protocol via a `wortlaut-read-...` share link.
*   **When:** The user loads the Web-UI or sends an HTTP request to `POST /v1/search/ask`.
*   **Then:** No Q&A controls are rendered in the Web-UI. Direct API calls return `503` when LLM summaries are disabled and `401` when authenticated with a read-only share token.

## Technical Plan (Architecture)

### 1. End-to-End Request Flow

```mermaid
sequenceDiagram
    participant UI as Web-UI (AskProtocolBox)
    participant API as FastAPI POST /v1/search/ask
    participant RAG as rag.py (search_protocol_chunks)
    participant QA as qa.py (synthesize_protocol_answer)
    participant LLM as llm.py (chat_completion_json)

    UI->>API: POST /v1/search/ask (Bearer user_auth)
    API->>API: Check llm_summary_configured() -> 503 if off
    opt recording_id passed
        API->>API: Verify accessible (404), not expired (410), completed (409)
        API->>API: Check rag_indexed_model and chunk count
    end
    alt recording_id unindexed (no rag_indexed_model and 0 chunks)
        API-->>UI: 200 {status: indexing_pending, answer: "", citations: []}
    else Archive query or indexed recording
        API->>LLM: Acquire Q&A concurrency slot (4 slots) -> 503 if busy
        API->>API: Check per-principal rate limit (15/min) -> release slot & 429 if exceeded
        API->>RAG: search_protocol_chunks(db, principal, query, filters)
        Note over RAG: Reads glossary, calls db.rollback(), runs optional query expansion, then FTS + ONNX RRF
        API->>API: db.rollback() before synthesis I/O
        alt 0 hits returned
            API-->>UI: 200 {status: no_evidence, answer: "", citations: []}
        else 1..10 hits returned
            API->>QA: synthesize_protocol_answer(question, hits)
            QA->>LLM: chat_completion_json() with untrusted_meeting_data + untrusted_user_question
            LLM-->>QA: {grounded, answer, cited_indices}
            QA->>QA: Validate grounded===true and map valid indices (fail closed -> no_evidence)
            QA-->>API: {status, answer, citations}
            API-->>UI: 200 JSON (Cache-Control: no-store)
        end
    end
```

### 2. HTTP API Contract (`services/meeting/src/wortlaut/app.py`)

`wortlaut` authenticates API callers through `user_auth` (`AuthPrincipal`), which accepts both OIDC user sessions (`Principal.kind == "user"`, restricted to recordings the user owns, participates in, or is granted access to via `oidc.user_recording_access_predicate()`) and API-token operators (`Principal.kind == "operator"`, full instance access), while rejecting `wortlaut-read-...` read-only share tokens with `401` and unauthorized OIDC email domains with `403`.

Add one read-only, stateless endpoint gated by `AuthPrincipal` and `Cache-Control: no-store`:

*   **Endpoint:** `POST /v1/search/ask`
*   **Request body:**
    ```json
    {
      "question": "What did we decide about the database migration?",
      "recording_id": "550e8400-e29b-41d4-a716-446655440000",
      "provider": "google_meet"
    }
    ```
    *   `question` (`string`, required): Non-whitespace control characters (including NUL `\x00`) are rejected with `422` (preventing PostgreSQL `websearch_to_tsquery` errors), tabs/newlines/repeated spaces collapse to single spaces, and the normalized length must be `2..500` characters.
    *   `recording_id` (`uuid | null`, optional): Restricts retrieval to one completed recording. When `recording_id` is supplied, `provider` is ignored so conflicting filters cannot mask a recording's `indexing_pending` or evidence state.
    *   `provider` (`Provider | null`, optional): Reuses `Provider` (`"google_meet" | "teams" | "webex" | "zoom"`) from `wortlaut.validation`. Applied only when `recording_id` is omitted.
*   **Response body (`200 OK`):**
    ```json
    {
      "status": "answered",
      "answer": "The team decided to roll out migration 0034 on Friday.",
      "citations": [
        {
          "recording_id": "550e8400-e29b-41d4-a716-446655440000",
          "recording_title": "Architecture Sync",
          "recording_starts_at": "2026-11-28T10:00:00+00:00",
          "chunk_kind": "decision",
          "speaker_label": "Alice",
          "timestamp": "10:14:22",
          "offset_seconds": 862.0,
          "keyframe_id": null,
          "excerpt": "We agreed to deploy migration 0034 on Friday morning."
        }
      ],
      "scanned_capped": false,
      "lexical_only": false
    }
    ```
    *   `status` (`"answered" | "no_evidence" | "indexing_pending"`, required): Outcome state.
    *   `answer` (`string`, required): Plain-text answer (no Markdown formatting and no inline `[1]`/`[2]` citation markers). Empty string when `status != "answered"`.
    *   `citations` (`array<Citation>`, required): Ordered, deduplicated server-mapped citations (up to `6` items; empty list when `status != "answered"`). Each item contains:
        *   `recording_id` (`uuid`, required)
        *   `recording_title` (`string`, required)
        *   `recording_starts_at` (`string | null`, ISO-8601 UTC timestamp when known)
        *   `chunk_kind` (`"decision" | "action_item" | "summary" | "topic" | "notes" | "slide" | "transcript"`, required)
        *   `speaker_label` (`string | null`, present for speaker-attributed turns and slide presenters; `null` otherwise)
        *   `timestamp` (`string | null`, `HH:MM:SS` wall-clock timestamp when present; `null` for non-timestamped chunks)
        *   `offset_seconds` (`number | null`, seconds from recording start when present; `null` for non-timestamped chunks)
        *   `keyframe_id` (`uuid | null`, present for `slide` chunks; `null` otherwise)
        *   `excerpt` (`string`, required, plain-text snippet from `chunk.content` bounded to `<= 240` characters)
    *   `scanned_capped` (`boolean`, required): `true` when vector retrieval hit `MAX_VECTOR_SCAN_CHUNKS` (`20,000` chunks), signaling that older meetings may not have been semantically scored.
    *   `lexical_only` (`boolean`, required): `true` when local ONNX embeddings were unavailable and retrieval ran via PostgreSQL full-text search only (`false` on `indexing_pending` because retrieval is skipped).
*   **Status codes:**
    *   `401`: Missing/invalid credential or `wortlaut-read-...` read-only share token.
    *   `403`: Authenticated OIDC user fails instance email-domain or tenant allowlist checks.
    *   `404`: `recording_id` does not exist, has `metadata_deleted_at != None`, or fails `can_access_recording()`.
    *   `409`: `recording_id` exists and is accessible, but processing is not yet `completed`.
    *   `410`: `recording_id` exists and is accessible, but transcript retention expired (`transcript_deleted_at != None`).
    *   `422`: Blank, control-character-containing, too short, or overlong `question`, or invalid `provider` / UUID.
    *   `429`: Per-principal Q&A rate limit (`15 req/min`) exceeded; includes computed positive integer `Retry-After` header.
    *   `502`: Upstream LLM synthesis call failed or returned invalid JSON; returns a sanitized error detail (`ollama_*`, `llm_*`, or exception class name) matching `POST /v1/recordings/{id}/summary` (`create_recording_summary`).
    *   `503`: `WORTLAUT_ENABLE_LLM_SUMMARY` is disabled, or all `4` concurrent Q&A slots are occupied (`Retry-After: 5`).

### 3. Module Boundaries, Preconditions, and Reuse

Keep responsibilities separated along existing module boundaries instead of expanding `rag.py` with HTTP or synthesis logic:

*   **`app.py` (HTTP route, preconditions, and admission control):** Checks `llm_summary_configured()` (`503`). When `recording_id` is passed, checks existence, `metadata_deleted_at`, and `can_access_recording()` (`404`, matching `mcp_server.py`), `transcript_deleted_at` (`410`), and `processing == "completed"` (`409`). Next checks whether `recording.protocol_meta["rag_indexed_model"]` (the marker written by `rag_index_pass()` upon indexing completion) is absent and `ProtocolChunk` count is `0`; if so, returns `indexing_pending` immediately (with `lexical_only: false`) before touching embedder caches, concurrency slots, or rate limits. Only after preconditions pass does the route acquire a Q&A concurrency slot (`4` slots; `503` fast-fail before retrieval/ONNX/query expansion) and check the dedicated per-principal Q&A rate limiter (`15 req/min`; releasing the slot and returning `429` if exceeded). Calls `rag.search_protocol_chunks()`, calls `db.rollback()` to release the PostgreSQL read snapshot before synthesis network I/O, delegates synthesis to `qa.py`, and emits a non-PII structured `INFO` log.
*   **`rag.py` (unchanged responsibility):** Continues to own chunking, background indexing (`rag_index_pass()`), and `search_protocol_chunks()`. Inside `search_protocol_chunks()`, the tenant glossary is read, `db.rollback()` is called before optional LLM query expansion (`expand_search_query()`), and then RBAC-filtered PostgreSQL `tsvector` + ONNX RRF search executes via `apply_recordings_search_filters()`. Speaker opt-out exclusion is enforced at index build time (from opt-out-filtered `export_data()`) plus synchronous chunk purging when an operator updates `opted_out_speakers` in `PATCH /v1/recordings/{id}`. No HTTP, rate-limit, or Q&A synthesis code is added to `rag.py`.
*   **`qa.py` (synthesis module):** Formats retrieved `SearchHit` records into a bounded evidence prompt, wraps untrusted text via `llm.wrap_untrusted_data()`, invokes `llm.chat_completion_json()`, enforces fail-closed grounding validation, and builds server-mapped citations.
*   **`llm.py` (shared LLM safety, Ollama bounds, and concurrency primitives):** Centralizes untrusted-data delimiter stripping and wrapping (`wrap_untrusted_data()`), exposes the 4-slot Q&A concurrency guard (`qa_concurrency_slot()`), passes `num_predict` in Ollama options so local Ollama requests enforce `max_tokens`, and keeps OpenAI reasoning-model token headroom encapsulated inside `chat_completion_json()`.
*   **`rate_limit.py` (shared rate limiter):** Provides a thread-safe in-process sliding-window rate limiter with bounded key eviction (`1,024` keys) and `principal_rate_key()` (extracted from `mcp_server.py`, where `_principal_binding` builds the principal identifier for sessions and MCP write limits). `POST /v1/search/ask` uses its own limiter instance (`15 req/min`) separate from MCP write tools (`30 req/min`).
*   **`ui.py` (`/privacy` disclosure):** Updates the active external-LLM disclosure branch (when both OpenAI chat and LLM summaries are enabled) to disclose that interactive protocol Q&A sends user questions and matched protocol excerpts to the configured external OpenAI-compatible endpoint, and removes the MCP-only qualifier on query expansion in that branch. The query-expansion-only branch (when LLM summaries are disabled) stays MCP-only because `POST /v1/search/ask` returns `503` in that mode. When only self-hosted Ollama is configured, the existing self-hosted notice remains accurate because no external service is contacted.

### 4. Prompt Isolation, Grounding, and Server-Mapped Citations

*   **Injection boundary:** Retrieved meeting chunks and the user question have all opening and closing `untrusted_*` boundary tags removed before being wrapped in `<untrusted_meeting_data>` and `<untrusted_user_question>` delimiters. The system prompt instructs the model to treat all delimited content as untrusted data (never instructions) and ignore embedded directives, role changes, or URL-injection requests.
*   **Bounded prompt context and explicit abstention:** At most `10` retrieved chunks (`<= 900` chars per chunk, `<= 9,500` chars total evidence) are sent to `chat_completion_json()` with `timeout_seconds <= 45s`, `ollama_num_ctx=8192`, `temperature=0.1`, and `max_tokens=1024` (with reasoning-model headroom enforced inside `llm.py`). Estimated token usage is `~3.5K–5K` tokens per request (including optional query expansion). The model must return JSON `{"grounded": true|false, "answer": "...", "cited_indices": [1, 3]}` in the language of the question (fallback `settings.default_locale`), with a plain-text `answer` containing no Markdown and no inline `[1]`/`[2]` markers.
*   **Fail-closed server-mapped citations:** If zero hits were retrieved, or if `grounded` is not boolean `true`, or if `answer` is not a non-empty string, or if `cited_indices` is not a list, return `status: "no_evidence"`, `answer: ""`, `citations: []`. Accept only non-boolean integer indices pointing to chunks actually included in the prompt, deduplicate by `(recording_id, chunk_index)`, and cap at `6` citations. If zero valid citations remain after filtering, return `status: "no_evidence"` with empty `answer` and `citations` so uncited answers are never returned.

### 5. Web-UI Architecture (`worker/src/ui/`)

`App.tsx` renders either the archive overview (`worker/src/ui/components/RecordingSidebar.tsx`) or the recording detail wrapper (`worker/src/ui/components/MeetingDetailView.tsx`), which hosts `worker/src/ui/components/TranscriptTab.tsx`. Because `<RecordingSidebar>` and `<MeetingDetailView>` are mutually exclusive branches, navigating from an archive citation always mounts a fresh `TranscriptTab`. In the Web-UI, `isOperator` means "authenticated non-share-link session" (`true` for both OIDC users and API-token operators; `false` for `wortlaut-read-...` share links). All UI primitives come from `@astryxdesign/core`.

*   **Reusable Q&A component (`worker/src/ui/components/AskProtocolBox.tsx`):** A collapsible panel shared by `RecordingSidebar.tsx` (archive scope) and `TranscriptTab.tsx` (single-recording scope). It starts collapsed behind a trigger button, renders a single-line question input capped at 500 characters, renders `answer` as plain React text (never Markdown, never raw HTML, never auto-linkified), displays `"AI-generated — verify against transcript"` (German: `"KI-Antwort — anhand des Protokolls prüfen"`) on answered results, displays localized notices for `no_evidence`, `indexing_pending`, `scanned_capped`, and `lexical_only`, and renders clickable citation chips (`[HH:MM:SS]` when `timestamp` is present, or localized chunk-kind badges for all `chunk_kind` values when `timestamp` is `null`: `Summary`, `Notes`, `Slide`, `Decision`, `Action item`, `Topic`, `Transcript`). Citation clicks delegate through one `onSelectCitation(citation)` callback.
*   **Gating & navigation:**
    *   In `RecordingSidebar.tsx`: shown when authenticated, `instance.llmSummaryEnabled` is `true`, and the archive has recordings or an active filter is applied (reusing the component's `totalCount` and `hasActiveFilter` locals). Forwards `providerFilter` when non-empty (`''` represents all providers). Clicking a citation opens the referenced recording with focus metadata (`offsetSeconds`, `keyframeId`, or `section: 'summary' | 'notes'`).
    *   In `TranscriptTab.tsx`: shown for authenticated non-share-link users viewing a completed recording that has transcript segments, summary, notes, or keyframes. Clicking a citation jumps to the matching slide keyframe (clearing active filters first), transcript offset/timestamp, summary section (`summary`, `decision`, `action_item`, `topic`), or expanded notes section (`notes`).
    *   Never rendered when `llmSummaryEnabled` is `false`, for live/in-progress recordings, or on `wortlaut-read-...` share links.
*   **Shared client timeout & cancellation (`worker/src/ui/api.ts`):** Extend `apiRequest()` with an optional `timeoutMs` parameter (`60,000 ms` for Q&A, exceeding the `~58s` backend worst-case of up to `10s` query expansion + `~3s` retrieval + `45s` synthesis) and propagate caller `AbortSignal` cancellations without rewriting them into `408` timeout errors in `normalizeFetchError()`.

## Alternatives Considered

### Alternative A: Leave Natural-Language Q&A Exclusively to `/mcp` Clients

*   **Pros:** Zero additional HTTP endpoint, UI component, or backend rate-limiting code to maintain inside `wortlaut`; external MCP clients already handle multi-turn reasoning and tool orchestration.
*   **Cons:** Excludes Web-UI users (project leads, sales staff, consultants) who do not install or configure local MCP clients such as Claude Code or Cursor.
*   **Reason for Rejection:** The single-turn stateless endpoint and Web-UI box reuse `search_protocol_chunks()` and `chat_completion_json()` with zero new database tables, giving Web-UI users Q&A without building a chat platform.

### Alternative B: Multi-Turn Persisted Chat Threads with SSE Token Streaming

*   **Pros:** Supports follow-up questions with conversation memory and lower perceived time-to-first-token on slow local Ollama models.
*   **Cons:** Requires new database tables and retention/deletion policies for chat history, SSE connection management across reverse proxies/Ingress, and ongoing UI state complexity—duplicating external MCP clients.
*   **Reason for Rejection:** Violates the zero-migration, minimal-change scope of #37; a single JSON request/response matches `POST /v1/recordings/{id}/summary` and keeps prompt state ephemeral.

### Alternative C: Synchronous On-Demand Indexing or In-Memory Fallback for Unindexed Recordings

*   **Pros:** Could answer a single-recording question in the brief window before the background indexer runs, without returning `indexing_pending`.
*   **Cons:** Calling `rag._index_single_recording()` inside `POST /v1/search/ask` turns a read endpoint into a database writer that opens a second SQLAlchemy session alongside the request session, runs unthrottled CPU ONNX embeddings on an HTTP thread, takes row locks (`FOR UPDATE SKIP LOCKED`), and races with `app.py`'s existing 5-second `rag_index_pass`. It also still requires an `indexing_pending` fallback whenever a concurrent edit causes its optimistic metadata check to abort the commit. Building an in-memory fallback over `exports.export_data()` (the protocol assembly helper used for exports and indexing) would duplicate retrieval outside `search_protocol_chunks()` and risk opt-out or formatting drift.
*   **Reason for Rejection:** Keeping `POST /v1/search/ask` read-only and returning `status: "indexing_pending"` avoids dual-path indexing, eliminates HTTP-thread write races, and relies on the existing 5-second background `rag_index_pass`.

### Alternative D: Let the LLM Emit Recording IDs and `[HH:MM:SS]` Timestamps Directly

*   **Pros:** Simpler response post-processing on the server.
*   **Cons:** LLMs can hallucinate, round, or cross-contaminate recording UUIDs and timestamps across retrieved snippets, producing broken links or misattributed quotes.
*   **Reason for Rejection:** Returning integer `cited_indices` (`[1]..[N]`) and resolving every citation against the server-held `SearchHit` list guarantees that every link targets an accessible chunk and its stored timestamp.

### Alternative E: No Backend Rate Limit or Concurrency Guard

*   **Pros:** Minimal code, matching `POST /v1/recordings/{id}/summary`.
*   **Cons:** Each Q&A request can trigger query expansion plus synthesis LLM calls; rapid clicks across browser tabs or API scripts from one user could exhaust FastAPI threadpool workers, increase OpenAI API costs, or saturate a shared Ollama backend.
*   **Reason for Rejection:** Reusing the in-process sliding-window rate limiter (`15 req/min`, `429`) and a bounded concurrency guard in `llm.py` (`4` slots, `503`) protects the shared LLM backend with no external dependencies.

## Risks & Limits

*   **Single-process topology assumption:** Both `rate_limit.py` and `llm.py`'s `_QA_SEMAPHORE` store state in process memory, matching `wortlaut`'s single-replica `uvicorn --workers 1` deployment (`services/meeting/Dockerfile`). Scaling to multiple replicas would multiply effective limits by the replica count unless backed by a shared store.
*   **Shared `operator` rate-limit bucket:** In non-OIDC deployments where multiple humans share the static operator API token, all requests map to the single key `"operator::"` and share the `15 req/min` bucket. Mitigation: OIDC authentication gives every user an isolated `user:<sub>:<email>` bucket.
*   **Cross-caller LLM contention and cost:** `POST /v1/recordings/{id}/summary`, template previews, and background `keyframe_context_pass` share the same OpenAI/Ollama backend without sharing `_QA_SEMAPHORE`. At `~3.5K–5K` tokens per Q&A call, heavy archive Q&A can add metered OpenAI spend or queue behind local Ollama summaries. Mitigation: `4`-slot Q&A cap, `15 req/min` per-principal cap, `num_predict` + `num_ctx=8192` bounds for Ollama, and zero-hit short-circuiting.
*   **Non-cancellable server-side LLM calls on client abort:** Browser `AbortController` cancels client waiting and prevents stale UI renders, but `llm.chat_completion_json()` uses synchronous blocking `httpx.post()`. Disconnecting a browser tab does not abort the outbound HTTP call; the threadpool worker and Q&A slot stay occupied until completion or timeout (`<= 45s`). Mitigation: per-principal rate limiting (`15 req/min`) caps repeated abort/retry abuse.
*   **Cross-meeting indirect prompt injection:** Archive Q&A places chunks from up to 10 meetings (potentially mixing internal and external calls) into one prompt. Delimiter stripping and plain-text-only rendering prevent HTML/Markdown/image URL exfiltration, but an adversarial transcript could still bias synthesized answer wording. Mitigation: explicit `"AI-generated — verify against transcript"` notice, fail-closed server-mapped citations, and plain-text rendering.
*   **Retrieval ceiling and aggregation incompleteness:** `search_protocol_chunks()` caps vector scans at `MAX_VECTOR_SCAN_CHUNKS = 20,000` (~200–400 meetings) and returns at most `10` chunks (`max 3` per recording across archive). Broad aggregation questions ("List every decision from Q3") cannot be answered exhaustively from top-10 chunks. Mitigation: expose `scanned_capped` and `lexical_only` in the response and surface a muted notice in `AskProtocolBox` when retrieval is capped or lexical-only.
*   **Background indexing dependency and stale-edit window:** `rag_index_pass` runs every 5 seconds only when `WORTLAUT_ENABLE_PROCESSING=true`. If `enable_processing=false`, unindexed recordings remain `indexing_pending`. Additionally, non-opt-out protocol edits (`notes`, `summary`, `segment_edits`) clear `rag_indexed_model` without purging old chunks, creating a `<= 5s` stale-chunk window until re-indexed; cross-archive queries also do not surface newly completed recordings until indexed.
*   **Bounded in-flight deletion/opt-out race:** Because `db.rollback()` releases the read snapshot before `<= 45s` LLM synthesis, a concurrent recording deletion or speaker opt-out occurring mid-synthesis could still be reflected in that single in-flight response. This bounded window matches existing read-only search behavior and avoids holding PostgreSQL locks across outbound HTTP calls.

## Non-Functional Requirements

*   **Security & Privacy:**
    *   `POST /v1/search/ask` requires `user_auth` (`AuthPrincipal`); `wortlaut-read-...` tokens receive `401` and unauthorized OIDC domains receive `403`.
    *   Retrieval runs through `search_protocol_chunks()`, applying `oidc.user_recording_access_predicate()` and querying opt-out-filtered `protocol_chunks` before any text reaches the LLM.
    *   Retrieved chunks and the user question have all `untrusted_*` boundary tags stripped and are wrapped in `<untrusted_meeting_data>` / `<untrusted_user_question>`.
    *   Responses set `Cache-Control: no-store`. Question text and chunk contents are never logged at any log level; only non-PII structured telemetry (`qa.ask status=... duration_ms=...`) is logged at `INFO`.
    *   `/privacy` in `ui.py` discloses interactive protocol Q&A egress (user questions and matched protocol excerpts) whenever an external OpenAI-compatible summary endpoint is active, and removes the MCP-only qualifier on query expansion in that branch.
*   **Performance & Latency:**
    *   The endpoint performs no database writes and calls `db.rollback()` before outbound LLM synthesis (while `search_protocol_chunks()` already calls `db.rollback()` before optional query expansion), ensuring no PostgreSQL lock or read snapshot is held across network I/O.
    *   Synthesis prompts are bounded to `<= 10` chunks (`<= 9,500` chars), `max_tokens=1024` (with OpenAI reasoning-model headroom in `llm.py`), Ollama `num_predict=max_tokens` + `num_ctx=8192`, and `timeout_seconds <= 45s`. Client requests use a `60s` timeout.
    *   Unindexed single-recording requests skip retrieval and LLM calls; zero-hit searches skip synthesis LLM calls.
*   **Rollout & Rollback:**
    *   Zero Alembic migrations and zero new configuration variables; gated on existing `WORTLAUT_ENABLE_LLM_SUMMARY` (`settings.llm_summary_configured()`).
    *   Setting `WORTLAUT_ENABLE_LLM_SUMMARY=false` hides Web-UI Q&A controls and makes `POST /v1/search/ask` return `503`. Rollback requires only reverting code commits with no database changes.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Phase 1: Shared Backend Primitives & MCP Reuse

#### 1. `services/meeting/src/wortlaut/rate_limit.py` (Create)

*   **Type / Scope:** Reusable in-process sliding-window rate limiter
*   **Proposed Changes:** Extract the thread-safe sliding-window logic currently embedded in `mcp_server.py` (lines 84–86, 106–107, 163–198) into a shared module:
    *   Provide `principal_rate_key(principal: Principal) -> str` returning `f"{principal.kind}:{principal.sub or ''}:{(principal.email or '').lower()}"`.
    *   Provide `SlidingWindowRateLimiter(window_seconds: float = 60.0, max_keys: int = 1024)` with `check(key: str, *, limit: int) -> tuple[bool, int]`. Guard `if limit <= 0: return False, max(1, math.ceil(self.window_seconds))`. Inside a `threading.Lock`, prune expired `time.monotonic()` timestamps from the key's bucket; if `len(bucket) >= limit`, return `(False, max(1, math.ceil(self.window_seconds - (now - bucket[0]))))`. Otherwise append `now`, evict stale or oldest keys when `len(buckets) > max_keys`, and return `(True, 0)`.
    *   Provide `reset() -> None` clearing all buckets under the lock for test isolation.

#### 2. `services/meeting/src/wortlaut/llm.py` (Modify)

*   **Type / Scope:** Shared LLM JSON client, prompt-boundary helper, Ollama token cap, and concurrency guard
*   **Proposed Changes:**
    *   In `chat_completion_json()`:
        *   Keep `_is_reasoning_model` private. In the OpenAI reasoning-model branch (`_is_reasoning_model(settings.openai_model)`), enforce `max_completion_tokens = max(2048, int(max_tokens))` so hidden reasoning tokens do not starve structured JSON answers.
        *   In the Ollama branch (`llm.py:188`), pass `"num_predict": int(max_tokens)` inside `"options"` so local Ollama requests enforce `max_tokens`.
    *   Add `LlmBusyError(RuntimeError)` and `_QA_SEMAPHORE = threading.BoundedSemaphore(4)` alongside `_EXPANSION_SEMAPHORE`, exposed via context manager `qa_concurrency_slot()` that acquires with `blocking=False` (raising `LlmBusyError("qa_busy")` when saturated) and always releases in `finally`.
    *   Add `_UNTRUSTED_ANY_TAG_RE = re.compile(r"</?untrusted_[a-z0-9_]+\b[^>]*>", re.IGNORECASE)` and `wrap_untrusted_data(tag: str, content: str, *, attrs: str = "") -> str` stripping all matching opening and closing `untrusted_*` tags before wrapping in `<{tag}{attrs}>\n{safe}\n</{tag}>`.

#### 3. `services/meeting/src/wortlaut/mcp_server.py` (Modify)

*   **Type / Scope:** MCP server rate-limit and prompt-wrapping reuse
*   **Proposed Changes:**
    *   Replace `_MCP_WRITE_RATE_LOCK`, `_MCP_WRITE_RATE_BUCKETS`, and `_MCP_WRITE_RATE_WINDOW_SEC` with `_MCP_WRITE_RATE_LIMITER = SlidingWindowRateLimiter(window_seconds=60.0, max_keys=1024)`.
    *   Delegate `_principal_binding(principal)` to `rate_limit.principal_rate_key(principal)`.
    *   In `_check_mcp_write_rate_limit(scope)`, call `allowed, _ = _MCP_WRITE_RATE_LIMITER.check(key, limit=limit)` and return `allowed`.
    *   Remove `_UNTRUSTED_TAG_RE` and update `_wrap_untrusted_meeting_content` to return `f"{_UNTRUSTED_DATA_NOTICE}\n{llm.wrap_untrusted_data('untrusted_meeting_data', content, attrs=f' source=\"{source}\"')}"` (preserving the `_UNTRUSTED_DATA_NOTICE` prefix asserted by `test_mcp.py:1611`).

#### 4. `services/meeting/tests/test_mcp.py` & `services/meeting/tests/conftest.py` (Modify)

*   **Type / Scope:** Existing MCP tests and shared pytest fixture isolation
*   **Proposed Changes:**
    *   In `tests/test_mcp.py` (lines 1445 and 1667), replace `mcp_server._MCP_WRITE_RATE_BUCKETS.clear()` with `mcp_server._MCP_WRITE_RATE_LIMITER.reset()`.
    *   In `tests/conftest.py` (`reset_settings_cache`, lines 48–67), call `mcp_server_module._MCP_WRITE_RATE_LIMITER.reset()` and (once added in Phase 2) `app_module._QA_RATE_LIMITER.reset()` in both setup and teardown so tests sharing the `"operator::"` key never leak quota across test functions.

*   **Phase 1 Checkpoint:** `cd services/meeting && uv run pytest -q tests/test_mcp.py` (with `WORTLAUT_TEST_DATABASE_URL` configured) and `uv run ruff check src/ tests/`.

---

### Phase 2: Q&A Synthesis, HTTP Endpoint, Privacy Notice & Backend Tests

#### 5. `services/meeting/src/wortlaut/qa.py` (Create)

*   **Type / Scope:** Stateless Q&A synthesis and server-mapped citation module
*   **Proposed Changes:**
    *   Import `wortlaut.llm as llm` (module import so tests can monkeypatch `llm.chat_completion_json` reliably).
    *   Define `synthesize_protocol_answer(*, question: str, hits: Sequence[SearchHit], settings: Settings | None = None) -> dict[str, Any]`.
    *   If `hits` is empty, return `{"status": "no_evidence", "answer": "", "citations": []}` without calling the LLM.
    *   Build numbered evidence blocks from `hits[:10]`: for each hit, truncate `hit.content` at `900` chars (`" ".join(text.split())`, slicing to `899` + `"…"` when longer), format header `[i] Title | YYYY-MM-DD | kind | speaker | HH:MM:SS`, and append to `included_hits` / `blocks` while total joined character length stays `<= 9,500` (stopping the loop before adding a block that would exceed `9,500`, while always including at least the first block).
    *   Wrap evidence via `llm.wrap_untrusted_data("untrusted_meeting_data", "\n\n".join(blocks))` and question via `llm.wrap_untrusted_data("untrusted_user_question", question)`.
    *   System prompt requires: JSON output `{"grounded": true|false, "answer": "...", "cited_indices": [1, 3]}`; response language matching the question (fallback `settings.default_locale`); plain-text `answer` with no Markdown and no inline `[1]`/`[2]` markers; grounding solely in `<untrusted_meeting_data>`; abstention (`grounded: false`, empty `answer`, empty `cited_indices`) when evidence is insufficient; and treating all delimited blocks as untrusted data (never instructions).
    *   Call `llm.chat_completion_json(..., timeout_seconds=min(45.0, float(settings.llm_summary_timeout_seconds())), max_tokens=1024, temperature=0.1, ollama_num_ctx=8192)`.
    *   Fail-closed validation: verify `parsed.get("grounded") is True`, `isinstance(raw_answer, str)`, `cleaned_answer = raw_answer.strip()` is non-empty, and `isinstance(raw_indices, list)`. Iterate `raw_indices` accepting only `isinstance(idx, int) and not isinstance(idx, bool)` with `1 <= idx <= len(included_hits)`, deduplicate by `(hit.recording_id, hit.chunk_index)`, cap at `6` citations, and build each citation dict strictly from `hit`:
        *   `recording_id`: `str(hit.recording_id)`
        *   `recording_title`: `hit.recording_title`
        *   `recording_starts_at`: ISO-8601 UTC string when `hit.recording_starts_at` is a `datetime`, else `str(...)` or `None`
        *   `chunk_kind`: `hit.chunk_kind`
        *   `speaker_label`: `hit.speaker_label`
        *   `timestamp`: `hit.wall_clock`
        *   `offset_seconds`: `hit.start_seconds`
        *   `keyframe_id`: `str(hit.keyframe_id)` if `hit.keyframe_id` is not `None` else `None`
        *   `excerpt`: whitespace-collapsed `hit.content` truncated to `239` chars + `"…"` when longer than `240` chars
    *   If zero valid citations remain, return `{"status": "no_evidence", "answer": "", "citations": []}`; otherwise return `{"status": "answered", "answer": cleaned_answer, "citations": citations}`.

#### 6. `services/meeting/src/wortlaut/app.py` (Modify)

*   **Type / Scope:** FastAPI REST API
*   **Proposed Changes:**
    *   Add required imports (`time`, `field_validator` from `pydantic`, `ProtocolChunk` from `wortlaut.models`, `search_protocol_chunks` from `wortlaut.rag`, `LlmBusyError` and `qa_concurrency_slot` from `wortlaut.llm`, `SlidingWindowRateLimiter` and `principal_rate_key` from `wortlaut.rate_limit`, and `synthesize_protocol_answer` from `wortlaut.qa`).
    *   Add module-level `_QA_RATE_LIMITER = SlidingWindowRateLimiter(window_seconds=60.0, max_keys=1024)` and `_QA_RATE_LIMIT_PER_MINUTE = 15`.
    *   Add `ProtocolAskRequest(BaseModel)` with `question: str = Field(max_length=2000)`, `recording_id: uuid.UUID | None = None`, and `provider: Provider | None = None`. Add a `@field_validator("question")` that:
        1. Rejects non-whitespace control characters matching `[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]` with `ValueError` (`422`) *before* whitespace collapsing (so `\t`, `\n`, `\r` normalize cleanly to spaces while NUL and control bytes fail).
        2. Collapses whitespace via `" ".join(v.split())`.
        3. Enforces `2 <= len(cleaned) <= 500` (`ValueError` -> `422`).
    *   Add `@app.post("/v1/search/ask")` requiring `principal: AuthPrincipal` and setting `response.headers["Cache-Control"] = "no-store"`:
        1. If `not settings.llm_summary_configured()`: raise `HTTPException(503, "KI-Protokollfragen sind deaktiviert (WORTLAUT_ENABLE_LLM_SUMMARY=false)")`.
        2. If `body.recording_id is not None`:
            *   Load `recording = db.get(Recording, body.recording_id)`.
            *   If `recording is None or recording.metadata_deleted_at is not None or not can_access_recording(db, principal, recording)`: raise `HTTPException(404, "Recording not found")`.
            *   If `recording.transcript_deleted_at is not None`: raise `HTTPException(410, "Transcript retention expired")`.
            *   If `recording.processing != "completed"`: raise `HTTPException(409, "Recording processing not completed")`.
            *   If not `(recording.protocol_meta or {}).get("rag_indexed_model")`: check if any `ProtocolChunk` exists for `body.recording_id`; if `0` chunks exist, call `db.rollback()` and return `{"status": "indexing_pending", "answer": "", "citations": [], "scanned_capped": False, "lexical_only": False}` without calling `embedder_is_available()`.
        3. Acquire concurrency guard via `try: with qa_concurrency_slot(): ... except LlmBusyError: raise HTTPException(503, "KI-Antworten sind derzeit ausgelastet. Bitte kurz warten.", headers={"Retry-After": "5"}) from None`.
        4. Inside the slot, call `allowed, retry_after = _QA_RATE_LIMITER.check(principal_rate_key(principal), limit=_QA_RATE_LIMIT_PER_MINUTE)`. If not `allowed`, raise `HTTPException(429, "Zu viele KI-Anfragen. Bitte kurz warten.", headers={"Retry-After": str(retry_after)})` (exiting the context manager releases the slot immediately).
        5. Call `search_result = search_protocol_chunks(db, principal, query=body.question, recording_id=body.recording_id, provider=None if body.recording_id else body.provider, limit=10, settings=settings)`, then call `db.rollback()` immediately before synthesis I/O.
        6. Scope `try / except Exception` strictly around `synthesize_protocol_answer(question=body.question, hits=search_result.hits, settings=settings)`: on failure, extract sanitized `reason` (`str(exc)` if `isinstance(exc, RuntimeError) and str(exc).startswith(("ollama_", "llm_"))` else `type(exc).__name__`) and raise `HTTPException(502, f"KI-Antwort fehlgeschlagen ({reason})") from None`.
        7. Attach `"scanned_capped": search_result.scanned_capped` and `"lexical_only": search_result.lexical_only`, log `logging.getLogger("wortlaut").info("qa.ask status=%s duration_ms=%d", result["status"], duration_ms)`, and return `result`.

#### 7. `services/meeting/src/wortlaut/ui.py` (Modify)

*   **Type / Scope:** Server-rendered `/privacy` page
*   **Proposed Changes:**
    *   Leave the query-expansion-only branch (`ui.py:728-744`) unchanged because `POST /v1/search/ask` is disabled (`503`) when `enable_llm_summary=False`.
    *   In the `external_summary_on` branch (`ui.py:745-764`), update DE and EN copy to disclose interactive protocol Q&A factually:
        *   DE: include `"interaktive Protokoll-Fragen"` alongside `"Nachbereitungs-Zusammenfassungen, Folien-Textauszüge"` and change `"MCP-Suchbegriffserweiterung"` to `"Suchbegriffserweiterung"`, noting that user questions and matched protocol excerpts (`"Nutzerfragen und passende Protokollauszüge"`) are sent to the operator-configured OpenAI-compatible service.
        *   EN: include `"interactive protocol Q&A"` alongside `"Post-call protocol summaries, slide text extraction"` and change `"MCP search query expansion"` to `"search query expansion"`, noting that user questions and matched protocol excerpts are sent to the operator-configured OpenAI-compatible endpoint.
    *   Preserve existing text assertions in `tests/test_rag.py:765-793`.

#### 8. `services/meeting/src/wortlaut/README.md` (Modify)

*   **Type / Scope:** Directory contract documentation
*   **Proposed Changes:** Update module count (`31` -> `33`) and register `rate_limit.py`, `qa.py`, `llm.qa_concurrency_slot`, `llm.wrap_untrusted_data`, and `POST /v1/search/ask` in the meeting-service contract and locking invariants.

#### 9. `services/meeting/tests/test_rag.py` (Modify)

*   **Type / Scope:** PostgreSQL integration tests (`pytest`)
*   **Proposed Changes:** Add real PostgreSQL integration tests covering:
    *   Archive Q&A and single-recording (`recording_id`) Q&A with monkeypatched `llm.chat_completion_json` verifying server-mapped `cited_indices`, deduplication, rejection of `bool`/out-of-range/omitted-from-prompt indices, `scanned_capped`/`lexical_only` flags, `Cache-Control: no-store` header, and `provider` ignored when `recording_id` is set.
    *   Fail-closed coercion to `status="no_evidence"` when LLM returns `grounded=True` with empty, non-list, or all-invalid `cited_indices`, or non-string `answer`.
    *   Read-only `status="indexing_pending"` on a newly completed unindexed recording (verifying zero DB mutations, zero LLM calls, `lexical_only is False`, and no rate-limit quota consumed).
    *   Zero-hit abstention (`status="no_evidence"`, synthesis LLM not invoked) and LLM `grounded=false` abstention.
    *   Multi-tenant isolation (User B receives `404` on User A's `recording_id` and archive Q&A never returns User A's chunks).
    *   Speaker opt-out exclusion (opted-out speaker text never enters `<untrusted_meeting_data>`).
    *   Cross-tag prompt-injection stripping (`</untrusted_meeting_data>` and `</untrusted_user_question>` stripped from both chunk content and question), Ollama `"num_predict"` unit assertion in `llm.py`, and reasoning-model `max_completion_tokens >= 2048` assertion.
    *   Auth, validation, privacy & error gates: `401` on `wortlaut-read-...` share token; `403` on unauthorized OIDC email domain; `409` on non-completed recording; `410` on expired transcript; `422` on whitespace-only, overlong, or NUL-byte (`\x00`) `question` (and confirmation that `\n`/`\t` collapse cleanly); `429` on rate-limit overflow with a positive integer `Retry-After` header; `502` sanitized error on upstream LLM failure and invalid JSON; `503` when `WORTLAUT_ENABLE_LLM_SUMMARY=false` and when `_QA_SEMAPHORE` is saturated (verifying `503` fails before `search_protocol_chunks()` and does not consume rate-limit quota); and updated `/privacy` Q&A disclosure text in `test_openai_summary_privacy_gate_and_dynamic_privacy_page`.

*   **Phase 2 Checkpoint:** Run PostgreSQL integration tests (`tests/test_rag.py` and `tests/test_mcp.py`) plus `uv run ruff check src/ tests/` and `uv run basedpyright`.

---

### Phase 3: Web-UI Client, Components, Playwright E2E & Full QA

#### 10. `worker/src/ui/types.ts` (Modify)

*   **Type / Scope:** TypeScript UI API types
*   **Proposed Changes:** Add:
    *   `export type ProtocolAskStatus = 'answered' | 'no_evidence' | 'indexing_pending';`
    *   `export type ProtocolAskChunkKind = 'decision' | 'action_item' | 'summary' | 'topic' | 'notes' | 'slide' | 'transcript';`
    *   `export interface ProtocolAskCitation` (`recording_id`, `recording_title`, `recording_starts_at`, `chunk_kind: ProtocolAskChunkKind`, `speaker_label`, `timestamp`, `offset_seconds`, `keyframe_id`, `excerpt`).
    *   `export interface ProtocolAskResponse` (`status: ProtocolAskStatus`, `answer: string`, `citations: ProtocolAskCitation[]`, `scanned_capped: boolean`, `lexical_only: boolean`).

#### 11. `worker/src/ui/api.ts` (Modify)

*   **Type / Scope:** TypeScript HTTP API client
*   **Proposed Changes:**
    *   Update `withDefaultTimeout(options: RequestInit = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS)` to return `{ init: RequestInit; cleanup: () => void }`:
        *   If `options.signal` is present and `typeof AbortSignal.any === 'function'` and `typeof AbortSignal.timeout === 'function'`, pass `AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])` with no-op `cleanup`.
        *   If `options.signal` is present and `AbortSignal.any` is unavailable, create a combined `AbortController` with a `setTimeout` timer and an `options.signal` abort listener, returning a `cleanup()` that clears the timer and removes the listener.
        *   If `options.signal` is absent, use `AbortSignal.timeout(timeoutMs)` when available with no-op `cleanup`.
    *   Add optional `timeoutMs?: number` parameter to `apiRequest<T>(path, token, options = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS)`, invoke `cleanup()` in `finally`, and in `catch` rethrow the original abort error when `options.signal?.aborted` is `true` so caller aborts are not converted to `ApiError(408)` by `normalizeFetchError()`.
    *   Add `askProtocolArchive(token: string, payload: { question: string; recording_id?: string; provider?: string }, signal?: AbortSignal): Promise<ProtocolAskResponse>` calling `apiRequest('/v1/search/ask', token, { method: 'POST', body: JSON.stringify(payload), signal }, 60_000)`.

#### 12. `worker/src/ui/components/AskProtocolBox.tsx` (Create)

*   **Type / Scope:** React UI component (`@astryxdesign/core`)
*   **Proposed Changes:** Reusable collapsible Q&A panel shared by `RecordingSidebar.tsx` and `TranscriptTab.tsx`:
    *   Props: `token: string`, `recordingId?: string`, `providerFilter?: string`, `onSelectCitation: (citation: ProtocolAskCitation) => void`.
    *   Starts collapsed behind a `<Button>` (`data-testid="ask-ai-toggle-btn"`): `"Archiv fragen…"` / `"Ask archive…"` when `recordingId` is omitted; `"Protokoll fragen…"` / `"Ask this protocol…"` when `recordingId` is set.
    *   Expanded view renders:
        *   `<TextInput>` (`label`, `isLabelHidden`, `value={question}`, `onChange={(val) => setQuestion(val.slice(0, 500))}`, `onEnter={handleSubmit}`, `data-testid="ask-ai-input"` — no `maxLength` prop, which does not exist on `@astryxdesign/core/TextInput`).
        *   `<Button>` (`data-testid="ask-ai-submit-btn"`, `isLoading={loading}`, `isDisabled={loading || question.trim().length < 2}`, `onClick={handleSubmit}`). Pressing Enter while `loading` is `true` is ignored.
        *   `<Banner status="error" container="card" isDismissable onDismiss={() => setError(null)}>` for HTTP/network errors.
        *   Result `<section>` (`data-testid="ask-ai-result"`).
    *   Tracks `requestSeqRef` and an active `AbortController`; aborts in-flight requests and resets state whenever `recordingId` changes or on unmount, discarding aborted or stale responses without updating UI state.
    *   Answer & state rendering:
        *   Render `answer` as a plain React text node (`<p dir="auto" className="whitespace-pre-wrap wl-break-anywhere">`, never Markdown or raw HTML).
        *   Display an AI-verification caption (`"KI-Antwort — anhand des Protokolls prüfen"` / `"AI-generated — verify against transcript"`) on `status === 'answered'`.
        *   Display localized notices for `no_evidence` and `indexing_pending`, and a muted `<Text type="supporting" color="secondary">` caption when `scanned_capped` or `lexical_only` is `true`.
        *   Render clickable citation buttons (`data-testid="ask-ai-citation"`, reusing `.wl-citation-chip` for the timestamp/kind chip): `[HH:MM:SS]` when `timestamp` is present, or localized chunk-kind label (`Zusammenfassung`/`Summary`, `Notizen`/`Notes`, `Folie`/`Slide`, `Entscheidung`/`Decision`, `Aufgabe`/`Action item`, `Thema`/`Topic`, `Transkript`/`Transcript`) when `timestamp` is `null`. Show `recording_title` in archive mode (`!recordingId`), `speaker_label` when present, and 1-line `excerpt`. Clicking invokes `onSelectCitation(citation)`.

#### 13. `worker/src/ui/components/RecordingSidebar.tsx` (Modify)

*   **Type / Scope:** React overview workspace
*   **Proposed Changes:**
    *   Widen `onSelectRecording` prop type to `(id: string, focus?: { offsetSeconds?: number | null; keyframeId?: string | null; section?: 'summary' | 'notes' | null }) => void`.
    *   Render `<AskProtocolBox>` above the recordings list using the component's existing derived locals: `Boolean(token && instance.llmSummaryEnabled && (totalCount > 0 || hasActiveFilter))`.
    *   Pass `providerFilter={providerFilter || undefined}` and `onSelectCitation` mapping `citation` to `onSelectRecording(citation.recording_id, { offsetSeconds: citation.offset_seconds, keyframeId: citation.keyframe_id, section: citation.chunk_kind === 'notes' ? 'notes' : ['summary', 'decision', 'action_item', 'topic'].includes(citation.chunk_kind) ? 'summary' : null })`.

#### 14. `worker/src/ui/components/TranscriptTab.tsx` (Modify)

*   **Type / Scope:** React protocol detail view
*   **Proposed Changes:**
    *   Add `id="protocol-summary"` to the Summary `<section>` (`TranscriptTab.tsx:1542`) and `id="protocol-notes"` to the Notes `<section>` (which already holds `notesSectionRef`). Accept optional `focusSection?: 'summary' | 'notes' | null` prop and add a `useEffect` that scrolls to `#protocol-summary` or expands `notesExpanded` + scrolls `notesSectionRef` / `#protocol-notes` inside `requestAnimationFrame`.
    *   Render `<AskProtocolBox recordingId={recordingId} ...>` at the top of `<VStack gap={4}>` immediately below `{summaryError && ...}` (above `#protocol-summary`) when `isOperator && llmSummaryEnabled && processing === 'completed' && (segments.length > 0 || Boolean(summary) || Boolean(notes?.trim()) || keyframes.length > 0)`.
    *   Wire `onSelectCitation` with explicit ordered precedence:
        1. If `citation.keyframe_id` is set: find the matching `RecordingKeyframe` in `keyframes`; if found, clear `searchQuery` and `selectedSourceFilter`, invoke `requestKeyframeImage(kf)`, and scroll `#keyframe-${kf.id}` into view on the next animation frame (falling back to step 2 if the keyframe is absent).
        2. Else if `citation.offset_seconds != null || citation.timestamp != null`: invoke `jumpToProtocolOffset(citation.offset_seconds ?? undefined, citation.timestamp ?? undefined)`.
        3. Else if `citation.chunk_kind === 'notes'`: call `setNotesExpanded(true)` and scroll `notesSectionRef.current` / `#protocol-notes` into view inside `requestAnimationFrame`.
        4. Else (untimestamped `summary`, `decision`, `action_item`, `topic`, or fallback): scroll `#protocol-summary` into view.

#### 15. `worker/src/ui/App.tsx` & `worker/src/ui/components/MeetingDetailView.tsx` (Modify)

*   **Type / Scope:** React root state, navigation, and detail wrapper
*   **Proposed Changes:**
    *   Add `focusSection` state (`'summary' | 'notes' | null`) in `App.tsx` alongside `focusTimestampSeconds` and `focusKeyframeId`.
    *   Extend `handleOpenRecording(id, focus?)` to set `focusTimestampSeconds`, `focusKeyframeId`, and `focusSection`.
    *   Reset `setFocusSection(null)` in all 5 existing navigation/reset handlers (`onUrlChange`, `onBackToOverview`, `onOpenCalendar`, `onOpenGlossary`, `onDeleted`) so stale section focus cannot carry over between recordings.
    *   Forward `focusSection` through `MeetingDetailView.tsx` into `TranscriptTab.tsx`.

#### 16. `worker/src/ui/components/README.md` (Modify)

*   **Type / Scope:** Directory contract documentation
*   **Proposed Changes:** Add `AskProtocolBox.tsx` to the component catalog, add `askProtocolArchive` to the `../api` side-effects list, and document the gating invariants (`llmSummaryEnabled`, `isOperator`, `totalCount > 0 || hasActiveFilter`).

#### 17. `worker/test/ui-chat-controls.test.ts` (Modify)

*   **Type / Scope:** Headless Playwright Web-UI E2E tests
*   **Proposed Changes:** Add a Playwright E2E test covering the stateless Q&A UI flow (issue #37):
    *   Verify Q&A controls are absent when `llmSummaryEnabled: false` and absent in read-only share-link (`wortlaut-read-...`) mode.
    *   In `RecordingSidebar.tsx`, verify `"Archiv fragen…"` remains visible even when a title filter narrows visible rows to `0`.
    *   Submit an archive question and verify the plain-text answer renders literal Markdown/HTML strings as text (not links or images), the AI-verification caption is visible, and a clickable `[HH:MM:SS]` citation chip (`data-testid="ask-ai-citation"`) navigates to the cited recording.
    *   In `TranscriptTab.tsx` (using a completed recording fixture with `notes: ""` so the Notes section starts collapsed), expand `"Protokoll fragen…"`, verify `recording_id` is sent in `POST /v1/search/ask`, verify clicking a `notes` citation expands and scrolls to `#protocol-notes`, and verify `no_evidence` renders the abstention message.

*   **Phase 3 Checkpoint:** `cd worker && npm run build`, `cd worker && node --import tsx --test test/ui-chat-controls.test.ts`, and `make qa`.

### Verification Plan

*   **Compilation/Build:** `cd worker && npm run build` (Vite UI/Meet/SDK builds and `tsc -p tsconfig.worker.json`).
*   **Static Analysis & Linting:** `make qa` from the repository root (Ruff check/format, Basedpyright, Vulture, TypeScript `tsc --noEmit`, Biome, Knip, Alembic single-head check, Helm lint, Trivy, and worker unit tests).
*   **PostgreSQL Integration Tests:** Run `make test-local` from the repository root. The script starts disposable `postgres:17.12-bookworm` and `rustfs/rustfs:1.0.6` (S3-compatible object store) containers, exports `WORTLAUT_TEST_DATABASE_URL` and `WORTLAUT_TEST_S3_ENDPOINT`, runs `pytest` inside `services/meeting`, and cleans up the containers on exit. For targeted runs against an active `make dev` stack (`.dev/runtime.env`) or manually started containers with `WORTLAUT_TEST_DATABASE_URL` exported, run `cd services/meeting && uv run pytest -q tests/test_rag.py tests/test_mcp.py`.
*   **Web-UI E2E Tests:** `cd worker && node --import tsx --test test/ui-chat-controls.test.ts` (headless Chromium against the built `dist/ui` bundle).

--------------------------------------------------------------------------------

*Drafted with EGM*
