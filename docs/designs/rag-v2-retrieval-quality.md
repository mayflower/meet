# ADR: RAG v2 Retrieval Quality (`snowflake-arctic-embed-m-v2.0` 256d MRL)

- **Status:** Implemented (2026-12-02, [Issue #48](https://github.com/mayflower/wortlaut/issues/48))
- **Scope:** [rag.py](../../services/meeting/src/wortlaut/rag.py), [services/meeting/Dockerfile](../../services/meeting/Dockerfile), [services/meeting/scripts/eval_rag.py](../../services/meeting/scripts/eval_rag.py), [mcp_server.py](../../services/meeting/src/wortlaut/mcp_server.py)

## Decision

Upgrade the embedded hybrid RAG pipeline inside `wortlaut-meeting` without schema migrations, `pgvector`, or external embedding endpoints, targeting higher top-5 precision and EN↔DE cross-lingual recall within a CPU-only budget (`p95 < 400 ms`, bounded RSS):

1. **Contextual chunking & Small-to-Big retrieval:** Split transcripts into focused ~600-char chunks annotated with active topic headers and index gaps across `#pause`/opt-out boundaries. `search_protocols` returns bounded adjacent neighbor lines from the same pause-free span (capped at `<= 24 KB`), reducing redundant `get_transcript` round-trips.
2. **Stopword-clean lexical arm + glossary-enriched dense query:** Filter DE/EN stopwords before PostgreSQL `tsvector` OR-disjunction so ubiquitous stopwords never disable the dense cosine floor, and feed up to 4 canonical glossary terms into the dense query vector alongside the user query.
3. **Bi-encoder upgrade (`snowflake-arctic-embed-m-v2.0` INT8, 256d MRL):** Replace `multilingual-e5-small-int8` (384d) with `Snowflake/snowflake-arctic-embed-m-v2.0` INT8 (Apache 2.0, CLS pooling, 256d Matryoshka truncation, L2 re-normalization, `"query: "` query prefix / empty passage prefix, length-sorted batching, ONNX CPU arena tuning).
4. **Zero-downtime rolling backfill:** Version `embedding_model` (`arctic-embed-m-v2-int8-256d:v2`) on `protocol_chunks` and `protocol_meta["rag_indexed_model"]`. Lexical search covers 100% of recordings immediately while `rag_index_batch()` (guarded by a PostgreSQL advisory lock) backfills legacy rows in the background.

## Deferred

Bundled CPU cross-encoder reranking remains deferred (would add a second ONNX model, arch-specific packaging, and +300–600 MB RAM).
