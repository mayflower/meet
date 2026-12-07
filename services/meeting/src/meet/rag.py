"""Local CPU ONNX embeddings, protocol chunking, out-of-lock indexing, and hybrid RRF search."""

from __future__ import annotations

import copy
import logging
import os
import re
import threading
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import onnxruntime as ort
from sqlalchemy import and_, delete, func, or_, select, text, tuple_
from sqlalchemy.orm import Session
from tokenizers import Tokenizer

from meet.domain import apply_recordings_search_filters, parse_date_bound
from meet.exports import (
    export_data,
    group_transcript_turns,
)
from meet.glossary import (
    expand_query_with_local_glossary_split,
    resolve_principal_search_glossary,
)
from meet.llm import expand_search_query
from meet.models import ProtocolChunk, Recording
from meet.oidc import Principal
from meet.protocol_text import (
    short_timestamp,
    wall_clock_time_de,
)
from meet.protocol_text import (
    single_line as _single_line,
)
from meet.settings import Settings, get_settings

logger = logging.getLogger("meet")

EMBEDDING_MODEL_ID = "arctic-embed-m-v2-int8-256d:v2"
LEXICAL_ONLY_MODEL_ID = "lexical-only:v2"
EMBEDDING_DIM = 256
MAX_VECTOR_SCAN_CHUNKS = 30_000
RRF_K = 60
VECTOR_ONLY_MIN_COSINE = 0.30
HYBRID_MIN_COSINE = 0.25

VALID_CHUNK_KINDS = (
    "decision",
    "action_item",
    "summary",
    "topic",
    "notes",
    "slide",
    "transcript",
)
VALID_SEARCH_KINDS = ("all", *VALID_CHUNK_KINDS)
VALID_PROVIDERS = ("google_meet", "teams", "webex", "zoom")

_KIND_WEIGHTS: dict[str, float] = {
    "decision": 1.03,
    "action_item": 1.03,
    "summary": 1.03,
    "topic": 1.01,
    "slide": 1.01,
    "notes": 1.01,
    "transcript": 1.00,
}

_MAX_CHUNK_CHARS = 900
_MAX_TRANSCRIPT_CHUNK_CHARS = 600
_MAX_WINDOW_SECONDS = 45.0
_SILENCE_SPLIT_SECONDS = 4.0
_SILENCE_SPLIT_MIN_CHARS = 200
_MAX_OVERLAP_TURN_CHARS = 150
_MAX_TOPIC_HEADER_CHARS = 80
_TOPIC_LEAD_SECONDS = 15.0
_TOPIC_FALLBACK_SECONDS = 120.0
_NEIGHBOR_MAX_GAP_SECONDS = 15.0
_RAG_INDEX_ADVISORY_LOCK_KEY = 0x574F52544C415554
_EMBED_BATCH_SIZE = 4
_INDEX_BATCH_RECORDINGS = 5

_BILINGUAL_STOPWORDS: frozenset[str] = frozenset(
    {
        # German function words & interrogatives
        "ab",
        "aber",
        "alle",
        "allem",
        "allen",
        "aller",
        "alles",
        "als",
        "also",
        "am",
        "an",
        "andere",
        "ans",
        "auch",
        "auf",
        "aufs",
        "aus",
        "bei",
        "beim",
        "bin",
        "bis",
        "da",
        "damit",
        "dann",
        "darf",
        "das",
        "dass",
        "dazu",
        "dein",
        "deine",
        "dem",
        "den",
        "denen",
        "denn",
        "der",
        "deren",
        "des",
        "die",
        "dies",
        "diese",
        "diesem",
        "diesen",
        "dieser",
        "dieses",
        "doch",
        "dort",
        "du",
        "durch",
        "ein",
        "eine",
        "einem",
        "einen",
        "einer",
        "eines",
        "er",
        "es",
        "etwas",
        "euch",
        "euer",
        "fuer",
        "für",
        "gegen",
        "genau",
        "gibt",
        "hab",
        "habe",
        "haben",
        "hat",
        "hatte",
        "hatten",
        "hier",
        "hin",
        "ich",
        "ihm",
        "ihn",
        "ihnen",
        "ihr",
        "ihre",
        "ihrem",
        "ihren",
        "ihrer",
        "im",
        "immer",
        "in",
        "ins",
        "ist",
        "ja",
        "jede",
        "jedem",
        "jeden",
        "jeder",
        "jedes",
        "jetzt",
        "kann",
        "kein",
        "keine",
        "keinem",
        "keinen",
        "keiner",
        "koennen",
        "können",
        "mal",
        "man",
        "mehr",
        "mein",
        "meine",
        "mich",
        "mir",
        "mit",
        "muss",
        "muessen",
        "müssen",
        "nach",
        "nicht",
        "nichts",
        "noch",
        "nun",
        "nur",
        "ob",
        "oder",
        "ohne",
        "sehr",
        "sein",
        "seine",
        "seinem",
        "seinen",
        "seiner",
        "sich",
        "sie",
        "sind",
        "so",
        "soll",
        "sollen",
        "sondern",
        "sonst",
        "statt",
        "ueber",
        "über",
        "um",
        "und",
        "uns",
        "unser",
        "unsere",
        "unserem",
        "unseren",
        "unserer",
        "unter",
        "viel",
        "viele",
        "vom",
        "von",
        "vor",
        "wann",
        "war",
        "waren",
        "warum",
        "was",
        "weil",
        "welche",
        "welchem",
        "welchen",
        "welcher",
        "welches",
        "wenn",
        "wer",
        "werde",
        "werden",
        "wie",
        "wieder",
        "will",
        "wir",
        "wird",
        "wo",
        "wollen",
        "wurde",
        "wurden",
        "zu",
        "zum",
        "zur",
        "zwischen",
        # English function words & interrogatives
        "about",
        "after",
        "all",
        "and",
        "any",
        "are",
        "as",
        "at",
        "be",
        "because",
        "been",
        "before",
        "being",
        "between",
        "both",
        "but",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "doing",
        "done",
        "during",
        "each",
        "few",
        "for",
        "from",
        "further",
        "had",
        "has",
        "have",
        "having",
        "he",
        "her",
        "here",
        "hers",
        "him",
        "his",
        "how",
        "if",
        "into",
        "is",
        "it",
        "its",
        "just",
        "me",
        "more",
        "most",
        "my",
        "no",
        "nor",
        "not",
        "now",
        "of",
        "off",
        "on",
        "once",
        "only",
        "onto",
        "or",
        "other",
        "our",
        "ours",
        "out",
        "over",
        "own",
        "per",
        "same",
        "she",
        "should",
        "some",
        "such",
        "than",
        "that",
        "the",
        "their",
        "theirs",
        "them",
        "then",
        "there",
        "these",
        "they",
        "this",
        "those",
        "through",
        "to",
        "too",
        "under",
        "until",
        "up",
        "us",
        "very",
        "via",
        "we",
        "were",
        "what",
        "when",
        "where",
        "which",
        "while",
        "who",
        "whom",
        "why",
        "with",
        "without",
        "would",
        "you",
        "your",
        "yours",
    }
)

