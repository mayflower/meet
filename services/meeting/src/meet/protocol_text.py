"""Pure text, timestamp, citation, and summary-list normalization helpers."""

import math
import re
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

BERLIN_TZ = ZoneInfo("Europe/Berlin")
WEEKDAYS_DE = ("Mo.", "Di.", "Mi.", "Do.", "Fr.", "Sa.", "So.")

PROVIDER_LABELS = {
    "google_meet": "Google Meet",
    "teams": "Microsoft Teams",
    "webex": "Cisco Webex",
    "zoom": "Zoom",
}

_CITATION_TS_RE = re.compile(r"^\s*\[?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*\]?\s*$")


def provider_label(provider: str | None) -> str:
    if not provider:
        return "Konferenz"
    return PROVIDER_LABELS.get(provider, provider)


def single_line(value: object) -> str:
    return " ".join(str(value or "").split())


def parse_iso_utc(raw: object) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        dt = datetime.fromisoformat(raw.strip())
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    except ValueError:
        return None


def format_date_short_de(iso_str: str | None) -> str:
    if not iso_str:
        return "unbekannt"
    try:
        dt = datetime.fromisoformat(iso_str).astimezone(BERLIN_TZ)
        return dt.strftime("%d.%m.%Y")
    except ValueError:
        return iso_str


def format_period_de(start_iso: str | None, end_iso: str | None) -> str:
    if not start_iso:
        return "unbekannt"
    try:
        start_dt = datetime.fromisoformat(start_iso).astimezone(BERLIN_TZ)
        weekday = WEEKDAYS_DE[start_dt.weekday()]
        if not end_iso:
            return f"{weekday}, {start_dt:%d.%m.%Y · %H:%M} Uhr"
        end_dt = datetime.fromisoformat(end_iso).astimezone(BERLIN_TZ)
        if start_dt.date() == end_dt.date():
            return f"{weekday}, {start_dt:%d.%m.%Y · %H:%M} – {end_dt:%H:%M} Uhr"
        end_weekday = WEEKDAYS_DE[end_dt.weekday()]
        return (
            f"{weekday}, {start_dt:%d.%m.%Y %H:%M} Uhr – {end_weekday}, {end_dt:%d.%m.%Y %H:%M} Uhr"
        )
    except ValueError:
        return f"{start_iso} bis {end_iso or 'unbekannt'}"


def format_duration_de(seconds: float) -> str:
    total = max(0, round(seconds))
    if total == 0:
        return "0 Sek."
    if total < 60:
        return f"{total} Sek."
    minutes, secs = divmod(total, 60)
    if minutes < 60:
        return f"{minutes} Min. {secs} Sek." if secs else f"{minutes} Min."
    hours, mins = divmod(minutes, 60)
    return f"{hours} Std. {mins} Min." if mins else f"{hours} Std."


def short_timestamp(seconds: float) -> str:
    total = max(0, int(seconds))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    if hours > 0:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def wall_clock_time_de(origin_iso: str | None, offset_seconds: float) -> str:
    if not origin_iso:
        return short_timestamp(offset_seconds)
    try:
        origin_dt = datetime.fromisoformat(origin_iso)
        if origin_dt.tzinfo is None:
            origin_dt = origin_dt.replace(tzinfo=UTC)
        wall_dt = (origin_dt + timedelta(seconds=max(0.0, float(offset_seconds)))).astimezone(
            BERLIN_TZ
        )
        return wall_dt.strftime("%H:%M:%S")
    except ValueError, TypeError:
        return short_timestamp(offset_seconds)


def apply_text_replacements(value: str, term_replacements: dict[str, str]) -> str:
    if not value or not term_replacements:
        return value
    valid = [(k, v) for k, v in term_replacements.items() if k]
    if not valid:
        return value
    # Single-pass longest-first match with word boundaries so replacements never corrupt
    # substrings inside unrelated words (e.g. "ai" -> "AI" in "said") or chain into each other.
    valid.sort(key=lambda kv: len(kv[0]), reverse=True)
    parts: list[str] = []
    lookup: dict[str, str] = {}
    for old_t, new_t in valid:
        lookup[old_t] = new_t
        esc = re.escape(old_t)
        prefix = r"(?<!\w)" if (old_t[0].isalnum() or old_t[0] == "_") else ""
        suffix = r"(?!\w)" if (old_t[-1].isalnum() or old_t[-1] == "_") else ""
        parts.append(f"{prefix}{esc}{suffix}")
    pattern = re.compile("|".join(parts))
    return pattern.sub(lambda m: lookup.get(m.group(0), m.group(0)), value)


