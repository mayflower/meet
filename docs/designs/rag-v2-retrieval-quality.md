# RAG v2: Bilingual Retrieval with CPU-ONNX Models

*   **Author:** Johann-Peter Hartmann (`johannhartmann`)
*   **Status:** Implemented (Phases 0–2 verified)
*   **Date:** 2026-12-02
*   **Tracking Issue:** [mayflower/wortlaut#48](https://github.com/mayflower/wortlaut/issues/48)

--------------------------------------------------------------------------------

## Overview

`wortlaut` runs an embedded hybrid Retrieval-Augmented Generation (RAG) search engine inside the single-process `wortlaut-meeting` container ([`rag.py`](../../services/meeting/src/wortlaut/rag.py)). It serves both MCP `search_protocols` ([`mcp_server.py`](../../services/meeting/src/wortlaut/mcp_server.py)) and stateless Ask AI Q&A ([`qa.py`](../../services/meeting/src/wortlaut/qa.py)) over meeting protocols (structured minutes, decisions, action items, slides, notes, and transcripts). The engine combines PostgreSQL 17 multi-language `tsvector` GIN full-text search with local CPU-ONNX dense embeddings (`Xenova/multilingual-e5-small`, an ONNX INT8 export of `intfloat/multilingual-e5-small`, 384d, stored as `embedding_model="multilingual-e5-small-int8"`) fused via Reciprocal Rank Fusion (RRF), without external `/v1/embeddings` APIs or `pgvector`. When `WORTLAUT_OPENAI_BASE_URL` is configured and `WORTLAUT_ENABLE_RAG_QUERY_EXPANSION=true`, an existing optional helper (`expand_search_query()`, [`rag.py:919`](../../services/meeting/src/wortlaut/rag.py#L919)) may add up to six lexical query synonyms.

Six bottlenecks limit retrieval accuracy in this baseline, particularly when English MCP client queries search German or mixed German/English meeting transcripts. This document specifies **RAG v2**: a 4-pillar, 3-phase (Phase 0 -> Phase 1 -> Phase 2), zero-migration upgrade targeting higher top-5 precision and cross-lingual recall within a CPU-only ONNX latency budget (`p95 < 400 ms` local execution on 2 vCPU), explicit container memory bounds, and permissive open-source licenses (Apache 2.0 / MIT).

## The Problem

Observed retrieval defects in RAG v1 ([`rag.py`](../../services/meeting/src/wortlaut/rag.py)):

1.  **Stopword flooding disables the dense cosine floor ([`rag.py:829-851`](../../services/meeting/src/wortlaut/rag.py#L829-L851), [`rag.py:942-948`](../../services/meeting/src/wortlaut/rag.py#L942-L948), [`rag.py:1009`](../../services/meeting/src/wortlaut/rag.py#L1009))**: `_build_or_disjunction_query()` OR-disjoins up to 12 query tokens of 2+ characters—including common German and English stopwords (`"the"`, `"we"`, `"in"`, `"der"`, `"die"`, `"das"`)—and evaluates them under PostgreSQL's `'simple'` text-search configuration, which has no stopword dictionary. Any natural-language query matches ubiquitous stopwords, populating `lex_ranks` and immediately flipping `min_cos` from `0.65` to `-2.0` (`rag.py:1009`), admitting all top-100 irrelevant dense hits into RRF.
2.  **Context-poor transcript chunks ([`rag.py:667`](../../services/meeting/src/wortlaut/rag.py#L667), [`rag.py:726`](../../services/meeting/src/wortlaut/rag.py#L726))**: Transcript windows are embedded only as `[Title | Speakers | Time] + raw dialog`. Real meetings rely on pronouns and implicit references (*"Yes, let's ship that by Friday"*). Without the active topic embedded alongside the text, bi-encoders cannot bind those turns to the subject under discussion.
3.  **Cross-lingual ceiling of `multilingual-e5-small` (2024, 118M params)**: On public multilingual retrieval benchmarks (MTEB / MIRACL), `multilingual-e5-small` scores below newer compact multilingual encoders on cross-lingual and paraphrased queries, and its compressed cosine distribution (`VECTOR_ONLY_MIN_COSINE = 0.65`) produces false negatives when lexical search returns zero hits.
4.  **Glossary expansion bypasses the dense arm ([`rag.py:917`](../../services/meeting/src/wortlaut/rag.py#L917), [`rag.py:990`](../../services/meeting/src/wortlaut/rag.py#L990))**: `expand_query_with_local_glossary()` ([`glossary.py:562-603`](../../services/meeting/src/wortlaut/glossary.py#L562-L603)) resolves domain aliases to canonical terms (and vice versa for phonetic ASR misspellings), but only the lexical `tsvector` arm receives expanded terms—`embed_texts([q_clean])` embeds only the raw cleaned query (`q_clean`, whitespace-normalized input).
5.  **Unweighted rank-only fusion ([`rag.py:1022-1049`](../../services/meeting/src/wortlaut/rag.py#L1022-L1049))**: RRF sums rank positions (`1 / (60 + rank)`) equally across unstructured `transcript` fragments and curated `decision`/`action_item`/`summary`/`topic`/`slide`/`notes` chunks.
6.  **Chunk-size trade-off causing extra MCP `get_transcript` calls**: 900-character (~60 s) transcript chunks mix multiple sub-topics inside one vector (hurting dense precision), yet a single returned hit often lacks an adjacent turn, causing MCP clients to fetch full transcripts via `get_transcript`.

## Goals

*   **Higher Top-5 Precision & Cross-Lingual Recall**: Achieve at least **`+12%` relative `NDCG@5`** improvement over the Phase 0 baseline on held-out paraphrased and English<->German queries across MCP `search_protocols` and Ask AI (`POST /v1/search/ask`), with **`0` regression** on exact-entity queries and non-regressing False-Positive Rate on negative queries.
*   **Zero External Dependencies or Schema Migrations**: Reuse existing `protocol_chunks` (`embedding_model`, `embedding_dim`, `embedding` `BYTEA`, `search_tsv` GIN in [`models.py`](../../services/meeting/src/wortlaut/models.py#L480-L507)) and versioned `protocol_meta["rag_indexed_model"]` for zero-downtime background re-indexing.
*   **CPU-Only Footprint, Memory Bounds & Permissive Licensing**: Bundled ONNX artifacts must be Apache 2.0 or MIT licensed, ungated on Hugging Face, pinned to immutable commit SHAs, and SHA-256 verified at build time. Local query execution (excluding optional external OpenAI `expand_search_query()`) must stay within **`p95 < 400 ms` on 2 vCPU**, with container RSS bounded at **`<= 1.1 GiB` steady-state** and **`<= 1.5 GiB` peak** inside single-process `wortlaut-meeting`.
*   **Fewer Redundant MCP Tool Calls**: Return focused hits with bounded neighbor-turn context ("Small-to-Big") so MCP clients can answer directly from `search_protocols` without fetching full transcripts.
*   **Evidence-Driven Rollout**: Build a deterministic offline bilingual evaluation harness with disjoint calibration (dev) and held-out (test) splits first (Phase 0), and gate Phases 1 and 2 on measured metrics.

## Non-Goals

*   **Adding `pgvector` or external vector databases**: Storing `float16` `BYTEA` vectors in PostgreSQL and scoring them with NumPy avoids database extensions; `30,000 × 256d` `float16` vectors occupy `15 MB` and score in `< 4 ms` on 2 vCPU.
*   **Bundled CPU cross-encoder reranking (deferred)**: Adding a second ONNX model (`mmarco-mMiniLMv2`) would require persisting `chunk.header` via a schema migration (otherwise the reranker loses Pillar 1 context and drops title-only hits), architecture-specific `TARGETARCH` ONNX packaging (`avx2` vs `arm64`), and `+300–600 MB` RAM. A CPU reranker will only be evaluated in a separate RFC if Phases 1 + 2 fail the Phase 0 held-out gate.
*   **Multi-model runtime registry**: `wortlaut-meeting` ships one pinned default bi-encoder; automatic rolling backfill removes any runtime need to co-host multiple models or Qwen3 `last_token` pooling hooks.
*   **Per-chunk LLM contextualization at index time**: Generating LLM summaries per chunk would add one LLM call per transcript chunk, violate `WORTLAUT_ENABLE_LLM_SUMMARY=false` defaults, and widen the indirect prompt-injection surface.
*   **GPU-required embedding models**: Embedding remains CPU-only inside `wortlaut-meeting` (keeping GPU resources optional and dedicated to `wortlaut-asr`).
*   **Changing `wortlaut`'s RBAC, privacy, or retention semantics**: SQL RBAC pre-filtering (`allowed_rec_ids`), opted-out speaker exclusion, `#pause` off-the-record isolation (chat-triggered recording pauses stored in `Attempt.diagnostics`), `<untrusted_meeting_data>` output wrapping, and 30-day purge remain unchanged.

## Critical User Journeys (CUJs)

### CUJ 1: Cross-Lingual MCP Search with Bounded Neighbor Context
*   **Given**: A German architecture meeting has been indexed under RAG v2 with a `#pause` off-the-record interval in the middle of the call.
*   **When**: An authorized MCP client invokes `search_protocols` with an English paraphrased query matching a decision discussed right after a pronoun-heavy exchange.
*   **Then**: The relevant transcript chunk ranks in the top 5, includes indented before/after neighbor lines from the same pause-free span within `<= 24 KB` total payload wrapped in `<untrusted_meeting_data>`, and never includes text across the `#pause` boundary or from opted-out speakers.

### CUJ 2: Negative Query Abstention in Ask AI
*   **Given**: A workspace with 20 indexed meetings covering infrastructure topics, none mentioning payroll policy.
*   **When**: A user submits *"What was decided about payroll bonuses?"* to `POST /v1/search/ask`.
*   **Then**: Stopword-filtered lexical search returns zero hits, the independent dense cosine floor rejects unrelated vectors, and Ask AI abstains cleanly instead of hallucinating from low-similarity chunks.

### CUJ 3: Zero-Downtime Rolling Backfill After Upgrade
*   **Given**: 200 completed recordings indexed with legacy `multilingual-e5-small-int8` (384d) rows and an active `RollingUpdate` deploying Phase 2 (`arctic-embed-m-v2-int8-256d:v2`).
*   **When**: Users run `search_protocols` while `rag_index_batch()` re-indexes legacy recordings in the background under a PostgreSQL advisory lock.
*   **Then**: Lexical `tsvector` search returns hits across 100% of recordings immediately with zero schema migrations or shape-mismatch errors; dense queries scan only rows matching `active_model` and expand seamlessly to full coverage as backfill completes.

## Open Questions

1.  **Ask AI `context_window` follow-up**: Phase 1 ships Ask AI with `context_window=0` so `qa.py` keeps `_MAX_EVIDENCE_CHARS = 9500` and 240-char citation excerpts untouched. Should a follow-up enable `context_window=1` for Ask AI if Phase 0 shows pronoun-resolution gains for `qa.py`?
2.  **Optional `llm_expanded` in `dense_query`**: Phase 1 keeps optional OpenAI `llm_expanded` synonyms exclusively in the lexical arm. Does adding up to 2 `llm_expanded` terms to `dense_query` improve or hurt paraphrased recall on the Phase 0 dev split?

## Technical Architecture (RAG v2 Pipeline)

Pillars 1, 2, and 4 ship in **Phase 1** (zero model/image changes); Pillar 3 ships in **Phase 2** (bi-encoder swap). See [Phased Implementation Plan](#phased-implementation-plan) for exact file and test plans.

```mermaid
flowchart TB
    subgraph IDX["Indexing Time (Background Pass Outside DB Write Locks)"]
        direction LR
        EXP["export_data() + summary.topics"] --> CHUNK["Pillar 1: 600c Transcripts + Topic Header<br/>+ Index Gap Across #pause / Opt-Out"]
        CHUNK --> BI_P["Pillar 3: Arctic Embed M v2.0 INT8<br/>(CLS, 256d MRL, passage_prefix='')"]
        CHUNK --> TSV["PostgreSQL tsvector<br/>Weight A Header, Weight B Content"]
    end

    PG[("PostgreSQL 17: protocol_chunks<br/>(GIN search_tsv + float16 BYTEA)")]

    BI_P --> PG
    TSV --> PG

    subgraph QRY["Query Time (MCP search_protocols & Ask AI)"]
        direction TB
        Q["User Query (q_clean)"] --> RBAC["Materialize allowed_rec_ids<br/>(SQL RBAC Pre-Filter Once)"]
        Q --> GLOS["Local Glossary (Split Canonical vs. Alias)<br/>+ Optional OpenAI expand_search_query()"]
        RBAC --> LEX["Pillar 2 Lexical Arm (Top 100)<br/>Stemmed DE/EN OR + Exact 'simple'"]
        GLOS --> LEX
        GLOS --> BI_Q["Pillar 2 Query Vector:<br/>'query: ' + User Query + Canonical Terms (<=4)"]
        RBAC --> VEC["Pillar 2/3 Dense Arm (Top 100)<br/>256d float16 Dot Product + Independent Floor"]
        BI_Q --> VEC
        LEX --> RRF["Pillar 2: Post-Fetch Kind-Weighted RRF<br/>+ Per-Recording Diversity Cap (<=3)"]
        VEC --> RRF
        RRF --> EXPAND["Pillar 4: Small-to-Big Neighbor Context<br/>(Single IN Query, MCP <= 24 KB)"]
        EXPAND --> OUT["Ranked SearchHits (MCP / Ask AI)"]
    end

    PG --> LEX
    PG --> VEC
    PG --> EXPAND
```

### Pillar 1: Metadata-Based Contextual Chunking (`rag.py`)

Reuse `summary.topics` already present in `export_data()` ([`exports.py:1261-1376`](../../services/meeting/src/wortlaut/exports.py#L1261-L1376)) with **zero additional LLM calls**:

*   **Topic-Only Enrichment in `chunk.header`**:
    *   Extract sorted `(offset_seconds, title)` markers from `summary.topics`, skipping entries where `offset_seconds is None` (as in existing fixtures) or `_offset_in_pause(offset_seconds, pauses)` is true.
    *   For each `transcript` chunk starting at `w_start`, resolve the active topic: the latest topic with `offset_seconds <= w_start + 15.0` (initial default, calibrated on Phase 0 dev split) that does not cross a `#pause` boundary (`not _pause_between(t_off, w_start, pauses)`), falling back to the nearest topic within `±120 s` that likewise crosses no `#pause` boundary.
    *   Truncate the topic label to `<= 80` single-line characters and format `chunk.header` as `[Title | Topic: <topic> | Speakers | HH:MM:SS]`, falling back to `[Title | Speakers | HH:MM:SS]` when `WORTLAUT_ENABLE_LLM_SUMMARY=false` or no topic matches.
    *   `visual_context.view` (slides) is intentionally **not** copied into transcript headers: slides already have dedicated `chunk_kind="slide"` rows bound by `keyframe_id`, so copying slide text into transcript chunks (`keyframe_id=NULL`) would break synchronous single-slide deletion (`DELETE /v1/recordings/{id}/keyframes/{kf_id}`, [`app.py:2740-2743`](../../services/meeting/src/wortlaut/app.py#L2740-L2743)). `calendar_agenda` is likewise excluded because it is untrusted external calendar text (`TB-1`) absent from `export_data()`, and repeating it at weight `A` on every chunk would widen `T1` retrieval poisoning.
    *   Deployments running with the default `WORTLAUT_ENABLE_LLM_SUMMARY=false` keep the standard header and still gain from shorter transcript windows, the lexical stopword/cosine-floor fix, canonical glossary dense expansion, Kind-Weighted RRF, Small-to-Big neighbor context, and the Phase 2 bi-encoder upgrade.
*   **Shorter Transcript Windows**:
    *   Keep `_MAX_CHUNK_CHARS = 900` for structured chunks (`summary`, `notes`, `decision`, `action_item`, `topic`, `slide`) in `_split_long_text()` and `_split_notes_markdown()`.
    *   Introduce `_MAX_TRANSCRIPT_CHUNK_CHARS = 600` (initial default; calibrated on Phase 0 dev split alongside `_MAX_WINDOW_SECONDS = 45.0`, `_SILENCE_SPLIT_MIN_CHARS = 200`, `_MAX_OVERLAP_TURN_CHARS = 150`) and apply it in both `group_transcript_turns(span_segments, max_turn_chars=_MAX_TRANSCRIPT_CHUNK_CHARS)` ([`rag.py:649`](../../services/meeting/src/wortlaut/rag.py#L649)) and `_pack_span_turns()` ([`rag.py:402-458`](../../services/meeting/src/wortlaut/rag.py#L402-L458)).
    *   Hard `#pause` and opted-out speaker boundaries remain enforced: no chunk and no overlap ever crosses an off-the-record pause window.

### Pillar 2: Lexical Stopword Fix, Independent Dense Floor, Canonical Glossary Dense Query & Kind-Weighted RRF (`rag.py`, `glossary.py`)

*   **Fix `'simple'` Stopword Flooding in Lexical OR-Disjunction**:
    *   Keep `websearch_to_tsquery` over `('simple', 'german', 'english')` for the exact user query `q_clean` and for explicit glossary terms/identifiers (preserving exact matches on ticket IDs like `PROJ-270`, acronyms, and product names).
    *   Evaluate raw natural-language OR-disjunction tokens (`_build_or_disjunction_query(q_clean, ...)`) **only** under stemmed `'german'` and `'english'` text-search configurations (which strip stopwords), stopping `'simple'` from matching common stopwords on every query.
*   **Independent Dense Cosine Floor**:
    *   Enforce a calibrated minimum cosine similarity floor on the top-100 dense candidates **independently** of whether `lex_ranks` is non-empty (replacing `min_cos = VECTOR_ONLY_MIN_COSINE if not lex_ranks else -2.0` at [`rag.py:1009`](../../services/meeting/src/wortlaut/rag.py#L1009) with a calibrated dense admission floor and a stricter vector-only floor, tuned on the Phase 0 dev split).
*   **Canonical-Only Glossary Terms in Dense Query**:
    *   `expand_query_with_local_glossary()` ([`glossary.py:562-603`](../../services/meeting/src/wortlaut/glossary.py#L562-L603)) is bidirectional: it maps query aliases to canonical terms **and** canonical terms to misspelled phonetic ASR aliases.
    *   Split its output (reusing `_phrase_in_query()`, `glossary.py:555`) into `(canonical_from_aliases, aliases_from_canonical)`.
    *   Construct `dense_query = q_clean` if `not canonical_from_aliases` else `f"{q_clean} ({', '.join(canonical_from_aliases[:4])})"` (capped at 4 canonical terms to limit query drift). Keep bidirectional aliases and optional OpenAI `llm_expanded` (up to 6 synonyms from `expand_search_query()`) exclusively in the lexical arm.
*   **Post-Fetch Kind-Weighted RRF (when `kind == "all"`)**:
    *   Both lexical and dense arms retrieve up to `100` ranked candidates (`LIMIT 100`).
    *   After loading `ProtocolChunk` rows ([`rag.py:1035-1041`](../../services/meeting/src/wortlaut/rag.py#L1035-L1041)) and before sorting and applying the existing per-recording diversity cap (`<= 3` hits per recording when `recording_id is None`, [`rag.py:1051-1066`](../../services/meeting/src/wortlaut/rag.py#L1051-L1066)), multiply `rrf_scores[chunk.id]` by `kind_weight` (calibrated on the Phase 0 `dev` split; initial `1.20`/`1.10` over-boosted summaries against the ~6.5% RRF rank spread and starved `transcript` hits, so `dev` calibration selected gentle tie-breaking multipliers) when `eff_kind == "all"`:
        *   `decision`, `action_item`, `summary`: `1.03`
        *   `topic`, `slide`, `notes`: `1.01`
        *   `transcript`: `1.00`
    *   Store the resulting weighted score in `SearchHit.rrf_score`. When `eff_kind != "all"`, weights are neutral (`1.0`).

### Pillar 3: Bi-Encoder Upgrade — `Snowflake/snowflake-arctic-embed-m-v2.0` (ONNX INT8, 256d MRL) (`rag.py`, `settings.py`, `Dockerfile`)

Replace `Xenova/multilingual-e5-small` (`118M` params, `384d`, `512` tokens) with **`Snowflake/snowflake-arctic-embed-m-v2.0`** (`305M` total / `113M` non-embedding params, Apache 2.0, ungated Hugging Face repo):

*   **Single-Model Configuration (No Multi-Model Runtime Registry)**:
    *   Parameterize `_OnnxEmbedder` with clean module constants for the active model (usable offline by `eval_rag.py` for A/B comparison without keeping a multi-model production registry):
        *   `EMBEDDING_MODEL_ID = "arctic-embed-m-v2-int8-256d:v2"` (Phase 1 first bumps the legacy tag to `"multilingual-e5-small-int8:v2"` so Phase 1 backfills immediately)
        *   `pooling = "cls"` (`hidden[:, 0]`, vs `"mean"` for legacy `e5-small`)
        *   `query_prefix = "query: "`, `passage_prefix = ""` (no prefix on passages per Snowflake model card; `embed_texts(..., *, role: Literal["query", "passage"])` maps role to prefix)
        *   `EMBEDDING_DIM = 256` (Matryoshka Representation Learning slice `vec[:, :256]` followed by L2 re-normalization)
        *   `max_length = 512` (covers 600–900 char chunks while bounding CPU inference latency)
        *   `pad_token = "<pad>"` (verified in `tokenizer_config.json`; raise `RuntimeError` if `token_to_id(pad_token)` is `None` rather than silently falling back to ID `0` (`<s>`))
*   **Storage & Vector Scan Horizon**:
    *   256d `float16` `BYTEA` shrinks per-chunk vector storage from `768` bytes to **`512` bytes** (-33% DB size, transfer, and NumPy work), with higher reported German and English retrieval scores than 384d `e5-small` (to be verified for the INT8 256d MRL build on the Phase 0 evaluation set).
    *   Because 600-char transcript windows increase chunk counts per recording by ~1.5–1.7×, increase `MAX_VECTOR_SCAN_CHUNKS` from `20_000` to **`30_000`** in Phase 2 (keeping the exact same `15 MB` scan transfer/RAM budget at 256d as `20,000 × 384d`, offsetting the temporary ~35% Phase 1 recency-horizon reduction).
*   **Cosine Threshold Recalibration**:
    *   `snowflake-arctic-embed-m-v2.0` has a wider cosine distribution than `e5-small` (relevant hits typically score `0.30–0.55`). Calibrated on the Phase 0 `dev` split: `VECTOR_ONLY_MIN_COSINE = 0.30` and `HYBRID_MIN_COSINE = 0.25`.
*   **Memory Budget, CPU Bounds & Backfill Dynamics**:
    *   Replacing 118 MB `e5-small` with 311 MB `snowflake-arctic-embed-m-v2.0` INT8 raises steady-state `wortlaut-meeting` RSS to ~850 MiB–1.1 GiB. Reduce `_EMBED_BATCH_SIZE` (`32 -> 16`), cap background indexing contention (single lightweight inference lock or `intra_op_num_threads=1` for background batches so interactive queries are not starved), and bump container memory requests to `1Gi`–`1.5Gi` (`deploy/dev/meeting.yaml`, `charts/wortlaut/templates/workloads.yaml`).
    *   `rag_index_batch()` runs via the periodic 5 s `processing_loop` (`rag_index_pass()`) outside PostgreSQL row write locks (fetching snapshots, running ONNX inference, then taking `FOR UPDATE SKIP LOCKED` only for the brief commit). Guard `rag_index_batch()` with `pg_try_advisory_lock` so Kubernetes `RollingUpdate` (`maxSurge: 1`) pods never ping-pong re-index the same recordings.
    *   During backfill, dense search filters `embedding_model == active_model` and `embedding_dim == EMBEDDING_DIM`, so un-migrated rows are skipped by the vector arm while lexical `tsvector` search covers 100% of recordings immediately. Expect **~20–45 minutes** on 2 vCPU to backfill ~20,000 chunks (~200 typical recordings).
*   **Pinned Supply-Chain Artifacts (`services/meeting/Dockerfile`)**:
    *   Hugging Face repository: `Snowflake/snowflake-arctic-embed-m-v2.0` (Apache 2.0, ungated), commit SHA `95c2741480856aa9666782eb4afe11959938017f`:
        *   `onnx/model_quantized.onnx` (310,916,060 bytes, SHA-256 `03d923bb1850ebdccb068e2f3abd8aa43fe81c50d07d037ef103fe3d0fb78e3b`) -> `/app/models/arctic-embed-m-v2-int8/model_quantized.onnx`
        *   `tokenizer.json` (17,083,009 bytes, SHA-256 `f1cc44ad7faaeec47241864835473fd5403f2da94673f3f764a77ebcb0a803ec`) -> `/app/models/arctic-embed-m-v2-int8/tokenizer.json`
    *   Verify ONNX Runtime execution on both `linux/amd64` and `linux/arm64` during Phase 2 CI/release validation.

### Pillar 4: Small-to-Big Neighbor Context Expansion (`rag.py`, `mcp_server.py`)

With 600-character transcript chunks, a single hit can end immediately before the answer or decision:

*   **Index-Time `#pause` & Opt-Out Isolation (Zero Extra Query Joins)**:
    *   `pause_windows` and `opted_out_windows` are not persisted on `ProtocolChunk` or `Recording` (deriving them at query time would require loading `Attempt.diagnostics` and `AudioStream` rows).
    *   Instead, `build_protocol_chunks()` inserts a **`+1` `chunk_index` gap** (advancing by `+2` instead of `+1`) whenever starting a new pause-free/opt-out-free transcript span and between non-transcript chunks and transcript chunks. Because `ProtocolChunk` enforces only `UniqueConstraint("recording_id", "chunk_index")`, `(recording_id, chunk_index ± 1)` with `chunk_kind == "transcript"` mathematically cannot cross a `#pause` or opt-out boundary.
*   **Single Bounded Query & Concurrent Re-Index Guard**:
    *   Add `context_window: int = 0` to `search_protocol_chunks()` (server-side parameter only; MCP `search_protocols` schema keeps `"additionalProperties": False`). MCP `search_protocols` passes `context_window=1`; Ask AI (`app.py:2547`) keeps `context_window=0` initially.
    *   For the final selected `<= limit` `transcript` hits (at most 30 rows), issue **one** bounded `IN (...)` query fetching `(recording_id, chunk_index ± 1)` where `chunk_kind == "transcript"` and `embedding_model == active_model` (preventing cross-layout mismatches if `rag_index_batch()` commits concurrently under `READ COMMITTED`).
    *   Verify temporal continuity (`prev.end_seconds <= hit.start_seconds + overlap_tol` and `hit.start_seconds - prev.end_seconds <= 15.0` s; symmetrically for `next`) and deduplicate the single overlapping boundary turn line (`_pack_span_turns()`) when building neighbor strings.
*   **`SearchHit` & Payload Budget Contract**:
    *   Add defaulted optional fields `context_before: str | None = None` and `context_after: str | None = None` to `SearchHit` (`rag.py:111-126`) so `hit.content` is never mutated (preserving Ask AI `_citation_from_hit()` excerpts and existing `SearchHit(...)` constructors in tests).
    *   In `mcp_server.py`, render neighbor snippets as indented context lines around each hit and enforce a deterministic `<= 24,000` char payload cap (reusing `_MAX_TRANSCRIPT_PAGE_CHARS = 24_000`, [`mcp_server.py:90`](../../services/meeting/src/wortlaut/mcp_server.py#L90)): if output would exceed 24,000 chars, drop neighbor context lines first (starting from the lowest-ranked hits) before dropping trailing hits.

## Offline Evaluation Harness (Phase 0)

Before changing retrieval code or models in production, build a deterministic offline evaluation harness (`services/meeting/scripts/eval_rag.py` + `services/meeting/tests/fixtures/rag_eval_set.json`):

*   **Corpus**: 15–25 synthetic or anonymized German, English, and mixed German/English meetings covering architecture reviews, standups, customer calls, decisions, action items, slides, notes, `#pause` windows, and realistic ASR-noise perturbations (phonetic typos, disfluencies, German compound splits).
*   **Disjoint Splits (No Calibration Leakage)**:
    *   **Calibration (`dev`) split**: ~40–50 queries used to tune `vector_only_min_cosine`, hybrid dense floor, `kind_weight`, and window bounds.
    *   **Held-out (`test`) split**: `>= 100` queries (`>= 20` per bucket) used strictly for pass/fail promotion gating:
        1.  **Exact entities & jargon** (product names, ticket IDs, glossary aliases) — `0` regression required.
        2.  **Paraphrased conceptual queries** (zero exact keyword overlap).
        3.  **Cross-lingual queries** (English queries targeting German transcripts and vice versa).
        4.  **Pronoun / dialog follow-up queries** (answers depending on active topic or neighbor context).
        5.  **Negative / unanswerable queries** (must return empty hits or stay at/below baseline False-Positive Rate).
*   **Chunk-Size-Invariant Ground Truth**: Judgments in `rag_eval_set.json` match via stable predicates `(recording_key, chunk_kind, expected_substrings_or_offset_range)` rather than `chunk_index`, so Phase 0 (900c chunks) and Phases 1–2 (600c chunks) are evaluated on identical ground truth.
*   **Runtime & Metrics**: Connects to PostgreSQL 17 via `WORTLAUT_TEST_DATABASE_URL` in an isolated temporary schema (reusing the `conftest.py:76-102` Alembic bootstrap), accepts `--embedding-model-dir` and `--baseline-out`, runs under `OMP_NUM_THREADS=2` with warmup + repeated timing, and reports binary/graded `NDCG@5`, `Recall@5`, `MRR@10`, False-Positive Rate on negative queries (fraction of negative queries returning `>= 1` hit), `p50`/`p95` local CPU latency (ms), and steady-state/peak RSS (`resource.getrusage`).
*   **Promotion Gate (Held-Out Test Split)**:
    *   Phases 1 + 2 combined target: **`>= +12%` relative `NDCG@5`** gain over the Phase 0 baseline on paraphrased + cross-lingual buckets, **`0` regression** on exact-entity queries, negative-query False-Positive Rate at or below baseline, local **`p95 < 400 ms`** on 2 vCPU, and steady-state RSS `<= 1.1 GiB` / peak RSS `<= 1.5 GiB`.
    *   **Measured Held-Out Results (`OMP_NUM_THREADS=2`, `linux/arm64`)**: `paraphrased + cross_lingual` `NDCG@5` improved from `0.7554` -> **`0.8495` (`+12.46%` rel)** (`Recall@5`: `0.8500` -> `0.9750`), `exact_entity` `NDCG@5` `0.9815` -> `1.0000`, `negative` FPR `1.0000` -> `0.6500`, local `p50`/`p95` `24.4`/`35.0 ms`, RSS `1111`/`1109 MiB`.

## Alternatives Considered

*(Pillars 2 and 4 extend existing PostgreSQL `tsvector` and `protocol_chunks` structures directly without introducing alternative search engines or schema changes.)*

### Alternative A: `Qwen/Qwen3-Embedding-0.6B` as Default Bi-Encoder

*   **Pros**: Top-tier multilingual MTEB retrieval scores among sub-1B Apache 2.0 models (32k context, Matryoshka).
*   **Cons**: ~596M parameters (adding ~300–600 MB to the `wortlaut-meeting` Docker image), ~1.5–2× slower on CPU than `snowflake-arctic-embed-m-v2.0`, requires causal `last_token` pooling and `<|endoftext|>` padding, and adds unnecessary complexity for a single-model image.
*   **Decision**: Rejected for the default CPU image; `snowflake-arctic-embed-m-v2.0` (256d MRL) fits the latency and RSS budget cleanly.

### Alternative B: `google/embeddinggemma-300m`

*   **Pros**: High multilingual retrieval scores at 308M parameters with a small ONNX footprint.
*   **Cons**: Distributed under Gemma Terms of Use in a gated Hugging Face repository, incompatible with unauthenticated AGPL-3.0 Dockerfile builds.
*   **Decision**: Rejected.

### Alternative C: Bundled CPU Cross-Encoder Reranker (`mmarco-mMiniLMv2-L12-H384-v1` / `bge-reranker-v2-m3` / `jina-reranker-v2`)

*   **Pros**: Joint `(query, passage)` cross-attention can further improve top-5 ranking when bi-encoder recall already surfaces the target chunk.
*   **Cons**: Jina v2 uses non-permissive licensing (`CC-BY-NC-4.0`); `bge-reranker-v2-m3` (568M) exceeds CPU latency budgets; even compact `mmarco-mMiniLMv2` requires a `header TEXT` migration (since `ProtocolChunk` does not store `header`), arch-specific `TARGETARCH` ONNX packaging (`avx2` vs `arm64`), and +300–600 MB RAM in the single-process container—while both consumers (`search_protocols` and `qa.py`) are LLMs that already read the top ~10 hits.
*   **Decision**: Deferred to `Non-Goals`; reconsider only in a dedicated RFC if Phases 1 + 2 miss the Phase 0 held-out gate.

### Alternative D: LLM-Generated Contextual Prefixes per Chunk

*   **Pros**: Can summarize arbitrary dialog context even when `summary.topics` is absent.
*   **Cons**: Requires one LLM call per transcript chunk, breaks `WORTLAUT_ENABLE_LLM_SUMMARY=false` defaults, increases indexing latency/cost, and widens the `T1 -> T6` indirect prompt-injection surface ([`docs/security-threat-model.md`](../security-threat-model.md)).
*   **Decision**: Rejected in favor of metadata-based contextual chunking using existing `summary.topics`.

--------------------------------------------------------------------------------

## Risks & Mitigations (Security, Performance & Operations)

Security identifiers below reference [`docs/security-threat-model.md`](../security-threat-model.md): `T1` (indirect prompt injection / retrieval poisoning), `T4` (CPU/memory exhaustion), `T6` (untrusted meeting output escalation), and the OWASP AIVSS / CSA MAESTRO server-side 5-factor invariant (`AoA = 0.0`, `TU = 0.0`, `SM = 0.0`, `GDP = 0.0`, `MAI = 0.0`).

| Risk / Limit | Failure Mode or Attack Surface | Mitigation |
| :--- | :--- | :--- |
| **Miscalibrated cosine floor or stopword regression** | Reusing `0.65` with `snowflake-arctic-embed-m-v2.0` drops valid vector-only hits; overly aggressive stopword filtering could miss short exact identifiers. | Calibrate both the hybrid dense floor and `VECTOR_ONLY_MIN_COSINE` on the Phase 0 dev split; keep `'simple'` active for exact phrases, identifiers, and glossary terms; gate on `0` exact-entity regression on held-out test split. |
| **Container RAM / RSS growth & CPU contention (`T4`)** | 311 MB `snowflake-arctic-embed-m-v2.0` INT8 co-residing with FastAPI, Silero VAD, and YuNet in 1 worker risks OOM against `512Mi` dev requests or CPU starvation during background backfill. | Enforce steady-state `<= 1.1 GiB` / peak `<= 1.5 GiB` RSS gate in Phase 0/2; bump `deploy/dev/meeting.yaml` and Helm memory requests to `1Gi–1.5Gi`; lower `_EMBED_BATCH_SIZE` (`32 -> 16`); serialize/cap background indexing threads so interactive queries take priority. |
| **Backfill dense-recall window & RollingUpdate race** | During the 20–45 min Phase 2 backfill, un-migrated recordings rely on lexical-only search; concurrent `RollingUpdate` (`maxSurge: 1`) pods could ping-pong re-index the same rows. | Version `rag_indexed_model` (`:v2`), guard `rag_index_batch()` with `pg_try_advisory_lock`, verify lexical search covers 100% of recordings during mixed-model DB state, and verify safe reverse backfill on rollback. |
| **Docker image growth & supply-chain integrity** | Replacing 118 MB `e5-small` with 311 MB `snowflake-arctic-embed-m-v2.0` adds ~195 MB to `wortlaut-meeting`; unverified weights pose supply-chain risk. | Pin exact HF commit SHA (`95c27414...`) and SHA-256 digests in [`services/meeting/Dockerfile`](../../services/meeting/Dockerfile); keep `ARG WORTLAUT_FETCH_EMBEDDING_MODEL=1`; preserve `chmod -R a+rX` for `USER 10001`; verify zero HIGH/CRITICAL Trivy CVEs via `make qa`. |
| **Cross-pause or opted-out leakage in Small-to-Big** | Neighbor chunk lookup including text across a `#pause` window, an opted-out speaker span, another recording, or a concurrent re-index layout. | Insert a `+1` `chunk_index` gap at index time across every `#pause` and opt-out boundary; query-time lookup enforces `recording_id`, `chunk_kind == "transcript"`, `embedding_model == active_model`, and `<= 15.0` s gap; opted-out speakers remain excluded at chunk build time. |
| **Topic header or glossary alias drift** | Misaligned topic labels or misspelled ASR aliases entering `dense_query` degrading precision. | Guard topic fallback with `_pause_between()` and `<= 80` char cap; feed strictly canonical `alias -> canonical` terms (max 4) into `dense_query`; keep bidirectional aliases lexical-only. |
| **Tenant isolation or prompt-injection escalation (`T1` / `T6`)** | Neighbor expansion or new model paths leaking cross-tenant chunks or unescaped meeting text into LLM prompts. | Zero *new* server-side LLM calls (`AoA = 0.0`, `TU = 0.0`, `SM = 0.0`, `GDP = 0.0`, `MAI = 0.0`); neighbor expansion runs after SQL RBAC (`allowed_rec_ids`); outputs stay wrapped in `<untrusted_meeting_data>`; update MAESTRO L1/L2 and `T4` sections in `docs/security-threat-model.md`. |

**Rollback & Feature-Flag Contract**:
*   **Phase 1 rollback**: Reverting the image restores legacy `EMBEDDING_MODEL_ID = "multilingual-e5-small-int8"`, causing `rag_index_batch()` to re-index `:v2` recordings back automatically without schema changes.
*   **Phase 2 rollback**: Reverting the image (or pointing `WORTLAUT_EMBEDDING_MODEL_DIR` at an `e5-small` directory with matching build) safely filters dense scans by `(embedding_model, embedding_dim)` and backfills `256d -> 384d` rows automatically with zero shape crashes; lexical search remains live throughout.

--------------------------------------------------------------------------------

## Phased Implementation Plan

Phases 1 and 2 are independently shippable and gated on the Phase 0 evaluation harness plus repository checks (`make lint`, `make test-local`, and `make qa` whenever Dockerfiles, Helm charts, or model assets change). Note: Ask AI tests reside in `services/meeting/tests/test_rag.py` and `services/meeting/tests/test_ai_security.py` (there is no `test_qa.py`).

### Phase 0: Bilingual Evaluation Harness & Baseline

*   **Files**:
    *   `Create: services/meeting/tests/fixtures/rag_eval_set.json`
    *   `Create: services/meeting/tests/fixtures/rag_eval_baseline.json`
    *   `Create: services/meeting/scripts/eval_rag.py`
    *   `Modify: Makefile`
    *   `Modify: .pre-commit-config.yaml`
*   **Changes**:
    1.  Define `rag_eval_set.json` with `corpus` (15–25 anonymized/synthetic DE, EN, and mixed DE/EN meetings including `#pause` windows, topics, decisions, action items, slides, and ASR-noise perturbations) and disjoint `dev` (~40–50 queries) + `test` (`>= 100` queries, `>= 20` per bucket across the 5 buckets) query arrays using chunk-size-invariant matching predicates (`recording_key`, `chunk_kind`, `expected_substrings` / `offset_range`).
    2.  Implement `eval_rag.py` connecting to PostgreSQL 17 via `WORTLAUT_TEST_DATABASE_URL` in a temporary schema (Alembic `upgrade head`, dropped on exit), supporting `--split dev|test|all`, `--embedding-model-dir`, `--model-profile e5|arctic` (harness-only A/B switch), `--baseline-out`, and `OMP_NUM_THREADS=2` timing; report `NDCG@5`, `Recall@5`, `MRR@10`, False-Positive Rate on negative queries, `p50`/`p95` local CPU latency (ms), and steady-state/peak RSS.
    3.  Add `scripts` to Ruff lint targets in `Makefile` (`L69-70`) and `.pre-commit-config.yaml` (`L92, L99`) (permitting CLI `print` via per-file `T20` ignore if needed).
    4.  Run `eval_rag.py` offline against RAG v1 (`Xenova/multilingual-e5-small`) and record baseline metrics in `rag_eval_baseline.json`.
*   **Tests**:
    *   Verify `rag_eval_set.json` schema integrity and disjoint `dev`/`test` query IDs; confirm deterministic identical metric output across two consecutive runs of `eval_rag.py`.
*   **Checkpoint**: Baseline JSON committed/archived, repeat runs deterministic, and `make lint && make test-local` passes.

### Phase 1: Zero-Model Retrieval Upgrades (No Model or Image Changes)

*   **Files**:
    *   `Modify: services/meeting/src/wortlaut/rag.py`
    *   `Modify: services/meeting/src/wortlaut/glossary.py`
    *   `Modify: services/meeting/src/wortlaut/mcp_server.py`
    *   `Modify: services/meeting/tests/test_rag.py`
    *   `Modify: services/meeting/tests/test_mcp.py`
*   **Changes**:
    1.  **Lexical Stopword Fix & Independent Dense Floor (`rag.py`)**: Keep `'simple'` on `q_clean` and explicit glossary/identifier terms, evaluate natural-language `_build_or_disjunction_query()` tokens only under `'german'` and `'english'`, and apply a calibrated dense admission cosine floor independently of `lex_ranks` (`rag.py:940-949, 1009`).
    2.  **Topic-Only Contextual Headers (`rag.py`)**: In `build_protocol_chunks()`, resolve active `summary.topics` (`<= w_start + 15.0` or `±120 s` fallback, skipping `offset_seconds is None`, `_offset_in_pause()`, and any topic crossing `_pause_between()`), cap topic to `<= 80` chars, and format `[Title | Topic: <topic> | Speakers | HH:MM:SS]` (fallback `[Title | Speakers | HH:MM:SS]`).
    3.  **Shorter Transcript Windows & Index-Time `#pause` Gap (`rag.py`)**: Keep `_MAX_CHUNK_CHARS = 900` for structured chunks; add `_MAX_TRANSCRIPT_CHUNK_CHARS = 600`, `_MAX_WINDOW_SECONDS = 45.0`, `_SILENCE_SPLIT_MIN_CHARS = 200`, `_MAX_OVERLAP_TURN_CHARS = 150`; pass `max_turn_chars=_MAX_TRANSCRIPT_CHUNK_CHARS` to `group_transcript_turns()` (`rag.py:649`) and `_pack_span_turns()`; insert a `+1` `chunk_index` gap (`+2` step) before each transcript span so `chunk_index ± 1` cannot cross `#pause`, opt-out, or non-transcript boundaries.
    4.  **Versioned Backfill Tag & Advisory Lock (`rag.py`)**: Bump `EMBEDDING_MODEL_ID` to `"multilingual-e5-small-int8:v2"` (keeping `EMBEDDING_DIM = 384`) so `rag_index_batch()` automatically backfills existing recordings with Phase 1 headers/windows, and guard `rag_index_batch()` with `pg_try_advisory_lock`.
    5.  **Canonical-Only Glossary Dense Query (`glossary.py`, `rag.py`)**: Reuse `_phrase_in_query()` (`glossary.py:555`) to split `expand_query_with_local_glossary()` into canonical (`alias -> canonical`) vs. alias expansions; feed up to 4 canonical terms into `dense_query` (`rag.py:990`), keeping bidirectional aliases and `llm_expanded` lexical-only.
    6.  **Post-Fetch Kind-Weighted RRF (`rag.py`)**: After fetching `ProtocolChunk` rows (`rag.py:1035-1041`) and before sorting/diversity cap, apply `_KIND_WEIGHTS` (`1.20` decision/action_item/summary, `1.10` topic/slide/notes, `1.00` transcript) when `eff_kind == "all"` and store the weighted score on `SearchHit.rrf_score`.
    7.  **Small-to-Big Neighbor Context (`rag.py`, `mcp_server.py`)**: Add defaulted `context_before: str | None = None` and `context_after: str | None = None` to `SearchHit`; add `context_window: int = 0` to `search_protocol_chunks()`; fetch `(recording_id, chunk_index ± 1)` in one bounded `IN (...)` query checking `chunk_kind == "transcript"`, `embedding_model == active_model`, and `<= 15.0` s gap with overlap-turn deduplication. In `mcp_server.py`, pass `context_window=1`, render indented context lines, and enforce `_MAX_TRANSCRIPT_PAGE_CHARS = 24_000` by dropping neighbor context lines (lowest-ranked first) before dropping hits. Ask AI (`app.py:2547`) remains `context_window=0`.
*   **Tests**:
    *   `test_rag.py`: Stopword-heavy natural-language query does not flip dense cutoff to `-2.0`; exact entity/ID (`PROJ-270`) unaffected; topic resolution (`<= w_start + 15.0`, `±120 s` fallback, `offset_seconds is None`, paused topic skipped, `_pause_between` enforced, LLM-disabled fallback); 600c/45s/200c/150c windowing and `+1` `chunk_index` gap across `#pause`; canonical-only vs. bidirectional glossary expansion; post-fetch Kind-Weighted RRF when `kind == "all"` vs. neutral when `kind == "transcript"`; Small-to-Big neighbor continuity, `> 15.0` s rejected, cross-`#pause` blocked by index gap, cross-recording blocked, concurrent model mismatch blocked, opted-out speaker excluded; `:v2` backfill + advisory lock.
    *   `test_mcp.py`: `search_protocols` renders indented neighbor lines inside `<untrusted_meeting_data>`, respects `24,000`-char cap dropping neighbors before hits, and keeps Ask AI citation excerpts intact (`test_rag.py` / `test_ai_security.py`).
*   **Checkpoint**: Re-run `eval_rag.py --split test` confirming `0` regression on exact-entity queries, non-regressing negative-query False-Positive Rate, positive `NDCG@5` delta on pronoun/paraphrased buckets, and passing `make lint && make test-local`.

### Phase 2: Bi-Encoder Upgrade (`snowflake-arctic-embed-m-v2.0`, 256d MRL)

*   **Files**:
    *   `Modify: services/meeting/src/wortlaut/rag.py`
    *   `Modify: services/meeting/src/wortlaut/settings.py`
    *   `Modify: services/meeting/Dockerfile`
    *   `Modify: services/meeting/tests/conftest.py`
    *   `Modify: services/meeting/tests/test_rag.py`
    *   `Modify: deploy/dev/meeting.yaml`
    *   `Modify: charts/wortlaut/templates/workloads.yaml`
    *   `Modify: charts/wortlaut/README.md`
    *   `Modify: docs/configuration.md`
    *   `Modify: docs/security-threat-model.md`
    *   `Modify: README.md`
    *   `Modify: README.de.md`
    *   `Modify: services/meeting/README.md`
*   **Changes**:
    1.  **Embedding Contract & Arctic Pooling/MRL (`rag.py`)**: Update constants to `EMBEDDING_MODEL_ID = "arctic-embed-m-v2-int8-256d:v2"`, `EMBEDDING_DIM = 256`, `MAX_VECTOR_SCAN_CHUNKS = 30_000`, `_EMBED_BATCH_SIZE = 16`, and calibrated `VECTOR_ONLY_MIN_COSINE` (starting at `0.38` on Phase 0 dev split). Update `_OnnxEmbedder` to perform CLS pooling (`hidden[:, 0]`), slice `[:, :EMBEDDING_DIM]`, L2-normalize, fail fast if `token_to_id("<pad>")` is `None`, and serialize background batches so interactive queries are not starved. Refactor `embed_texts(..., *, role: Literal["query", "passage"])` (mapping `"query"` -> `"query: "`, `"passage"` -> `""`), parameterize `unpack_float16_embeddings(blobs, *, dim: int = EMBEDDING_DIM)`, and key `_EMBEDDER_CACHE` by `(model_dir, EMBEDDING_MODEL_ID)`.
    2.  **Settings (`settings.py`)**: Update default `embedding_model_dir: Path = Path("/app/models/arctic-embed-m-v2-int8")` (`WORTLAUT_EMBEDDING_MODEL_DIR`).
    3.  **Dockerfile Supply-Chain Pin (`services/meeting/Dockerfile`)**: Pin `Snowflake/snowflake-arctic-embed-m-v2.0` at commit `95c2741480856aa9666782eb4afe11959938017f` (`onnx/model_quantized.onnx` SHA-256 `03d923bb1850ebdccb068e2f3abd8aa43fe81c50d07d037ef103fe3d0fb78e3b`, `tokenizer.json` SHA-256 `f1cc44ad7faaeec47241864835473fd5403f2da94673f3f764a77ebcb0a803ec`) into `/app/models/arctic-embed-m-v2-int8` with `chmod -R a+rX` for `USER 10001`, retaining `ARG WORTLAUT_FETCH_EMBEDDING_MODEL=1`.
    4.  **Shared Test Fixture & Unit/Integration Tests (`conftest.py`, `test_rag.py`)**: Update `conftest.py:23` (`_deterministic_test_embedder`) to derive `dim` from `rag.EMBEDDING_DIM` instead of hardcoding `384`. Reuse the existing zero-dependency pure-Python ONNX `ModelProto` helpers (`_pb_*`, `_onnx_*` in `test_rag.py:37-107`) to test `(B, T, 768)` CLS pooling + 256d MRL truncation + L2 re-normalization + empty passage prefix. Update `test_rag.py:381` (`512` bytes). Add a real-PostgreSQL integration test verifying rolling backfill from legacy `embedding_model == "multilingual-e5-small-int8"` (384d) rows to 256d rows and mixed-model query safety without schema migrations.
    5.  **Manifests & Documentation**: Bump meeting memory request to `1Gi` in `deploy/dev/meeting.yaml` (verifying `charts/wortlaut/templates/workloads.yaml` >= `1Gi` request / `2Gi` limit); update `charts/wortlaut/README.md`, `docs/configuration.md`, `docs/security-threat-model.md` (MAESTRO L1/L2 component table, `T4` controls, and 5-factor AIVSS budget), `README.md`, `README.de.md`, and `services/meeting/README.md` to reference `snowflake-arctic-embed-m-v2.0` (256d MRL).
*   **Checkpoint**: Run `eval_rag.py --split test` confirming **`>= +12%` relative `NDCG@5`** over the Phase 0 baseline on paraphrased and cross-lingual buckets, **`0` regression** on exact-entity queries, negative-query False-Positive Rate at or below baseline, local **`p95 < 400 ms`** on 2 vCPU, steady-state RSS `<= 1.1 GiB` / peak RSS `<= 1.5 GiB`, multi-arch (`amd64` + `arm64`) ONNX verification, zero HIGH/CRITICAL Trivy CVEs, and passing `make lint && make qa && make test-local`.

### Rollout & Rollback

1.  **Backfill Monitoring**: After deploying Phase 1 or Phase 2, monitor remaining un-migrated recordings via `SELECT COUNT(*) FROM recordings WHERE processing = 'completed' AND transcript_deleted_at IS NULL AND COALESCE(protocol_meta->>'rag_indexed_model', '') <> '<active_model>';` and `wortlaut-meeting` structured logs.
2.  **Zero-Downtime Rollback**: Revert the container image tag to the previous release. Dense search filters strictly by `(embedding_model, embedding_dim)` (never mixing 256d and 384d blobs), lexical search continues serving 100% of recordings immediately, and `rag_index_batch()` automatically backfills rows back to the reverted model ID under `pg_try_advisory_lock`.