_IDENTIFIER_TOKEN_RE = re.compile(r"(?=.*[\d/_.:-])")

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
_QUERY_TOKEN_RE = re.compile(r"[0-9A-Za-zÄÖÜäöüß][0-9A-Za-zÄÖÜäöüß._/:-]{1,59}")
_STRIP_WEBSEARCH_RE = re.compile(r"[\"'\\`\x00-\x1f\x7f]+")

EmbedderOverrideFn = Callable[[list[str], str], np.ndarray]

_EMBEDDER_LOCK = threading.Lock()
_INFERENCE_LOCK = threading.Lock()
_EMBEDDER_CACHE: dict[tuple[Path, str], _OnnxEmbedder | None] = {}
_TEST_EMBEDDER_OVERRIDE: EmbedderOverrideFn | None = None

_INSERT_CHUNK_SQL = text(
    """
    INSERT INTO protocol_chunks (
        id, recording_id, chunk_index, chunk_kind, speaker_label,
        start_seconds, end_seconds, wall_clock, keyframe_id, content,
        search_tsv, embedding_model, embedding_dim, embedding
    ) VALUES (
        :id, :recording_id, :chunk_index, :chunk_kind, :speaker_label,
        :start_seconds, :end_seconds, :wall_clock, :keyframe_id, :content,
        setweight(to_tsvector('simple', :header), 'A')
        || setweight(to_tsvector('german', :header), 'A')
        || setweight(to_tsvector('english', :header), 'A')
        || setweight(to_tsvector('simple', :content), 'B')
        || setweight(to_tsvector('german', :content), 'B')
        || setweight(to_tsvector('english', :content), 'B'),
        :embedding_model, :embedding_dim, :embedding
    )
    """
)


@dataclass(frozen=True)
class ChunkSpec:
    chunk_index: int
    chunk_kind: str
    header: str
    content: str
    speaker_label: str | None = None
    start_seconds: float | None = None
    end_seconds: float | None = None
    wall_clock: str | None = None
    keyframe_id: uuid.UUID | None = None


@dataclass(frozen=True)
class SearchHit:
    chunk_id: uuid.UUID
    recording_id: uuid.UUID
    recording_title: str
    recording_provider: str
    recording_starts_at: Any
    chunk_index: int
    chunk_kind: str
    speaker_label: str | None
    start_seconds: float | None
    end_seconds: float | None
    wall_clock: str | None
    keyframe_id: uuid.UUID | None
    content: str
    rrf_score: float
    context_before: str | None = None
    context_after: str | None = None


@dataclass(frozen=True)
class SearchResult:
    hits: list[SearchHit]
    scanned_capped: bool
    lexical_only: bool