def resolve_citation_timestamp(
    raw_timestamp: object,
    raw_offset: object = None,
    *,
    origin_utc: str | None = None,
    segments: list[dict] | tuple = (),
    keyframes: list[dict] | tuple = (),
) -> tuple[str | None, float | None]:
    """Validate and snap a wall-clock or relative citation timestamp to a recording offset."""
    max_span = max(
        [
            *(float(s.get("end") or 0.0) for s in segments if isinstance(s, dict)),
            *(float(k.get("offset_seconds") or 0.0) for k in keyframes if isinstance(k, dict)),
            0.0,
        ]
    )
    has_timeline = bool(segments or keyframes)
    upper_bound = max_span + 90.0 if has_timeline else 86400.0 * 3

    cand_offset: float | None = None
    if (
        isinstance(raw_offset, (int, float))
        and not isinstance(raw_offset, bool)
        and math.isfinite(raw_offset)
        and 0.0 <= float(raw_offset) <= upper_bound
    ):
        cand_offset = float(raw_offset)

    ts_str = single_line(raw_timestamp)
    if cand_offset is None and ts_str:
        m = _CITATION_TS_RE.match(ts_str)
        if m:
            p1 = int(m.group(1))
            p2 = int(m.group(2))
            p3 = int(m.group(3)) if m.group(3) is not None else None
            if p2 < 60 and (p3 is None or p3 < 60):
                origin_dt = parse_iso_utc(origin_utc) if origin_utc else None
                if origin_dt is not None and p1 < 24:
                    origin_berlin = origin_dt.astimezone(BERLIN_TZ)
                    sec_val = p3 if p3 is not None else 0
                    for day_shift in (0, 1, -1):
                        base_day = origin_berlin + timedelta(days=day_shift)
                        wall_dt = base_day.replace(
                            hour=p1, minute=p2, second=sec_val, microsecond=0
                        )
                        wall_off = (wall_dt - origin_berlin).total_seconds()
                        if -20.0 <= wall_off <= upper_bound:
                            cand_offset = max(0.0, wall_off)
                            break
                if cand_offset is None:
                    rel_off = (
                        float(p1 * 3600 + p2 * 60 + p3) if p3 is not None else float(p1 * 60 + p2)
                    )
                    if 0.0 <= rel_off <= upper_bound:
                        cand_offset = rel_off

    if cand_offset is None:
        return None, None

    snapped = cand_offset
    overlapping = [
        float(s.get("start") or 0.0)
        for s in segments
        if isinstance(s, dict)
        and float(s.get("start") or 0.0) - 2.5 <= cand_offset <= float(s.get("end") or 0.0) + 2.0
    ]
    if overlapping:
        snapped = min(overlapping, key=lambda st: abs(st - cand_offset))
    else:
        anchors = [
            *(float(s.get("start") or 0.0) for s in segments if isinstance(s, dict)),
            *(float(k.get("offset_seconds") or 0.0) for k in keyframes if isinstance(k, dict)),
        ]
        near = [a for a in anchors if abs(a - cand_offset) <= 15.0]
        if near:
            snapped = min(near, key=lambda a: abs(a - cand_offset))

    snapped = round(max(0.0, snapped), 2)
    label = wall_clock_time_de(origin_utc, snapped) if origin_utc else short_timestamp(snapped)
    return label, snapped


def _resolve_item_citation(
    raw_timestamp: object,
    raw_offset: object,
    *,
    prefer_timestamp: bool,
    origin_utc: str | None,
    segments: list[dict[str, Any]],
    keyframes: list[dict[str, Any]],
) -> tuple[str | None, float | None]:
    effective_offset = (
        raw_offset if (not prefer_timestamp or not str(raw_timestamp or "").strip()) else None
    )
    return resolve_citation_timestamp(
        raw_timestamp,
        effective_offset,
        origin_utc=origin_utc,
        segments=segments,
        keyframes=keyframes,
    )


def normalize_decisions_list(
    raw_list: Any,
    *,
    origin_utc: str | None,
    segments: list[dict[str, Any]],
    keyframes: list[dict[str, Any]],
    strict: bool = False,
    allow_strings: bool = False,
    prefer_timestamp: bool = True,
) -> list[dict[str, Any]]:
    if not isinstance(raw_list, list):
        if strict:
            raise ValueError("decisions must be an array of {text, timestamp?, offset_seconds?}.")
        return []
    out: list[dict[str, Any]] = []
    for raw in raw_list:
        if allow_strings and isinstance(raw, str):
            txt = single_line(raw)
            if txt:
                out.append({"text": txt})
            continue
        if not isinstance(raw, dict):
            if strict:
                raise ValueError("each decision must be an object with a 'text' string.")
            continue
        txt = single_line(raw.get("text") or raw.get("decision"))
        if not txt:
            continue
        item: dict[str, Any] = {"text": txt}
        ts, off = _resolve_item_citation(
            raw.get("timestamp"),
            raw.get("offset_seconds"),
            prefer_timestamp=prefer_timestamp,
            origin_utc=origin_utc,
            segments=segments,
            keyframes=keyframes,
        )
        if ts and off is not None:
            item["timestamp"] = ts
            item["offset_seconds"] = off
        out.append(item)
    return out


