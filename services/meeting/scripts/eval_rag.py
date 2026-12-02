#!/usr/bin/env python3
"""Offline bilingual RAG evaluation harness against real PostgreSQL 17 and local ONNX models.

Seeds an isolated temporary PostgreSQL schema from ``rag_eval_set.json``, indexes all
recordings through the production ``rag_index_batch()`` path, executes ``search_protocol_chunks()``
across disjoint ``dev`` and ``test`` splits, and reports ``NDCG@5``, ``Recall@5``, ``MRR@10``,
negative-query False-Positive Rate, local CPU latency (``p50``/``p95``), and process RSS.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import resource
import sys
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

# Pin thread / tokenizer env before importing numpy / onnxruntime / tokenizers.
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("WORTLAUT_API_TOKEN", "eval-api-token")
os.environ.setdefault("WORTLAUT_ENABLE_PROCESSING", "false")
os.environ.setdefault("WORTLAUT_ENABLE_RAG_QUERY_EXPANSION", "false")

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import Session

from wortlaut import database as database_module
from wortlaut import rag
from wortlaut.glossary import glossary_term_key
from wortlaut.models import (
    AsrJob,
    Attempt,
    AudioStream,
    GlossaryEntry,
    ProtocolChunk,
    Recording,
    RecordingKeyframe,
    TranscriptSegment,
)
from wortlaut.oidc import Principal
from wortlaut.settings import Settings, get_settings

MEETING_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = MEETING_DIR.parents[1]
DEFAULT_EVAL_SET = MEETING_DIR / "tests" / "fixtures" / "rag_eval_set.json"
EVAL_OWNER_EMAIL = "eval@example.org"
BUCKETS = ("exact_entity", "paraphrased", "cross_lingual", "pronoun_followup", "negative")


def _resolve_database_url(explicit: str | None) -> str:
    if explicit:
        return explicit
    configured = os.getenv("WORTLAUT_TEST_DATABASE_URL")
    if configured:
        return configured
    local_file = REPO_ROOT / ".dev" / "runtime.env"
    if local_file.exists():
        values = dict(
            line.split("=", 1) for line in local_file.read_text(encoding="utf-8").splitlines()
        )
        url = make_url(values["WORTLAUT_DATABASE_URL"])
        return url.set(host="127.0.0.1", port=34632).render_as_string(hide_password=False)
    msg = "PostgreSQL URL required: pass --database-url or set WORTLAUT_TEST_DATABASE_URL."
    raise RuntimeError(msg)


def _current_rss_mib() -> float:
    status_path = Path("/proc/self/status")
    if status_path.is_file():
        for line in status_path.read_text(encoding="utf-8").splitlines():
            if line.startswith("VmRSS:"):
                parts = line.split()
                if len(parts) >= 2:
                    return round(int(parts[1]) / 1024.0, 2)
    return _peak_rss_mib()


def _peak_rss_mib() -> float:
    # ru_maxrss is KiB on Linux, bytes on macOS.
    raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    divisor = 1024.0 * 1024.0 if sys.platform == "darwin" else 1024.0
    return round(raw / divisor, 2)


def _seed_eval_corpus(
    db: Session,
    fixture: dict[str, Any],
) -> dict[uuid.UUID, str]:
    """Seed glossary entries and completed recordings; return ``{recording_id: recording_key}``."""
    for entry in fixture.get("glossary") or []:
        term = str(entry["term"]).strip()
        aliases = [str(a).strip() for a in (entry.get("aliases") or []) if str(a).strip()]
        db.add(
            GlossaryEntry(
                owner_email="",
                term_key=glossary_term_key(term),
                term=term,
                aliases=aliases,
                disabled=False,
            )
        )

    rec_id_to_key: dict[uuid.UUID, str] = {}
    for rec_spec in fixture.get("corpus") or []:
        rec_key = str(rec_spec["key"])
        now = datetime.fromisoformat(str(rec_spec["starts_at"]))
        origin_iso = now.isoformat()
        rec_id = uuid.uuid5(uuid.NAMESPACE_URL, f"wortlaut-eval:rec:{rec_key}")
        att_id = uuid.uuid5(uuid.NAMESPACE_URL, f"wortlaut-eval:att:{rec_key}")
        stream_pk = uuid.uuid5(uuid.NAMESPACE_URL, f"wortlaut-eval:stream-pk:{rec_key}")
        stream_ext = uuid.uuid5(uuid.NAMESPACE_URL, f"wortlaut-eval:stream-ext:{rec_key}")
        epoch = uuid.uuid5(uuid.NAMESPACE_URL, f"wortlaut-eval:epoch:{rec_key}")

        meta = dict(rec_spec.get("protocol_meta") or {})
        kf_rows: list[RecordingKeyframe] = []
        kf_ctx_map: dict[str, dict[str, Any]] = {}
        for idx, kf in enumerate(rec_spec.get("keyframes") or []):
            kf_id = uuid.uuid5(uuid.NAMESPACE_URL, f"wortlaut-eval:kf:{rec_key}:{idx}")
            off = float(kf.get("offset_seconds", 10.0))
            kf_rows.append(
                RecordingKeyframe(
                    id=kf_id,
                    recording_id=rec_id,
                    attempt_id=att_id,
                    sequence=idx + 1,
                    provider_source_id="screen:1",
                    participant_id=f"pid-screen-{idx}",
                    participant_name=str(kf.get("presenter") or "Screen"),
                    captured_at=now + timedelta(seconds=off),
                    width=1280,
                    height=720,
                    byte_size=1024,
                    sha256="a" * 64,
                    object_key=f"recordings/{rec_id}/keyframes/{kf_id}.png",
                )
            )
            kf_ctx_map[str(kf_id)] = {
                "view": str(kf.get("view") or ""),
                "items": [str(kf["summary"])] if kf.get("summary") else [],
                "terms": [str(t) for t in (kf.get("terms") or [])],
            }
        if kf_ctx_map:
            meta["keyframe_context"] = kf_ctx_map

        rec = Recording(
            id=rec_id,
            idempotency_key=f"eval-{rec_key}-{rec_id.hex[:8]}",
            request_digest=rec_id.hex,
            meeting_url=f"https://meet.google.com/{rec_id.hex[:10]}",
            provider=str(rec_spec.get("provider") or "google_meet"),
            title=str(rec_spec["title"]),
            owner_sub=f"sub-{EVAL_OWNER_EMAIL}",
            owner_email=EVAL_OWNER_EMAIL,
            starts_at=now,
            ends_at=now + timedelta(minutes=45),
            participation="ended",
            processing="completed",
            audio_closed_at=now + timedelta(minutes=45),
            processing_finished_at=now + timedelta(minutes=46),
            protocol_meta=meta,
        )
        diag: dict[str, Any] = {}
        if rec_spec.get("pause_windows"):
            diag["participant_sources"] = {
                "pause_windows": [
                    {
                        "started_at": (
                            now + timedelta(seconds=float(pw["start_offset_seconds"]))
                        ).isoformat(),
                        "ended_at": (
                            now + timedelta(seconds=float(pw["end_offset_seconds"]))
                        ).isoformat(),
                    }
                    for pw in rec_spec["pause_windows"]
                ]
            }
        att = Attempt(
            id=att_id,
            recording_id=rec_id,
            credential_hash=rec_id.hex,
            credential_expires_at=now + timedelta(hours=2),
            worker_id="worker-eval",
            ended_at=now + timedelta(minutes=45),
            process_ended_at=now + timedelta(minutes=45),
            end_reason="normal",
            diagnostics=diag,
        )
        db.add(rec)
        db.flush()
        db.add(att)
        db.flush()

        segments = list(rec_spec.get("segments") or [])
        if segments:
            stream = AudioStream(
                id=stream_pk,
                attempt_id=att_id,
                stream_id=stream_ext,
                epoch=epoch,
                contract={
                    "session_utc_origin": origin_iso,
                    "monotonic_origin_ms": 0,
                    "session_monotonic_origin_ms": 0,
                    "provider_source_id": "rtc:1",
                    "participant_id": "p-1",
                    "participant_name": str(segments[0].get("speaker") or "Speaker"),
                    "source_kind": "speaker",
                    "attribution_unknown": False,
                },
                scan_complete=True,
            )
            db.add(stream)
            db.flush()
            for idx, seg in enumerate(segments):
                job_id = f"eval-job-{rec_key}-{idx}"
                s_start = float(seg.get("start", idx * 5.0))
                s_end = float(seg.get("end", s_start + 3.0))
                spk = str(seg.get("speaker") or "Speaker")
                pid = f"pid-{spk.lower().replace(' ', '-')}"
                db.add(
                    AsrJob(
                        id=job_id,
                        stream_id=stream_pk,
                        start_sample=int(s_start * 16000),
                        end_sample=int(s_end * 16000),
                        core_start=int(s_start * 16000),
                        core_end=int(s_end * 16000),
                        binding={"participant_id": pid, "participant_name": spk},
                        status="completed",
                    )
                )
                db.flush()
                db.add(
                    TranscriptSegment(
                        id=job_id,
                        result={
                            "id": job_id,
                            "stream_id": str(stream_ext),
                            "epoch": str(epoch),
                            "session_utc_origin": origin_iso,
                            "source_kind": "speaker",
                            "provider_source_id": f"rtc:{pid}",
                            "participant_id": pid,
                            "speaker_id": pid,
                            "participant_name": spk,
                            "attribution_unknown": False,
                            "start": s_start,
                            "end": s_end,
                            "confidence": 0.95,
                            "text": str(seg["text"]),
                            "words": [],
                        },
                    )
                )
        for kf_row in kf_rows:
            db.add(kf_row)
        rec_id_to_key[rec_id] = rec_key

    db.commit()
    return rec_id_to_key


def _hit_matches_judgment(
    hit: rag.SearchHit,
    judgment: dict[str, Any],
    rec_id_to_key: dict[uuid.UUID, str],
    *,
    include_neighbors: bool = False,
) -> bool:
    if rec_id_to_key.get(hit.recording_id) != judgment["recording_key"]:
        return False
    allowed_kinds = judgment.get("chunk_kinds") or []
    if allowed_kinds and hit.chunk_kind not in allowed_kinds:
        return False

    haystack_parts = [hit.content]
    if include_neighbors:
        before = getattr(hit, "context_before", None)
        after = getattr(hit, "context_after", None)
        if before:
            haystack_parts.append(str(before))
        if after:
            haystack_parts.append(str(after))
    haystack = "\n".join(haystack_parts).lower()

    substrings = judgment.get("any_substrings") or []
    if substrings and any(str(sub).lower() in haystack for sub in substrings):
        return True

    offset_range = judgment.get("offset_range")
    if (
        isinstance(offset_range, list)
        and len(offset_range) == 2
        and hit.start_seconds is not None
        and hit.end_seconds is not None
    ):
        lo, hi = float(offset_range[0]), float(offset_range[1])
        return hit.end_seconds >= lo and hit.start_seconds <= hi

    return False


def score_query_hits(
    hits: list[rag.SearchHit],
    judgments: list[dict[str, Any]],
    rec_map: dict[uuid.UUID, str],
    *,
    include_neighbors: bool = False,
) -> dict[str, float]:
    """Compute graded ``ndcg@5``, ``recall@5``, ``mrr@10``, and ``false_positive``."""
    if not judgments:
        return {
            "ndcg_at_5": 0.0,
            "recall_at_5": 0.0,
            "mrr_at_10": 0.0,
            "false_positive": 1.0 if hits else 0.0,
        }

    matched_top5: set[int] = set()
    dcg = 0.0
    for rank_idx, hit in enumerate(hits[:5]):
        best_rel = 0
        best_j: int | None = None
        for j_idx, judgment in enumerate(judgments):
            if j_idx in matched_top5:
                continue
            if _hit_matches_judgment(hit, judgment, rec_map, include_neighbors=include_neighbors):
                rel = int(judgment.get("relevance", 1))
                if rel > best_rel:
                    best_rel = rel
                    best_j = j_idx
        if best_j is not None:
            matched_top5.add(best_j)
            dcg += (2**best_rel - 1) / math.log2(rank_idx + 2)

    ideal_rels = sorted((int(j.get("relevance", 1)) for j in judgments), reverse=True)[:5]
    idcg = sum((2**r - 1) / math.log2(i + 2) for i, r in enumerate(ideal_rels))
    ndcg_at_5 = dcg / idcg if idcg > 0 else 0.0
    recall_at_5 = len(matched_top5) / len(judgments)

    mrr_at_10 = 0.0
    for rank_idx, hit in enumerate(hits[:10]):
        if any(
            _hit_matches_judgment(hit, j, rec_map, include_neighbors=include_neighbors)
            for j in judgments
        ):
            mrr_at_10 = 1.0 / (rank_idx + 1)
            break

    return {
        "ndcg_at_5": ndcg_at_5,
        "recall_at_5": recall_at_5,
        "mrr_at_10": mrr_at_10,
        "false_positive": 0.0,
    }


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return round(ordered[idx], 2)


def _evaluate_split(
    engine: Engine,
    principal: Principal,
    queries: list[dict[str, Any]],
    rec_id_to_key: dict[uuid.UUID, str],
    *,
    settings: Settings,
    limit: int,
    repeats: int,
) -> tuple[dict[str, Any], list[float]]:
    bucket_rows: dict[str, list[dict[str, float]]] = {b: [] for b in BUCKETS}
    latencies_ms: list[float] = []
    search_kwargs: dict[str, Any] = {"limit": limit, "settings": settings}
    if "context_window" in rag.search_protocol_chunks.__code__.co_varnames:
        search_kwargs["context_window"] = 1

    with Session(engine) as db:
        # Warmup once on the first query so cold ONNX/Postgres planner overhead is excluded.
        if queries:
            rag.search_protocol_chunks(
                db, principal, query=str(queries[0]["query"]), **search_kwargs
            )

        for q in queries:
            q_text = str(q["query"])
            res: rag.SearchResult | None = None
            for _ in range(max(1, repeats)):
                t0 = time.perf_counter()
                res = rag.search_protocol_chunks(db, principal, query=q_text, **search_kwargs)
                latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            assert res is not None  # noqa: S101
            scores = score_query_hits(
                res.hits,
                list(q.get("judgments") or []),
                rec_id_to_key,
                include_neighbors=False,
            )
            scores_nbr = score_query_hits(
                res.hits,
                list(q.get("judgments") or []),
                rec_id_to_key,
                include_neighbors=True,
            )
            scores["neighbor_recall_at_5"] = scores_nbr["recall_at_5"]
            bucket_rows[str(q["bucket"])].append(scores)

    by_bucket: dict[str, dict[str, float | int]] = {}
    positive_all: list[dict[str, float]] = []
    para_cross: list[dict[str, float]] = []
    for bucket in BUCKETS:
        rows = bucket_rows[bucket]
        n = len(rows)
        if bucket == "negative":
            fpr = sum(r["false_positive"] for r in rows) / n if n else 0.0
            by_bucket[bucket] = {"count": n, "false_positive_rate": round(fpr, 4)}
            continue
        positive_all.extend(rows)
        if bucket in ("paraphrased", "cross_lingual"):
            para_cross.extend(rows)
        by_bucket[bucket] = {
            "count": n,
            "ndcg_at_5": round(sum(r["ndcg_at_5"] for r in rows) / n, 4) if n else 0.0,
            "recall_at_5": round(sum(r["recall_at_5"] for r in rows) / n, 4) if n else 0.0,
            "neighbor_recall_at_5": (
                round(sum(r["neighbor_recall_at_5"] for r in rows) / n, 4) if n else 0.0
            ),
            "mrr_at_10": round(sum(r["mrr_at_10"] for r in rows) / n, 4) if n else 0.0,
        }

    def _agg(rows: list[dict[str, float]]) -> dict[str, float | int]:
        n = len(rows)
        return {
            "count": n,
            "ndcg_at_5": round(sum(r["ndcg_at_5"] for r in rows) / n, 4) if n else 0.0,
            "recall_at_5": round(sum(r["recall_at_5"] for r in rows) / n, 4) if n else 0.0,
            "mrr_at_10": round(sum(r["mrr_at_10"] for r in rows) / n, 4) if n else 0.0,
        }

    summary = {
        "positive_overall": _agg(positive_all),
        "paraphrased_plus_cross_lingual": _agg(para_cross),
        "negative_false_positive_rate": by_bucket["negative"]["false_positive_rate"],
        "buckets": by_bucket,
    }
    return summary, latencies_ms


def run_evaluation(
    *,
    eval_set_path: Path,
    split: str,
    database_url: str,
    embedding_model_dir: Path | None,
    limit: int,
    repeats: int,
) -> dict[str, Any]:
    fixture = json.loads(eval_set_path.read_text(encoding="utf-8"))
    os.environ["WORTLAUT_DATABASE_URL"] = database_url
    if embedding_model_dir is not None:
        os.environ["WORTLAUT_EMBEDDING_MODEL_DIR"] = str(embedding_model_dir)
    get_settings.cache_clear()
    rag._reset_embedder_for_tests()
    settings = get_settings()

    admin = create_engine(database_url, connect_args={"connect_timeout": 5})
    schema = f"eval_{uuid.uuid4().hex}"
    with admin.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))

    engine = create_engine(database_url, connect_args={"options": f"-csearch_path={schema}"})
    orig_get_engine = database_module.get_engine
    database_module.get_engine = lambda: engine
    try:
        alembic_cfg = Config(str(MEETING_DIR / "alembic.ini"))
        command.upgrade(alembic_cfg, "head")

        with Session(engine) as db:
            rec_id_to_key = _seed_eval_corpus(db, fixture)

        t_idx_start = time.perf_counter()
        total_indexed = 0
        while True:
            batch_count = rag.rag_index_batch(engine, settings=settings)
            total_indexed += batch_count
            if batch_count == 0:
                break
        index_elapsed_s = round(time.perf_counter() - t_idx_start, 3)

        with Session(engine) as db:
            chunk_count = int(db.scalar(select(func.count()).select_from(ProtocolChunk)) or 0)

        principal = Principal(
            kind="user",
            sub=f"sub-{EVAL_OWNER_EMAIL}",
            email=EVAL_OWNER_EMAIL,
            name="Eval Runner",
            is_admin=False,
        )

        selected_splits = ("dev", "test") if split == "all" else (split,)
        split_results: dict[str, Any] = {}
        all_latencies: list[float] = []
        for sp in selected_splits:
            queries = list(fixture["splits"][sp])
            summary, lats = _evaluate_split(
                engine,
                principal,
                queries,
                rec_id_to_key,
                settings=settings,
                limit=limit,
                repeats=repeats,
            )
            split_results[sp] = summary
            all_latencies.extend(lats)

        return {
            "eval_set_schema_version": fixture.get("schema_version"),
            "active_embedding_model": rag.active_embedding_model_id(settings),
            "embedding_dim": rag.EMBEDDING_DIM if rag.embedder_is_available(settings) else 0,
            "lexical_only": not rag.embedder_is_available(settings),
            "indexed_recordings": total_indexed,
            "indexed_chunks": chunk_count,
            "splits": split_results,
            "performance": {
                "index_seconds": index_elapsed_s,
                "query_p50_ms": _percentile(all_latencies, 50.0),
                "query_p95_ms": _percentile(all_latencies, 95.0),
                "steady_rss_mib": _current_rss_mib(),
                "peak_rss_mib": _peak_rss_mib(),
                "repeats": repeats,
                "omp_num_threads": os.environ.get("OMP_NUM_THREADS", ""),
            },
        }
    finally:
        database_module.get_engine = orig_get_engine
        engine.dispose()
        with admin.begin() as conn:
            conn.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


def _format_comparison(current: dict[str, Any], baseline: dict[str, Any]) -> str:
    lines = ["--- Comparison vs. Baseline ---"]
    for sp in ("dev", "test"):
        if sp not in current["splits"] or sp not in baseline.get("splits", {}):
            continue
        cur_s = current["splits"][sp]
        base_s = baseline["splits"][sp]
        cur_pc = cur_s["paraphrased_plus_cross_lingual"]["ndcg_at_5"]
        base_pc = base_s["paraphrased_plus_cross_lingual"]["ndcg_at_5"]
        rel_delta = ((cur_pc - base_pc) / base_pc * 100.0) if base_pc > 0 else 0.0
        cur_ee = cur_s["buckets"]["exact_entity"]["ndcg_at_5"]
        base_ee = base_s["buckets"]["exact_entity"]["ndcg_at_5"]
        cur_fpr = cur_s["negative_false_positive_rate"]
        base_fpr = base_s["negative_false_positive_rate"]
        lines.append(
            f"[{sp}] paraphrased+cross_lingual NDCG@5: {base_pc:.4f} -> {cur_pc:.4f} "
            f"({rel_delta:+.2f}% rel) | exact_entity NDCG@5: {base_ee:.4f} -> {cur_ee:.4f} | "
            f"neg FPR: {base_fpr:.4f} -> {cur_fpr:.4f}"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run wortlaut offline bilingual RAG evaluation.")
    parser.add_argument("--eval-set", type=Path, default=DEFAULT_EVAL_SET)
    parser.add_argument("--split", choices=("dev", "test", "all"), default="all")
    parser.add_argument("--database-url", type=str, default=None)
    parser.add_argument("--embedding-model-dir", type=Path, default=None)
    parser.add_argument("--limit", type=int, default=10)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--baseline-out", type=Path, default=None)
    parser.add_argument("--compare-baseline", type=Path, default=None)
    args = parser.parse_args(argv)

    db_url = _resolve_database_url(args.database_url)
    report = run_evaluation(
        eval_set_path=args.eval_set,
        split=args.split,
        database_url=db_url,
        embedding_model_dir=args.embedding_model_dir,
        limit=args.limit,
        repeats=args.repeats,
    )

    rendered = json.dumps(report, indent=2, ensure_ascii=False)
    sys.stdout.write(rendered + "\n")

    if args.baseline_out is not None:
        args.baseline_out.parent.mkdir(parents=True, exist_ok=True)
        args.baseline_out.write_text(rendered + "\n", encoding="utf-8")

    if args.compare_baseline is not None and args.compare_baseline.is_file():
        baseline = json.loads(args.compare_baseline.read_text(encoding="utf-8"))
        sys.stdout.write(_format_comparison(report, baseline) + "\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