class _OnnxEmbedder:
    def __init__(self, model_dir: Path) -> None:
        onnx_path = model_dir / "model_quantized.onnx"
        tok_path = model_dir / "tokenizer.json"
        self.tokenizer = Tokenizer.from_file(str(tok_path))
        pad_id = self.tokenizer.token_to_id("<pad>")
        if pad_id is None:
            raise RuntimeError(f"Tokenizer at {tok_path} is missing required '<pad>' token")
        self.tokenizer.enable_truncation(max_length=512)
        self.tokenizer.enable_padding(pad_id=pad_id, pad_token="<pad>")  # noqa: S106

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        opts.inter_op_num_threads = 1
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        # Disable ORT's sticky CPU BFCArena & static memory pattern so transient
        # long-sequence batch activations are returned to the OS after backfill.
        opts.enable_cpu_mem_arena = False
        opts.enable_mem_pattern = False
        self.session = ort.InferenceSession(
            str(onnx_path),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        self.input_names = {inp.name for inp in self.session.get_inputs()}

    def encode(self, texts: list[str], *, role: Literal["query", "passage"]) -> np.ndarray:
        if not texts:
            return np.zeros((0, EMBEDDING_DIM), dtype=np.float32)
        prefix = "query: " if role == "query" else ""
        prefixed = [f"{prefix}{t}" for t in texts] if prefix else list(texts)
        order = (
            sorted(range(len(prefixed)), key=lambda idx: len(prefixed[idx]))
            if len(prefixed) > _EMBED_BATCH_SIZE
            else list(range(len(prefixed)))
        )
        out = np.empty((len(prefixed), EMBEDDING_DIM), dtype=np.float32)
        for i in range(0, len(order), _EMBED_BATCH_SIZE):
            batch_idxs = order[i : i + _EMBED_BATCH_SIZE]
            batch = [prefixed[j] for j in batch_idxs]
            encs = self.tokenizer.encode_batch(batch)
            input_ids = np.asarray([e.ids for e in encs], dtype=np.int64)
            attention_mask = np.asarray([e.attention_mask for e in encs], dtype=np.int64)
            feed: dict[str, np.ndarray] = {}
            if "input_ids" in self.input_names:
                feed["input_ids"] = input_ids
            if "attention_mask" in self.input_names:
                feed["attention_mask"] = attention_mask
            if "token_type_ids" in self.input_names:
                feed["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)

            with _INFERENCE_LOCK:
                hidden = np.asarray(self.session.run(None, feed)[0], dtype=np.float32)
            # Arctic Embed M v2.0 uses CLS pooling (token index 0) + Matryoshka truncation.
            pooled = hidden[:, 0, :] if hidden.ndim == 3 else hidden
            if pooled.shape[1] < EMBEDDING_DIM:
                raise RuntimeError(
                    f"ONNX model output dim {pooled.shape[1]} < EMBEDDING_DIM {EMBEDDING_DIM}"
                )
            truncated = pooled[:, :EMBEDDING_DIM]
            norms = np.maximum(np.linalg.norm(truncated, axis=1, keepdims=True), 1e-12)
            out[batch_idxs] = (truncated / norms).astype(np.float32, copy=False)
        return out


def set_embedder_override_for_tests(fn: EmbedderOverrideFn | None) -> None:
    global _TEST_EMBEDDER_OVERRIDE
    with _EMBEDDER_LOCK:
        _TEST_EMBEDDER_OVERRIDE = fn


def _reset_embedder_for_tests() -> None:
    global _TEST_EMBEDDER_OVERRIDE
    with _EMBEDDER_LOCK:
        _TEST_EMBEDDER_OVERRIDE = None
        _EMBEDDER_CACHE.clear()


def _get_onnx_embedder(settings: Settings | None = None) -> _OnnxEmbedder | None:
    settings = settings or get_settings()
    model_dir = Path(settings.embedding_model_dir)
    cache_key = (model_dir, EMBEDDING_MODEL_ID)
    with _EMBEDDER_LOCK:
        if cache_key in _EMBEDDER_CACHE:
            return _EMBEDDER_CACHE[cache_key]
        onnx_path = model_dir / "model_quantized.onnx"
        tok_path = model_dir / "tokenizer.json"
        if not (onnx_path.is_file() and tok_path.is_file()):
            logger.warning(
                "rag_onnx_model_unavailable dir=%s; operating in lexical-only mode",
                model_dir,
            )
            _EMBEDDER_CACHE[cache_key] = None
            return None
        embedder = _OnnxEmbedder(model_dir)
        _EMBEDDER_CACHE[cache_key] = embedder
        return embedder


def embedder_is_available(settings: Settings | None = None) -> bool:
    with _EMBEDDER_LOCK:
        if _TEST_EMBEDDER_OVERRIDE is not None:
            return True
    return _get_onnx_embedder(settings) is not None


def active_embedding_model_id(settings: Settings | None = None) -> str:
    return EMBEDDING_MODEL_ID if embedder_is_available(settings) else LEXICAL_ONLY_MODEL_ID


def embed_texts(
    texts: list[str],
    *,
    role: Literal["query", "passage"] | None = None,
    prefix: Literal["query: ", "passage: "] | None = None,
    settings: Settings | None = None,
) -> np.ndarray:
    """Return L2-normalized `float32` embeddings `(N, EMBEDDING_DIM)` (or `(N, 0)` lexical-only)."""
    if role is not None:
        eff_role: Literal["query", "passage"] = role
    elif prefix == "query: ":
        eff_role = "query"
    elif prefix == "passage: ":
        eff_role = "passage"
    else:
        raise ValueError("embed_texts requires role='query'|'passage' or prefix.")

    if not texts:
        return np.zeros((0, EMBEDDING_DIM), dtype=np.float32)
    with _EMBEDDER_LOCK:
        override = _TEST_EMBEDDER_OVERRIDE
    if override is not None:
        compat_prefix = "query: " if eff_role == "query" else "passage: "
        vecs = np.asarray(override(list(texts), compat_prefix), dtype=np.float32)
        if vecs.ndim == 1:
            vecs = vecs.reshape(1, -1)
        norms = np.maximum(np.linalg.norm(vecs, axis=1, keepdims=True), 1e-12)
        return (vecs / norms).astype(np.float32, copy=False)
    embedder = _get_onnx_embedder(settings)
    if embedder is None:
        return np.zeros((len(texts), 0), dtype=np.float32)
    return embedder.encode(texts, role=eff_role)


def pack_float16_embedding(vec: np.ndarray) -> bytes:
    if vec.size == 0:
        return b""
    return np.asarray(vec, dtype="<f2").tobytes()


def unpack_float16_embeddings(blobs: list[bytes], *, dim: int = EMBEDDING_DIM) -> np.ndarray:
    if not blobs:
        return np.zeros((0, dim), dtype=np.float32)
    raw = b"".join(blobs)
    return np.frombuffer(raw, dtype="<f2").reshape(len(blobs), dim).astype(np.float32)


def _split_long_text(raw_text: str, max_chars: int = _MAX_CHUNK_CHARS) -> list[str]:
    clean = " ".join((raw_text or "").split())
    if not clean:
        return []
    if len(clean) <= max_chars:
        return [clean]

    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(clean) if s.strip()]
    parts: list[str] = []
    buf = ""
    for sent in sentences:
        if len(sent) > max_chars:
            if buf:
                parts.append(buf)
                buf = ""
            words = sent.split()
            wbuf = ""
            for word in words:
                if len(word) > max_chars:
                    if wbuf:
                        parts.append(wbuf)
                        wbuf = ""
                    parts.extend(
                        word[idx : idx + max_chars] for idx in range(0, len(word), max_chars)
                    )
                    continue
                cand = f"{wbuf} {word}" if wbuf else word
                if len(cand) <= max_chars:
                    wbuf = cand
                else:
                    if wbuf:
                        parts.append(wbuf)
                    wbuf = word
            if wbuf:
                parts.append(wbuf)
            continue
        cand = f"{buf} {sent}" if buf else sent
        if len(cand) <= max_chars:
            buf = cand
        else:
            if buf:
                parts.append(buf)
            buf = sent
    if buf:
        parts.append(buf)
    return parts


def _split_notes_markdown(notes: str) -> list[str]:
    raw = (notes or "").replace("\r\n", "\n").strip()
    if not raw:
        return []
    blocks: list[str] = []
    cur_lines: list[str] = []
    for line in raw.split("\n"):
        stripped = line.strip()
        if not stripped:
            if cur_lines:
                blocks.append("\n".join(cur_lines).strip())
                cur_lines = []
            continue
        if stripped.startswith("#") and cur_lines:
            blocks.append("\n".join(cur_lines).strip())
            cur_lines = [stripped]
        else:
            cur_lines.append(stripped)
    if cur_lines:
        blocks.append("\n".join(cur_lines).strip())

    out: list[str] = []
    for block in blocks:
        out.extend(_split_long_text(block, _MAX_CHUNK_CHARS))
    return out


def _pause_intervals(export_payload: dict[str, Any]) -> list[tuple[float, float]]:
    intervals: list[tuple[float, float]] = []
    for pw in export_payload.get("pause_windows") or []:
        if not isinstance(pw, dict):
            continue
        p_start = float(pw.get("offset_seconds") or 0.0)
        raw_end = pw.get("end_offset_seconds")
        p_end = float(raw_end) if raw_end is not None else float("inf")
        if p_end >= p_start:
            intervals.append((p_start, p_end))
    intervals.sort(key=lambda pair: pair[0])
    return intervals


def _opted_out_intervals(export_payload: dict[str, Any]) -> list[tuple[float, float]]:
    intervals: list[tuple[float, float]] = []
    for ow in export_payload.get("opted_out_windows") or []:
        if not isinstance(ow, dict):
            continue
        raw_start = ow.get("start_offset_seconds", ow.get("offset_seconds"))
        raw_end = ow.get("end_offset_seconds")
        if raw_start is None:
            continue
        o_start = float(raw_start)
        o_end = float(raw_end) if raw_end is not None else float("inf")
        if o_end >= o_start:
            intervals.append((o_start, o_end))
    intervals.sort(key=lambda pair: pair[0])
    return intervals


def _offset_in_pause(offset: float | None, pauses: list[tuple[float, float]]) -> bool:
    if offset is None or not pauses:
        return False
    val = float(offset)
    return any(p_start <= val <= p_end for p_start, p_end in pauses)


def _segment_overlaps_pause(start: float, end: float, pauses: list[tuple[float, float]]) -> bool:
    if not pauses:
        return False
    eff_end = end if end > start else start + 1e-6
    return any(start < p_end and eff_end > p_start for p_start, p_end in pauses)


def _interval_between(a: float, b: float, intervals: list[tuple[float, float]]) -> bool:
    if not intervals:
        return False
    lo, hi = (a, b) if a <= b else (b, a)
    return any(
        lo <= p_start <= hi or lo <= p_end <= hi or (p_start <= lo and hi <= p_end)
        for p_start, p_end in intervals
    )


def _resolve_active_topic(
    w_start: float,
    topic_markers: list[tuple[float, str]],
    pauses: list[tuple[float, float]],
) -> str | None:
    if not topic_markers:
        return None
    best_prior: tuple[float, str] | None = None
    for t_off, t_title in topic_markers:
        if t_off <= w_start + _TOPIC_LEAD_SECONDS and not _interval_between(t_off, w_start, pauses):
            best_prior = (t_off, t_title)
    if best_prior is not None:
        return best_prior[1]

    best_near: tuple[float, str] | None = None
    best_dist = _TOPIC_FALLBACK_SECONDS + 1.0
    for t_off, t_title in topic_markers:
        dist = abs(t_off - w_start)
        if (
            dist <= _TOPIC_FALLBACK_SECONDS
            and dist < best_dist
            and not _interval_between(t_off, w_start, pauses)
        ):
            best_dist = dist
            best_near = (t_off, t_title)
    return best_near[1] if best_near is not None else None


def _fmt_header(title: str, label: str, wall_clock: str | None = None) -> str:
    wc = _single_line(wall_clock)
    if wc:
        return f"[{title} | {label} | {wc}]"
    return f"[{title} | {label}]"


def _fmt_transcript_header(
    title: str,
    speaker_label: str,
    wall_clock: str | None = None,
    *,
    topic: str | None = None,
) -> str:
    clean_topic = _single_line(topic)[:_MAX_TOPIC_HEADER_CHARS].strip() if topic else ""
    parts = [title]
    if clean_topic:
        parts.append(f"Topic: {clean_topic}")
    parts.append(speaker_label)
    wc = _single_line(wall_clock)
    if wc:
        parts.append(wc)
    return "[" + " | ".join(parts) + "]"


def _parse_optional_offset(raw: object) -> float | None:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return float(raw)
    return None


def _pack_span_turns(turns: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Sub-split oversized turns and pack consecutive turns into bounded dialog windows."""
    atomic_turns: list[dict[str, Any]] = []
    for turn in turns:
        spk = _single_line(turn.get("speaker")) or "Sprecher"
        txt = _single_line(turn.get("text"))
        if not txt:
            continue
        t_start = float(turn.get("start") or 0.0)
        t_end = float(turn.get("end") or t_start)
        max_body = max(120, _MAX_TRANSCRIPT_CHUNK_CHARS - len(spk) - 2)
        pieces = _split_long_text(txt, max_body)
        if len(pieces) == 1:
            atomic_turns.append({"speaker": spk, "start": t_start, "end": t_end, "text": pieces[0]})
            continue
        total_len = max(1, sum(len(p) for p in pieces))
        dur = max(0.0, t_end - t_start)
        consumed = 0
        for piece in pieces:
            p_start = t_start + dur * (consumed / total_len)
            consumed += len(piece)
            p_end = t_start + dur * (consumed / total_len)
            atomic_turns.append({"speaker": spk, "start": p_start, "end": p_end, "text": piece})

    if not atomic_turns:
        return []

    def _turn_line_len(t: dict[str, Any]) -> int:
        return len(t["speaker"]) + 2 + len(t["text"])

    windows: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    cur_chars = 0

    for turn in atomic_turns:
        t_len = _turn_line_len(turn)
        if not cur:
            cur = [turn]
            cur_chars = t_len
            continue

        gap = float(turn["start"]) - float(cur[-1]["end"])
        span_dur = float(turn["end"]) - float(cur[0]["start"])
        next_chars = cur_chars + 1 + t_len
        should_split = (
            next_chars > _MAX_TRANSCRIPT_CHUNK_CHARS
            or span_dur > _MAX_WINDOW_SECONDS
            or (gap > _SILENCE_SPLIT_SECONDS and cur_chars >= _SILENCE_SPLIT_MIN_CHARS)
        )
        if not should_split:
            cur.append(turn)
            cur_chars = next_chars
            continue

        windows.append(cur)
        prev_last = cur[-1]
        prev_last_len = _turn_line_len(prev_last)
        if (
            prev_last_len <= _MAX_OVERLAP_TURN_CHARS
            and prev_last_len + 1 + t_len <= _MAX_TRANSCRIPT_CHUNK_CHARS
            and (float(turn["end"]) - float(prev_last["start"])) <= _MAX_WINDOW_SECONDS
        ):
            cur = [prev_last, turn]
            cur_chars = prev_last_len + 1 + t_len
        else:
            cur = [turn]
            cur_chars = t_len

    if cur:
        windows.append(cur)
    return windows


def _append_summary_chunks(
    summary: dict[str, Any],
    effective_title: str,
    pauses: list[tuple[float, float]],
    append_chunk: Callable[..., None],
) -> list[tuple[float, str]]:
    topic_markers: list[tuple[float, str]] = []
    for dec in summary.get("decisions") or []:
        if not isinstance(dec, dict):
            continue
        d_text = _single_line(dec.get("text"))
        d_off = _parse_optional_offset(dec.get("offset_seconds"))
        if not d_text or _offset_in_pause(d_off, pauses):
            continue
        d_wc = _single_line(dec.get("timestamp")) or None
        append_chunk(
            "decision",
            _fmt_header(effective_title, "Decision", d_wc),
            d_text,
            start_seconds=d_off,
            end_seconds=d_off,
            wall_clock=d_wc,
        )

    for act in summary.get("action_items") or []:
        if not isinstance(act, dict):
            continue
        task = _single_line(act.get("task"))
        a_off = _parse_optional_offset(act.get("offset_seconds"))
        if not task or _offset_in_pause(a_off, pauses):
            continue
        owner = _single_line(act.get("owner")) or "Team"
        due = _single_line(act.get("due"))
        a_wc = _single_line(act.get("timestamp")) or None
        body = f"{owner}: {task}" + (f" (due: {due})" if due else "")
        append_chunk(
            "action_item",
            _fmt_header(effective_title, f"Action ({owner})", a_wc),
            body,
            speaker_label=owner,
            start_seconds=a_off,
            end_seconds=a_off,
            wall_clock=a_wc,
        )

    sum_text = _single_line(summary.get("summary"))
    if sum_text:
        append_chunk("summary", _fmt_header(effective_title, "Summary"), sum_text)

    for topic in summary.get("topics") or []:
        if not isinstance(topic, dict):
            continue
        t_title = _single_line(topic.get("title"))
        t_details = _single_line(topic.get("details"))
        t_off = _parse_optional_offset(topic.get("offset_seconds"))
        if not (t_title or t_details) or _offset_in_pause(t_off, pauses):
            continue
        if t_off is not None and t_title:
            topic_markers.append((t_off, t_title))
        t_wc = _single_line(topic.get("timestamp")) or None
        label = f"Topic: {t_title}" if t_title else "Topic"
        body = f"{t_title}: {t_details}" if (t_title and t_details) else (t_title or t_details)
        append_chunk(
            "topic",
            _fmt_header(effective_title, label, t_wc),
            body,
            start_seconds=t_off,
            end_seconds=t_off,
            wall_clock=t_wc,
        )
    topic_markers.sort(key=lambda pair: pair[0])
    return topic_markers


def _append_keyframe_chunks(
    keyframes: list[Any],
    effective_title: str,
    origin_utc: str | None,
    pauses: list[tuple[float, float]],
    append_chunk: Callable[..., None],
) -> None:
    for kf in keyframes:
        if not isinstance(kf, dict):
            continue
        vc = kf.get("visual_context")
        if not isinstance(vc, dict):
            continue
        kf_off = _parse_optional_offset(kf.get("offset_seconds"))
        if _offset_in_pause(kf_off, pauses):
            continue
        view = _single_line(vc.get("view"))
        items = [_single_line(it) for it in (vc.get("items") or []) if _single_line(it)]
        terms = [_single_line(t) for t in (vc.get("terms") or []) if _single_line(t)]
        slide_parts: list[str] = []
        if view:
            slide_parts.append(view)
        if items:
            slide_parts.append("Visible: " + "; ".join(items))
        if terms:
            slide_parts.append("Terms: " + ", ".join(terms))
        if not slide_parts:
            continue
        presenter = _single_line(kf.get("presenter")) or "Screen"
        kf_wc = _single_line(kf.get("wall_clock")) or (
            wall_clock_time_de(origin_utc, kf_off)
            if (origin_utc and kf_off is not None)
            else (short_timestamp(kf_off) if kf_off is not None else None)
        )
        try:
            kf_uuid = uuid.UUID(str(kf.get("id") or ""))
        except ValueError:
            kf_uuid = None
        append_chunk(
            "slide",
            _fmt_header(effective_title, f"Slide ({presenter})", kf_wc),
            " | ".join(slide_parts),
            speaker_label=presenter,
            start_seconds=kf_off,
            end_seconds=kf_off,
            wall_clock=kf_wc,
            keyframe_id=kf_uuid,
        )


def _split_transcript_spans(
    raw_segments: list[Any],
    pauses: list[tuple[float, float]],
    opted_out: list[tuple[float, float]],
) -> list[list[dict[str, Any]]]:
    spans: list[list[dict[str, Any]]] = []
    cur_span: list[dict[str, Any]] = []
    prev_end: float | None = None
    for seg in raw_segments:
        if not isinstance(seg, dict):
            continue
        s_start = float(seg.get("start") or 0.0)
        s_end = float(seg.get("end") or s_start)
        if _segment_overlaps_pause(s_start, s_end, pauses):
            if cur_span:
                spans.append(cur_span)
                cur_span = []
            prev_end = None
            continue
        if (
            prev_end is not None
            and (
                _interval_between(prev_end, s_start, pauses)
                or _interval_between(prev_end, s_start, opted_out)
            )
            and cur_span
        ):
            spans.append(cur_span)
            cur_span = []
        cur_span.append(seg)
        prev_end = max(prev_end, s_end) if prev_end is not None else s_end
    if cur_span:
        spans.append(cur_span)
    return spans


def build_protocol_chunks(
    export_payload: dict[str, Any],
    *,
    recording_title: str | None,
    provider: str,
) -> list[ChunkSpec]:
    """Deterministically build ordered `ChunkSpec` entries from curated `export_data()`."""
    effective_title = _single_line(recording_title) or f"{provider} meeting"
    pauses = _pause_intervals(export_payload)
    opted_out = _opted_out_intervals(export_payload)
    origin_utc = export_payload.get("time_origin_utc")
    chunks: list[ChunkSpec] = []
    next_chunk_index = 0

    def _append(
        kind: str,
        header: str,
        content: str,
        *,
        speaker_label: str | None = None,
        start_seconds: float | None = None,
        end_seconds: float | None = None,
        wall_clock: str | None = None,
        keyframe_id: uuid.UUID | None = None,
    ) -> None:
        nonlocal next_chunk_index
        clean_content = content.strip()
        if not clean_content:
            return
        chunks.append(
            ChunkSpec(
                chunk_index=next_chunk_index,
                chunk_kind=kind,
                header=header,
                content=clean_content,
                speaker_label=speaker_label,
                start_seconds=start_seconds,
                end_seconds=end_seconds,
                wall_clock=_single_line(wall_clock) or None,
                keyframe_id=keyframe_id,
            )
        )
        next_chunk_index += 1

    summary = export_payload.get("summary")
    topic_markers = (
        _append_summary_chunks(summary, effective_title, pauses, _append)
        if isinstance(summary, dict)
        else []
    )

    notes_raw = str(export_payload.get("notes") or "")
    for para in _split_notes_markdown(notes_raw):
        _append("notes", _fmt_header(effective_title, "Notes"), para)

    _append_keyframe_chunks(
        list(export_payload.get("keyframes") or []), effective_title, origin_utc, pauses, _append
    )

    for span_segments in _split_transcript_spans(
        list(export_payload.get("segments") or []), pauses, opted_out
    ):
        # Leave a +1 chunk_index gap before each transcript span so Small-to-Big
        # `(recording_id, chunk_index +/- 1)` lookups cannot cross #pause, opt-out,
        # or non-transcript boundaries.
        if chunks:
            next_chunk_index += 1
        grouped = group_transcript_turns(span_segments, max_turn_chars=_MAX_TRANSCRIPT_CHUNK_CHARS)
        for window in _pack_span_turns(grouped):
            distinct_speakers: list[str] = []
            seen_spk: set[str] = set()
            for t in window:
                spk = t["speaker"]
                if spk.lower() not in seen_spk:
                    seen_spk.add(spk.lower())
                    distinct_speakers.append(spk)
            speaker_label = ", ".join(distinct_speakers)
            w_start = float(window[0]["start"])
            w_end = float(window[-1]["end"])
            w_wc = (
                wall_clock_time_de(origin_utc, w_start) if origin_utc else short_timestamp(w_start)
            )
            active_topic = _resolve_active_topic(w_start, topic_markers, pauses)
            content = "\n".join(f"{t['speaker']}: {t['text']}" for t in window)
            _append(
                "transcript",
                _fmt_transcript_header(effective_title, speaker_label, w_wc, topic=active_topic),
                content,
                speaker_label=speaker_label,
                start_seconds=w_start,
                end_seconds=w_end,
                wall_clock=w_wc,
            )

    return chunks


def purge_recording_rag_chunks(
    db: Session,
    recording_id: uuid.UUID,
    *,
    keyframe_id: uuid.UUID | None = None,
) -> None:
    """Synchronously delete `protocol_chunks` rows for a recording (or one deleted keyframe)."""
    stmt = delete(ProtocolChunk).where(ProtocolChunk.recording_id == recording_id)
    if keyframe_id is not None:
        stmt = stmt.where(ProtocolChunk.keyframe_id == keyframe_id)
    db.execute(stmt)


def invalidate_recording_rag_index(meta: dict[str, Any]) -> dict[str, Any]:
    """Mark `protocol_meta` dirty so `rag_index_pass` refreshes chunks out-of-lock."""
    meta.pop("rag_indexed_model", None)
    return meta


def _index_single_recording(
    engine,
    rec_id: uuid.UUID,
    *,
    active_model: str,
    settings: Settings,
) -> bool:
    with Session(engine) as db:
        rec = db.get(Recording, rec_id)
        if (
            rec is None
            or rec.processing != "completed"
            or rec.transcript_deleted_at is not None
            or rec.metadata_deleted_at is not None
        ):
            db.rollback()
            return False
        snap_title = rec.title
        snap_provider = rec.provider
        snap_meta = copy.deepcopy(rec.protocol_meta or {})
        exp_payload = export_data(db, rec)
        db.rollback()

    chunks = build_protocol_chunks(
        exp_payload,
        recording_title=snap_title,
        provider=snap_provider,
    )
    if chunks and active_model != LEXICAL_ONLY_MODEL_ID:
        passages = [f"{c.header} {c.content}" for c in chunks]
        vecs = embed_texts(passages, role="passage", settings=settings)
    else:
        vecs = np.zeros((len(chunks), 0), dtype=np.float32)

    eff_dim = int(vecs.shape[1]) if vecs.ndim == 2 else 0
    eff_model = active_model if (eff_dim == EMBEDDING_DIM or not chunks) else LEXICAL_ONLY_MODEL_ID

    with Session(engine) as db:
        locked = db.scalar(
            select(Recording).where(Recording.id == rec_id).with_for_update(skip_locked=True)
        )
        if (
            locked is None
            or locked.processing != "completed"
            or locked.transcript_deleted_at is not None
            or locked.metadata_deleted_at is not None
            or locked.title != snap_title
            or dict(locked.protocol_meta or {}) != snap_meta
        ):
            db.rollback()
            return False

        db.execute(delete(ProtocolChunk).where(ProtocolChunk.recording_id == rec_id))
        if chunks:
            rows_params = [
                {
                    "id": uuid.uuid4(),
                    "recording_id": rec_id,
                    "chunk_index": c.chunk_index,
                    "chunk_kind": c.chunk_kind,
                    "speaker_label": c.speaker_label,
                    "start_seconds": c.start_seconds,
                    "end_seconds": c.end_seconds,
                    "wall_clock": c.wall_clock,
                    "keyframe_id": c.keyframe_id,
                    "header": c.header,
                    "content": c.content,
                    "embedding_model": eff_model,
                    "embedding_dim": eff_dim,
                    "embedding": (
                        pack_float16_embedding(vecs[idx]) if eff_dim == EMBEDDING_DIM else b""
                    ),
                }
                for idx, c in enumerate(chunks)
            ]
            db.execute(_INSERT_CHUNK_SQL, rows_params)

        next_meta = dict(locked.protocol_meta or {})
        next_meta["rag_indexed_model"] = eff_model
        locked.protocol_meta = next_meta
        db.commit()
        return True


def rag_index_batch(engine, *, settings: Settings | None = None) -> int:
    """Index up to 5 completed recordings out-of-lock; returns count of recordings processed."""
    settings = settings or get_settings()
    active_model = active_embedding_model_id(settings)
    # Use AUTOCOMMIT on the advisory-lock connection so the session-level lock stays held
    # across ONNX inference without leaving a PostgreSQL connection idle in transaction.
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as lock_conn:
        acquired = bool(
            lock_conn.execute(
                text("SELECT pg_try_advisory_lock(:lock_key)"),
                {"lock_key": _RAG_INDEX_ADVISORY_LOCK_KEY},
            ).scalar()
        )
        if not acquired:
            return 0
        try:
            with Session(engine) as db:
                candidate_ids = list(
                    db.scalars(
                        select(Recording.id)
                        .where(
                            Recording.processing == "completed",
                            Recording.transcript_deleted_at.is_(None),
                            Recording.metadata_deleted_at.is_(None),
                            func.coalesce(Recording.protocol_meta["rag_indexed_model"].astext, "")
                            != active_model,
                        )
                        .order_by(Recording.starts_at.desc(), Recording.id.desc())
                        .limit(_INDEX_BATCH_RECORDINGS)
                    ).all()
                )

            indexed = 0
            for rec_id in candidate_ids:
                try:
                    if _index_single_recording(
                        engine, rec_id, active_model=active_model, settings=settings
                    ):
                        indexed += 1
                except Exception as exc:
                    logger.warning("RAG indexing failed for recording %s: %s", rec_id, exc)

            return indexed
        finally:
            try:
                lock_conn.execute(
                    text("SELECT pg_advisory_unlock(:lock_key)"),
                    {"lock_key": _RAG_INDEX_ADVISORY_LOCK_KEY},
                )
            except Exception as exc:
                logger.debug("RAG advisory unlock skipped after connection error: %s", exc)


def rag_index_pass(engine) -> bool:
    """Periodic background pass; always returns False so `processing_loop` paces at 5s."""
    rag_index_batch(engine)
    return False


def _sanitize_or_phrase(raw: str) -> str:
    cleaned = " ".join(_STRIP_WEBSEARCH_RE.sub(" ", raw or "").split())[:60]
    if not cleaned:
        return ""
    if cleaned.upper() in ("OR", "AND", "NOT"):
        return ""
    return cleaned


def _build_or_disjunction_query(query: str, extra_terms: list[str]) -> str:
    terms: list[str] = []
    seen: set[str] = set()

    def _add(raw_tok: str, *, filter_stopwords: bool) -> None:
        clean = _sanitize_or_phrase(raw_tok)
        if not clean or len(clean) < 2:
            return
        low = clean.lower()
        if filter_stopwords and low in _BILINGUAL_STOPWORDS:
            return
        if low in seen:
            return
        seen.add(low)
        terms.append(f'"{clean}"')

    for tok in _QUERY_TOKEN_RE.findall(query):
        _add(tok, filter_stopwords=True)
        if len(terms) >= 12:
            break
    for ext in extra_terms:
        _add(ext, filter_stopwords=False)
        if len(terms) >= 24:
            break
    return " OR ".join(terms)


def _build_identifier_or_query(query: str, glossary_terms: list[str]) -> str:
    """Build `'simple'` OR-disjunction strictly for code/ID tokens and glossary terms."""
    terms: list[str] = []
    seen: set[str] = set()

    def _add(raw_tok: str) -> None:
        clean = _sanitize_or_phrase(raw_tok)
        if not clean or len(clean) < 2:
            return
        low = clean.lower()
        if low in seen:
            return
        seen.add(low)
        terms.append(f'"{clean}"')

    for tok in _QUERY_TOKEN_RE.findall(query):
        if _IDENTIFIER_TOKEN_RE.match(tok):
            _add(tok)
            if len(terms) >= 12:
                break
    for gterm in glossary_terms:
        _add(gterm)
        if len(terms) >= 20:
            break
    return " OR ".join(terms)


def _dedup_overlap_lines(
    hit_content: str,
    neighbor_content: str,
    *,
    side: Literal["before", "after"],
) -> str | None:
    hit_lines = [ln.strip() for ln in hit_content.splitlines() if ln.strip()]
    nbr_lines = [ln.strip() for ln in neighbor_content.splitlines() if ln.strip()]
    if not nbr_lines:
        return None
    if hit_lines:
        if side == "before" and nbr_lines[-1] == hit_lines[0]:
            nbr_lines = nbr_lines[:-1]
        elif side == "after" and nbr_lines[0] == hit_lines[-1]:
            nbr_lines = nbr_lines[1:]
    joined = "\n".join(nbr_lines).strip()
    return joined or None


def _fetch_neighbor_context(
    db: Session,
    selected: list[tuple[ProtocolChunk, Recording]],
) -> dict[uuid.UUID, tuple[str | None, str | None]]:
    """Fetch bounded adjacent `transcript` chunks via one `IN (...)` query."""
    selected_keys = {(chunk.recording_id, chunk.chunk_index) for chunk, _ in selected}
    pairs: set[tuple[uuid.UUID, int]] = set()
    for chunk, _ in selected:
        # Only `:v2` chunks guarantee index-time +1 gaps across #pause and opt-out boundaries.
        if chunk.chunk_kind != "transcript" or not chunk.embedding_model.endswith(":v2"):
            continue
        prev_key = (chunk.recording_id, chunk.chunk_index - 1)
        if chunk.chunk_index > 0 and prev_key not in selected_keys:
            pairs.add(prev_key)
        next_key = (chunk.recording_id, chunk.chunk_index + 1)
        if next_key not in selected_keys:
            pairs.add(next_key)
    if not pairs:
        return {}

    rows = list(
        db.scalars(
            select(ProtocolChunk).where(
                tuple_(ProtocolChunk.recording_id, ProtocolChunk.chunk_index).in_(pairs),
                ProtocolChunk.chunk_kind == "transcript",
            )
        ).all()
    )
    by_key: dict[tuple[uuid.UUID, int], ProtocolChunk] = {
        (row.recording_id, row.chunk_index): row for row in rows
    }

    context_map: dict[uuid.UUID, tuple[str | None, str | None]] = {}
    for chunk, _ in selected:
        if chunk.chunk_kind != "transcript" or not chunk.embedding_model.endswith(":v2"):
            continue
        before_text: str | None = None
        after_text: str | None = None

        prev_key = (chunk.recording_id, chunk.chunk_index - 1)
        prev_row = None if prev_key in selected_keys else by_key.get(prev_key)
        if (
            prev_row is not None
            and prev_row.embedding_model == chunk.embedding_model
            and prev_row.start_seconds is not None
            and prev_row.end_seconds is not None
            and chunk.start_seconds is not None
            and chunk.end_seconds is not None
            and prev_row.start_seconds <= chunk.start_seconds
            and prev_row.end_seconds <= chunk.end_seconds
            and (chunk.start_seconds - prev_row.end_seconds) <= _NEIGHBOR_MAX_GAP_SECONDS
        ):
            before_text = _dedup_overlap_lines(chunk.content, prev_row.content, side="before")

        next_key = (chunk.recording_id, chunk.chunk_index + 1)
        next_row = None if next_key in selected_keys else by_key.get(next_key)
        if (
            next_row is not None
            and next_row.embedding_model == chunk.embedding_model
            and next_row.start_seconds is not None
            and next_row.end_seconds is not None
            and chunk.start_seconds is not None
            and chunk.end_seconds is not None
            and chunk.start_seconds <= next_row.start_seconds
            and chunk.end_seconds <= next_row.end_seconds
            and (next_row.start_seconds - chunk.end_seconds) <= _NEIGHBOR_MAX_GAP_SECONDS
        ):
            after_text = _dedup_overlap_lines(chunk.content, next_row.content, side="after")

        context_map[chunk.id] = (before_text, after_text)
    return context_map


def _run_lexical_search(
    db: Session,
    chunk_filters: list[Any],
    q_clean: str,
    local_expanded: list[str],
    all_expanded: list[str],
) -> dict[uuid.UUID, int]:
    or_query_str = _build_or_disjunction_query(q_clean, all_expanded)
    simple_or_str = _build_identifier_or_query(q_clean, local_expanded)
    tsq_parts: list[Any] = [
        func.websearch_to_tsquery("simple", q_clean),
        func.websearch_to_tsquery("german", q_clean),
        func.websearch_to_tsquery("english", q_clean),
    ]
    if simple_or_str:
        tsq_parts.append(func.websearch_to_tsquery("simple", simple_or_str))
    if or_query_str:
        tsq_parts.append(func.websearch_to_tsquery("german", or_query_str))
        tsq_parts.append(func.websearch_to_tsquery("english", or_query_str))
    combined_tsq = tsq_parts[0]
    for part in tsq_parts[1:]:
        combined_tsq = combined_tsq.op("||")(part)

    lex_ids = list(
        db.scalars(
            select(ProtocolChunk.id)
            .where(*chunk_filters, ProtocolChunk.search_tsv.op("@@")(combined_tsq))
            .order_by(
                func.ts_rank_cd(ProtocolChunk.search_tsv, combined_tsq, 32).desc(),
                ProtocolChunk.recording_id.asc(),
                ProtocolChunk.chunk_index.asc(),
            )
            .limit(100)
        ).all()
    )
    return {cid: idx for idx, cid in enumerate(lex_ids, start=1)}


def _run_vector_search(
    db: Session,
    chunk_filters: list[Any],
    *,
    q_clean: str,
    canonical_expanded: list[str],
    active_model: str,
    has_lex_ranks: bool,
    settings: Settings,
) -> tuple[dict[uuid.UUID, int], bool]:
    vec_filters = [
        *chunk_filters,
        ProtocolChunk.embedding_model == active_model,
        ProtocolChunk.embedding_dim == EMBEDDING_DIM,
    ]
    vec_rows = list(
        db.execute(
            select(ProtocolChunk.id, ProtocolChunk.embedding)
            .join(Recording, Recording.id == ProtocolChunk.recording_id)
            .where(*vec_filters)
            .order_by(Recording.starts_at.desc(), ProtocolChunk.chunk_index.asc())
            .limit(MAX_VECTOR_SCAN_CHUNKS + 1)
        ).all()
    )
    scanned_capped = len(vec_rows) > MAX_VECTOR_SCAN_CHUNKS
    if scanned_capped:
        vec_rows = vec_rows[:MAX_VECTOR_SCAN_CHUNKS]
    if not vec_rows:
        return {}, scanned_capped

    dense_query = (
        f"{q_clean} ({', '.join(canonical_expanded[:4])})" if canonical_expanded else q_clean
    )
    q_mat = embed_texts([dense_query], role="query", settings=settings)
    if q_mat.shape != (1, EMBEDDING_DIM):
        return {}, scanned_capped

    q_vec = q_mat[0]
    valid_ids: list[uuid.UUID] = []
    valid_blobs: list[bytes] = []
    expected_bytes = EMBEDDING_DIM * 2
    for cid, blob in vec_rows:
        if blob and len(blob) == expected_bytes:
            valid_ids.append(cid)
            valid_blobs.append(bytes(blob))
    if not valid_blobs:
        return {}, scanned_capped

    matrix = unpack_float16_embeddings(valid_blobs, dim=EMBEDDING_DIM)
    scores = matrix @ q_vec
    top_n = min(100, len(valid_ids))
    if len(valid_ids) > top_n:
        top_idx = np.argpartition(-scores, top_n - 1)[:top_n]
        top_idx = top_idx[np.argsort(-scores[top_idx], kind="stable")]
    else:
        top_idx = np.argsort(-scores, kind="stable")
    min_cos = VECTOR_ONLY_MIN_COSINE if not has_lex_ranks else HYBRID_MIN_COSINE
    vec_ranks: dict[uuid.UUID, int] = {}
    rank = 1
    for idx in top_idx:
        if float(scores[idx]) < min_cos:
            continue
        vec_ranks[valid_ids[int(idx)]] = rank
        rank += 1
    return vec_ranks, scanned_capped


def _select_diverse_hits(
    fetched: list[tuple[ProtocolChunk, Recording]],
    *,
    recording_id: uuid.UUID | None,
    eff_limit: int,
) -> list[tuple[ProtocolChunk, Recording]]:
    if recording_id is not None:
        return [(row[0], row[1]) for row in fetched[:eff_limit]]
    selected: list[tuple[ProtocolChunk, Recording]] = []
    overflow: list[tuple[ProtocolChunk, Recording]] = []
    per_rec: dict[uuid.UUID, int] = {}
    for pair in fetched:
        rid = pair[0].recording_id
        if per_rec.get(rid, 0) < 3:
            per_rec[rid] = per_rec.get(rid, 0) + 1
            selected.append(pair)
            if len(selected) >= eff_limit:
                break
        else:
            overflow.append(pair)
    if len(selected) < eff_limit and overflow:
        selected.extend(overflow[: eff_limit - len(selected)])
    return selected


def search_protocol_chunks(
    db: Session,
    principal: Principal,
    *,
    query: str,
    recording_id: uuid.UUID | None = None,
    speaker: str | None = None,
    kind: str = "all",
    since: str | None = None,
    until: str | None = None,
    provider: str | None = None,
    limit: int = 10,
    context_window: int = 0,
    settings: Settings | None = None,
) -> SearchResult:
    """Execute RBAC-pre-filtered hybrid PostgreSQL `tsvector` + local ONNX RRF search."""
    settings = settings or get_settings()
    q_clean = " ".join((query or "").split())
    if not q_clean:
        raise ValueError("query must be a non-empty string.")
    eff_kind = (kind or "all").strip().lower()
    if eff_kind not in VALID_SEARCH_KINDS:
        raise ValueError(f"Invalid kind {kind!r}; expected one of {', '.join(VALID_SEARCH_KINDS)}.")
    eff_provider = (provider or "").strip().lower() or None
    if eff_provider is not None and eff_provider not in VALID_PROVIDERS:
        raise ValueError(
            f"Invalid provider {provider!r}; expected one of {', '.join(VALID_PROVIDERS)}."
        )
    since_dt = parse_date_bound(since, "since", is_upper=False)
    until_dt = parse_date_bound(until, "until", is_upper=True)
    eff_limit = max(1, min(30, int(limit)))
    eff_context_window = max(0, min(1, int(context_window)))
    speaker_filter = (speaker or "").strip()

    lexical_only = not embedder_is_available(settings)
    active_model = active_embedding_model_id(settings)

    base_stmt = select(Recording.id).where(
        Recording.metadata_deleted_at.is_(None),
        Recording.transcript_deleted_at.is_(None),
    )
    if recording_id is not None:
        base_stmt = base_stmt.where(Recording.id == recording_id)
    if since_dt is not None:
        base_stmt = base_stmt.where(Recording.ends_at >= since_dt)
    if until_dt is not None:
        base_stmt = base_stmt.where(Recording.starts_at <= until_dt)

    auth_stmt, empty_for_principal = apply_recordings_search_filters(
        base_stmt,
        principal=principal,
        provider=eff_provider,
        processing="completed",
        q=None,
    )
    if empty_for_principal:
        return SearchResult(hits=[], scanned_capped=False, lexical_only=lexical_only)

    allowed_rec_ids = list(db.scalars(auth_stmt).all())
    if not allowed_rec_ids:
        return SearchResult(hits=[], scanned_capped=False, lexical_only=lexical_only)

    ordered_terms, alias_to_canonical = resolve_principal_search_glossary(db, principal, settings)
    canonical_expanded, alias_expanded = expand_query_with_local_glossary_split(
        q_clean, ordered_terms, alias_to_canonical
    )
    local_expanded = [*canonical_expanded, *alias_expanded]
    db.rollback()
    llm_expanded = expand_search_query(q_clean, ordered_terms[:40], settings=settings)
    all_expanded = [*local_expanded, *llm_expanded]

    chunk_filters: list[Any] = [ProtocolChunk.recording_id.in_(allowed_rec_ids)]
    if eff_kind != "all":
        chunk_filters.append(ProtocolChunk.chunk_kind == eff_kind)
    if speaker_filter:
        escaped_spk = speaker_filter.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        spk_needle = f"%{escaped_spk}%"
        chunk_filters.append(
            or_(
                ProtocolChunk.speaker_label.ilike(spk_needle, escape="\\"),
                and_(
                    ProtocolChunk.speaker_label.is_(None),
                    ProtocolChunk.content.ilike(spk_needle, escape="\\"),
                ),
            )
        )

    lex_ranks = _run_lexical_search(db, chunk_filters, q_clean, local_expanded, all_expanded)
    vec_ranks: dict[uuid.UUID, int] = {}
    scanned_capped = False
    if not lexical_only:
        vec_ranks, scanned_capped = _run_vector_search(
            db,
            chunk_filters,
            q_clean=q_clean,
            canonical_expanded=canonical_expanded,
            active_model=active_model,
            has_lex_ranks=bool(lex_ranks),
            settings=settings,
        )

    candidate_ids = set(lex_ranks) | set(vec_ranks)
    if not candidate_ids:
        return SearchResult(hits=[], scanned_capped=scanned_capped, lexical_only=lexical_only)

    rrf_scores: dict[uuid.UUID, float] = {}
    best_arm_rank: dict[uuid.UUID, int] = {}
    for cid in candidate_ids:
        r_vec = vec_ranks.get(cid)
        r_lex = lex_ranks.get(cid)
        rrf_scores[cid] = (1.0 / (RRF_K + r_vec) if r_vec is not None else 0.0) + (
            1.0 / (RRF_K + r_lex) if r_lex is not None else 0.0
        )
        best_arm_rank[cid] = min(
            r_vec if r_vec is not None else 10_000,
            r_lex if r_lex is not None else 10_000,
        )

    fetched: list[tuple[ProtocolChunk, Recording]] = [
        (row[0], row[1])
        for row in db.execute(
            select(ProtocolChunk, Recording)
            .join(Recording, Recording.id == ProtocolChunk.recording_id)
            .where(ProtocolChunk.id.in_(candidate_ids))
        ).all()
    ]
    if eff_kind == "all":
        for chunk, _ in fetched:
            rrf_scores[chunk.id] *= _KIND_WEIGHTS.get(chunk.chunk_kind, 1.0)

    fetched.sort(
        key=lambda row: (
            -rrf_scores[row[0].id],
            best_arm_rank[row[0].id],
            -row[1].starts_at.timestamp(),
            row[0].chunk_index,
        )
    )
    selected = _select_diverse_hits(fetched, recording_id=recording_id, eff_limit=eff_limit)
    neighbor_ctx = _fetch_neighbor_context(db, selected) if eff_context_window > 0 else {}

    hits = [
        SearchHit(
            chunk_id=chunk.id,
            recording_id=rec.id,
            recording_title=_single_line(rec.title) or f"{rec.provider} meeting",
            recording_provider=rec.provider,
            recording_starts_at=rec.starts_at,
            chunk_index=chunk.chunk_index,
            chunk_kind=chunk.chunk_kind,
            speaker_label=chunk.speaker_label,
            start_seconds=chunk.start_seconds,
            end_seconds=chunk.end_seconds,
            wall_clock=chunk.wall_clock,
            keyframe_id=chunk.keyframe_id,
            content=chunk.content,
            rrf_score=rrf_scores[chunk.id],
            context_before=neighbor_ctx.get(chunk.id, (None, None))[0],
            context_after=neighbor_ctx.get(chunk.id, (None, None))[1],
        )
        for chunk, rec in selected
    ]
    return SearchResult(hits=hits, scanned_capped=scanned_capped, lexical_only=lexical_only)
