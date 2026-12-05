# ADR: Hybrid RAG Protocol Search for MCP

- **Status:** Implemented (2026-11-20; embedding upgraded to RAG v2 in [rag-v2-retrieval-quality.md](rag-v2-retrieval-quality.md))
- **Scope:** [rag.py](../../services/meeting/src/wortlaut/rag.py), [mcp_server.py](../../services/meeting/src/wortlaut/mcp_server.py), [models.py](../../services/meeting/src/wortlaut/models.py)

## Decision

Separate chronological listing (`list_recordings`) from cross-recording passage retrieval (`search_protocols`) over completed meeting protocols.

- **Single-process, extension-free PostgreSQL 17 storage:** Store curated protocol chunks (executive summary, decisions, action items, topics, notes, extracted slide context, and speaker-turn windows) in `protocol_chunks` with a PostgreSQL `tsvector` GIN index and compact `float16` `BYTEA` vectors. No `pgvector` extension, external vector database, or queue service is required.
- **Local CPU ONNX embeddings + RRF fusion:** Compute dense multilingual embeddings in-process inside `wortlaut-meeting` via `onnxruntime` + `tokenizers` (model pinned and SHA-256 verified at Docker build time in [services/meeting/Dockerfile](../../services/meeting/Dockerfile); current model: `snowflake-arctic-embed-m-v2.0` INT8 with 256d MRL). Fuse cosine similarity with PostgreSQL `tsvector` lexical ranking via Reciprocal Rank Fusion (`RRF`).
- **Query expansion without transcript egress:** Expand domain aliases locally from [glossary.py](../../services/meeting/src/wortlaut/glossary.py); when `WORTLAUT_OPENAI_BASE_URL` and `WORTLAUT_ENABLE_RAG_QUERY_EXPANSION` are enabled, optionally send only the query string to `/v1/chat/completions` for bounded synonym expansion.

## Privacy, RBAC & Lifecycle Invariants

- **SQL RBAC pre-filtering:** Candidate `recording_id`s are filtered by `apply_recordings_search_filters()` in SQL *before* both lexical and dense scoring.
- **Opt-out & `#pause` isolation:** Opted-out speakers and `#pause`/`#resume` intervals are excluded from chunking. Opt-out, keyframe deletion, recording rejoin, and 30-day retention expiry synchronously delete `protocol_chunks` rows inside the same transaction.
- **Out-of-lock indexing:** Background `rag_index_pass()` indexes completed/dirty recordings outside DB write locks so interactive requests and CPU inference never block transactions.
