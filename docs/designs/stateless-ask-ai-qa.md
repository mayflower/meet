# ADR: Stateless "Ask AI" Q&A Over Indexed Protocols

- **Status:** Implemented (2026-11-30, [Issue #37](https://github.com/mayflower/wortlaut/issues/37))
- **Scope:** [qa.py](../../services/meeting/src/wortlaut/qa.py), [app.py](../../services/meeting/src/wortlaut/app.py), [llm.py](../../services/meeting/src/wortlaut/llm.py), [rate_limit.py](../../services/meeting/src/wortlaut/rate_limit.py), [AskProtocolBox.tsx](../../worker/src/ui/components/AskProtocolBox.tsx)

## Decision

Provide single-turn, read-only natural-language Q&A in the Web-UI via `POST /v1/search/ask` (over either a single completed recording or the user's accessible archive) without adding conversation tables, SSE streaming, or multi-turn state.

- **Reuse existing Hybrid RAG + LLM primitives:** Retrieve evidence through `search_protocol_chunks()` (backed by [rag.py](../../services/meeting/src/wortlaut/rag.py) and `snowflake-arctic-embed-m-v2.0` 256d MRL + PostgreSQL `tsvector` RRF) and synthesize a grounded JSON answer via `chat_completion_json()` in [llm.py](../../services/meeting/src/wortlaut/llm.py).
- **Server-mapped citations & fail-closed abstention:** Every returned citation is constructed exclusively from server-side retrieved `SearchHit` records (ignoring model-invented IDs or timestamps). If retrieval finds no hits, or synthesis returns `grounded: false` / zero resolvable citations, the endpoint returns `status: "no_evidence"`. If a newly completed recording has not yet been indexed by the 5 s `rag_index_pass`, it returns `status: "indexing_pending"` without mutating PostgreSQL on the HTTP read path.

## Security & Load-Control Invariants

- **Auth & RBAC:** Requires `user_auth` (rejecting `wortlaut-read-...` share tokens with `401` and disallowed OIDC domains with `403`); enforces per-user RBAC and speaker opt-out exclusion identically to `/mcp`.
- **Capability gating & disclosure:** Returns `503` and hides UI controls unless `settings.llm_summary_configured()` is true; `/privacy` discloses external LLM egress.
- **Load bounding:** Protected by `_QA_RATE_LIMITER` (`15 req/min` per principal, `429`) via [rate_limit.py](../../services/meeting/src/wortlaut/rate_limit.py) and a process-wide concurrency guard (`qa_concurrency_slot`, 4 slots, `503`) in [llm.py](../../services/meeting/src/wortlaut/llm.py).
- **Prompt-injection framing:** Retrieved meeting text and user questions are isolated inside explicit untrusted-data delimiters; answers are rendered as plain text (never raw HTML/Markdown links).