def normalize_topics_list(
    raw_list: Any,
    *,
    origin_utc: str | None,
    segments: list[dict[str, Any]],
    keyframes: list[dict[str, Any]],
    strict: bool = False,
    prefer_timestamp: bool = True,
) -> list[dict[str, Any]]:
    if not isinstance(raw_list, list):
        if strict:
            raise ValueError("topics must be an array of {title, details, timestamp?}.")
        return []
    out: list[dict[str, Any]] = []
    for raw in raw_list:
        if not isinstance(raw, dict):
            if strict:
                raise ValueError("each topic must be an object.")
            continue
        title = single_line(raw.get("title"))
        details = single_line(raw.get("details"))
        if not (title or details):
            continue
        item: dict[str, Any] = {"title": title, "details": details}
        ts, off = _resolve_item_citation(
            raw.get("timestamp"),
            raw.get("offset_seconds"),
            prefer_timestamp=prefer_timestamp,
            origin_utc=origin_utc,
            segments=segments,
            keyframes=keyframes,
        )
        if ts and off is not None:
            item["timestamp"] = ts
            item["offset_seconds"] = off
        out.append(item)
    return out


def normalize_action_items_list(
    raw_list: Any,
    *,
    origin_utc: str | None,
    segments: list[dict[str, Any]],
    keyframes: list[dict[str, Any]],
    strict: bool = False,
    prefer_timestamp: bool = True,
) -> list[dict[str, Any]]:
    if not isinstance(raw_list, list):
        if strict:
            raise ValueError("action_items must be an array of {owner?, task, due?, timestamp?}.")
        return []
    out: list[dict[str, Any]] = []
    for raw in raw_list:
        if not isinstance(raw, dict):
            if strict:
                raise ValueError("each action item must be an object with a 'task' string.")
            continue
        task = single_line(raw.get("task"))
        if not task:
            continue
        item: dict[str, Any] = {
            "owner": single_line(raw.get("owner")) or "Team",
            "task": task,
        }
        due = single_line(raw.get("due"))
        if due:
            item["due"] = due
        ts, off = _resolve_item_citation(
            raw.get("timestamp"),
            raw.get("offset_seconds"),
            prefer_timestamp=prefer_timestamp,
            origin_utc=origin_utc,
            segments=segments,
            keyframes=keyframes,
        )
        if ts and off is not None:
            item["timestamp"] = ts
            item["offset_seconds"] = off
        out.append(item)
    return out


def normalize_keyframe_context_entry(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    view = single_line(raw.get("view") or raw.get("summary") or "")[:220]
    items: list[str] = []
    seen_items: set[str] = set()
    for it in raw.get("items") or []:
        if isinstance(it, dict):
            item_id = single_line(it.get("id") or it.get("key") or "")
            item_title = single_line(it.get("title") or it.get("name") or it.get("summary") or "")
            label = (
                f"{item_id}: {item_title}" if item_id and item_title else (item_id or item_title)
            )
        else:
            label = single_line(it)
        label = label[:160]
        if label and label.lower() not in seen_items and len(items) < 16:
            seen_items.add(label.lower())
            items.append(label)
    terms: list[str] = []
    seen_terms: set[str] = set()

    def _add_visual_term(candidate: str) -> None:
        clean_t = single_line(candidate)[:60]
        if (
            len(clean_t) >= 2
            and any(ch.isalnum() for ch in clean_t)
            and clean_t.lower() not in seen_terms
            and len(terms) < 24
        ):
            seen_terms.add(clean_t.lower())
            terms.append(clean_t)

    for raw_t in raw.get("terms") or []:
        clean_full = single_line(raw_t)[:60]
        if not clean_full:
            continue
        # If a VLM returned "BRAND X1 – long subtitle description", also extract the
        # concise leading brand/product token so it survives ASR context prompt budgets.
        prefix_match = re.split(r"\s+(?:[–—-])\s+|:\s+", clean_full, maxsplit=1)
        if len(prefix_match) == 2:
            lead = prefix_match[0].strip()
            if 2 <= len(lead) <= 28 and len(lead.split()) <= 3:
                _add_visual_term(lead)
        _add_visual_term(clean_full)
    # Keep concise proper nouns/acronyms ahead of verbose descriptions.
    terms.sort(key=lambda t: (len(t) > 32, len(t.split()) > 3))
    if not view and not items and not terms:
        return None
    return {"view": view, "items": items, "terms": terms}
