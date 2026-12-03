"""One configured SMTP relay; durable per-recipient acceptance, bounded explicit retries."""

import io
import logging
import smtplib
import ssl
import uuid
import zipfile
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from email.utils import formataddr, parseaddr
from html import escape
from typing import Any, Literal

from sqlalchemy import or_, select, text
from sqlalchemy.orm import Session

from wortlaut.audit import emit_audit_event
from wortlaut.exports import (
    export_data,
    format_date_short_de,
    format_duration_de,
    format_period_de,
    group_transcript_turns,
    provider_label,
    render_export,
    wall_clock_time_de,
)
from wortlaut.models import (
    CalendarConnection,
    CalendarEntry,
    CalendarSyncedEvent,
    Delivery,
    DeliveryRecipient,
    Recording,
)
from wortlaut.oidc import Principal, is_internal_recipient
from wortlaut.settings import Settings, get_settings
from wortlaut.validation import normalize_routable_email

_MAIL_LOGGER = logging.getLogger("wortlaut.mail")

_DELIVERY_FRESHNESS_WINDOW = timedelta(hours=24)
_MAX_RECIPIENTS_PER_RECORDING = 25
_SENDING_LEASE_TIMEOUT = timedelta(minutes=2)
_SMTP_ADVISORY_LOCK_KEY = 0x574F52544D41494C

AttachmentTier = Literal["raw", "zip_all", "body_only"]
TransmitOutcome = Literal["accepted", "retryable", "permanent_failed", "unknown"]


class _MessageTooLargeError(ValueError):
    """Raised when even the body-only tier exceeds mail_attachment_limit_bytes."""


FAILURE_REASONS = {
    "lobby_timeout": "Zeitüberschreitung im Wartebereich (Bot wurde nicht eingelassen)",
    "admission_denied": "Beitritt wurde vom Host oder Meeting-Provider abgelehnt",
    "prejoin_denied": "Meeting-Teilnahme wurde vor dem Beitritt vom Provider verweigert",
    "human_verification_required": (
        "Google Meet verlangt eine menschliche Sicherheits-/CAPTCHA-Prüfung"
    ),
    "consent_required": "Zustimmungsdialog im Meeting blockiert den automatischen Beitritt",
    "teams_auth_required": (
        "Microsoft Teams verlangt eine Konto-Anmeldung (Gastbeitritt nicht erlaubt)"
    ),
    "teams_verification_required": "Microsoft Teams verlangt einen Bestätigungscode",
    "teams_prejoin_timeout": "Microsoft Teams Beitrittsseite hat nicht rechtzeitig geladen",
    "zoom_auth_required": (
        "Zoom verlangt eine Konto-Anmeldung oder E-Mail-Registrierung "
        "(anonymer Gastbeitritt nicht erlaubt)"
    ),
    "zoom_passcode_required": "Zoom verlangt einen Meeting-Kenncode (Passcode fehlt oder ungültig)",
    "zoom_web_client_disabled": "Der Beitritt über den Zoom Web-Client ist vom Host deaktiviert",
    "zoom_prejoin_timeout": "Zoom Beitrittsseite hat nicht rechtzeitig geladen",
    "auth_session_missing": "Anmeldesitzung fehlt oder ist abgelaufen",
    "join_button_missing": "Beitrittsschaltfläche auf der Meeting-Seite nicht gefunden",
    "guest_name_missing": "Gast-Namensfeld auf der Meeting-Seite nicht verfügbar",
    "guest_name_input_failed": "Gastname konnte nicht eingegeben werden",
    "meeting_not_found": "Besprechung wurde beim Provider nicht gefunden",
    "missed": "Terminzeitfenster war vor dem Start bereits abgelaufen",
    "removed": (
        "Teilnahme wurde von der Konferenz beendet (Anruf für alle beendet oder Bot entfernt)"
    ),
    "room_empty": (
        "Meeting-Raum war für 5 Minuten leer oder ohne Audioaktivität (automatisch verlassen)"
    ),
    "worker_failed": "Worker-Prozess wurde unerwartet beendet",
    "worker_startup_failed": "Browser-Start im Worker fehlgeschlagen",
}

NORMAL_COMPLETED_REASONS = frozenset(
    {"normal", "room_empty", "meeting_ended", "cancelled", "deadline"}
)


def effective_participation_reason(data: dict) -> str | None:
    if data.get("participation_reason"):
        return data["participation_reason"]
    for attempt in reversed(data.get("attempts", [])):
        if attempt.get("end_reason"):
            return attempt["end_reason"]
    return None


def _recipient_json(row: DeliveryRecipient) -> dict[str, Any]:
    return {
        "id": str(row.id),
        "recipient_email": row.recipient_email,
        "recipient_class": row.recipient_class,
        "source": row.source,
        "status": row.status,
        "attempts": row.attempts,
        "smtp_code": row.smtp_code,
        "error": row.error,
        "retry_at": row.retry_at,
        "delivered_at": row.delivered_at,
    }


def delivery_json(
    delivery: Delivery | None,
    recipients: Sequence[DeliveryRecipient] | None = None,
    *,
    principal: Principal | None = None,
    include_recipients: bool = False,
) -> dict[str, Any]:
    if delivery is None:
        cfg = get_settings()
        if not (cfg.enable_smtp and cfg.smtp_host):
            return {"status": "not_configured"}
        return {"status": "pending", "error": None, "delivered_at": None}
    result: dict[str, Any] = {
        "status": delivery.status,
        "error": delivery.error,
        "delivered_at": delivery.delivered_at,
    }
    if not include_recipients or principal is None:
        return result
    child_list = sorted(list(recipients or ()), key=lambda r: r.recipient_email)
    if principal.is_admin or principal.kind == "operator":
        result["recipient_counts"] = {
            "total": len(child_list),
            "pending": sum(1 for r in child_list if r.status == "pending"),
            "sending": sum(1 for r in child_list if r.status == "sending"),
            "delivered": sum(1 for r in child_list if r.status == "delivered"),
            "failed": sum(1 for r in child_list if r.status == "failed"),
            "delivery_unknown": sum(1 for r in child_list if r.status == "delivery_unknown"),
        }
        result["recipients"] = [_recipient_json(r) for r in child_list]
    elif principal.kind == "user":
        caller_email = (principal.email or "").strip().lower()
        result["recipients"] = [
            _recipient_json(r)
            for r in child_list
            if caller_email and r.recipient_email.strip().lower() == caller_email
        ]
    return result


_EMAIL_HEAD_STYLE = (
    "<meta charset='utf-8'>"
    "<meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<meta name='color-scheme' content='light dark'>"
    "<meta name='supported-color-schemes' content='light dark'>"
    "<style>"
    "@media (prefers-color-scheme: dark) {"
    " .wl-body { background-color: #111113 !important; color: #fafaf9 !important; }"
    " .wl-sheet { background-color: #181920 !important; border-color: #2b2d38 !important;"
    "   box-shadow: none !important; }"
    " .wl-rule { border-color: #2b2d38 !important; }"
    " .wl-rule-soft { border-color: #23252f !important; }"
    " .wl-ink { color: #fafaf9 !important; }"
    " .wl-body-text { color: #fafaf9 !important; }"
    " .wl-muted { color: #a8a29e !important; }"
    " .wl-ts { color: #78716c !important; }"
    " .wl-pill { background-color: #23252f !important; border-color: #2b2d38 !important;"
    "   color: #a8a29e !important; }"
    " .wl-avatar { background-color: #23252f !important; border-color: #2b2d38 !important;"
    "   color: #fafaf9 !important; }"
    " .wl-track { background-color: #23252f !important; }"
    " .wl-bar { background-color: #10b981 !important; }"
    " .wl-emerald-text { color: #34d399 !important; }"
    " .wl-cta { background-color: #10b981 !important; color: #022c22 !important; }"
    " .wl-warn { background-color: #451a03 !important;"
    "   border-color: #b45309 !important; color: #fbbf24 !important; }"
    "}"
    "</style>"
)

_EMAIL_BRAND_MARK_HTML = (
    "<span style='display:inline-block;vertical-align:middle;width:24px;height:24px;"
    "border-radius:6px;background:#d1fae5;border:1px solid #6ee7b7;text-align:center;"
    "line-height:22px;margin-right:9px;'>"
    "<span style='display:inline-block;width:2px;height:8px;background:#059669;"
    "border-radius:2px;vertical-align:middle;margin:0 1px;'></span>"
    "<span style='display:inline-block;width:2px;height:13px;background:#059669;"
    "border-radius:2px;vertical-align:middle;margin:0 1px;'></span>"
    "<span style='display:inline-block;width:2px;height:6px;background:#059669;"
    "border-radius:2px;vertical-align:middle;margin:0 1px;'></span>"
    "<span style='display:inline-block;width:2px;height:11px;background:#059669;"
    "border-radius:2px;vertical-align:middle;margin:0 1px;'></span>"
    "</span>"
)


def _speaker_initials(name: str) -> str:
    parts = [p for p in str(name or "").strip().split() if p and p[0].isalnum()]
    if not parts:
        return "S"
    if len(parts) == 1:
        return parts[0][:2].upper()
    return (parts[0][0] + parts[-1][0]).upper()


def _speaker_breakdown(data: dict) -> list[dict]:
    totals: dict[str, float] = {}
    for seg in data.get("segments") or []:
        label = " ".join((seg.get("speaker_label") or "Sprecher").split())
        dur = max(0.0, float(seg.get("end") or 0.0) - float(seg.get("start") or 0.0))
        totals[label] = totals.get(label, 0.0) + dur
    if not totals:
        for src in data.get("sources_summary") or []:
            sec = float(src.get("speech_seconds") or 0.0)
            if sec > 0:
                name = (
                    src.get("participant_name") or src.get("signaled_participant_id") or "Sprecher"
                )
                totals[name] = totals.get(name, 0.0) + sec
    overall = sum(totals.values())
    items = []
    for name, secs in sorted(totals.items(), key=lambda kv: -kv[1]):
        pct = round((secs / overall) * 100) if overall > 0 else 0
        items.append(
            {
                "name": name,
                "initials": _speaker_initials(name),
                "seconds": secs,
                "duration": format_duration_de(secs),
                "share_pct": pct,
            }
        )
    return items


@dataclass
class RecordingMailPayload:
    data: dict[str, Any]
    has_transcript: bool
    title: str
    human_provider: str
    human_period: str
    date_short: str
    time_origin_utc: str | None
    summary: dict[str, Any] | None
    speakers: list[dict[str, Any]]
    turns: list[dict[str, Any]]
    pause_windows: list[dict[str, Any]]
    keyframe_count: int
    notices: list[str]
    shared_exports: dict[str, tuple[str, bytes, str]]
    md_internal: tuple[str, bytes]
    md_external: tuple[str, bytes]
    zip_internal: bytes
    zip_external: bytes


def _pack_zip(entries: dict[str, bytes]) -> bytes:
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zipped:
        for filename, content in entries.items():
            info = zipfile.ZipInfo(filename)
            info.compress_type = zipfile.ZIP_DEFLATED
            zipped.writestr(info, content)
    return archive.getvalue()


def render_recording_payload(db: Session, recording: Recording) -> RecordingMailPayload:
    data = export_data(db, recording)
    has_transcript = any((seg.get("text") or "").strip() for seg in (data.get("segments") or []))
    period = data["scheduled_period"]
    quality = data["quality"]
    reason = effective_participation_reason(data)
    explanation = FAILURE_REASONS.get(reason) if reason else None
    human_provider = provider_label(recording.provider)
    human_period = format_period_de(period["start"], period["end"])
    date_short = format_date_short_de(period["start"])
    title = (
        " ".join(str(recording.title).split())
        if recording.title
        else f"Besprechung ({human_provider})"
    )

    notices: list[str] = []
    if bool(quality.get("capture_anomaly")):
        notices.append(
            "Im Raum wurden Teilnehmer signalisiert, aber keine aktiven Sprachpakete empfangen "
            "(mögliche Erfassungsstörung)."
        )
    if explanation and reason not in NORMAL_COMPLETED_REASONS:
        notices.append(explanation)
    if quality["has_audio_gaps"]:
        notices.append("Während der Aufnahme traten kurze Audiolücken auf.")
    if data["processing_error"] or quality["failed_asr_ranges"]:
        notices.append("Einzelne Audioabschnitte konnten nicht vollständig transkribiert werden.")

    shared_exports: dict[str, tuple[str, bytes, str]] = {}
    md_internal = ("", b"")
    md_external = ("", b"")
    zip_internal = b""
    zip_external = b""
    if has_transcript:
        for fmt in ("txt", "vtt", "json"):
            content, media_type = render_export(data, fmt)
            filename = f"wortlaut-{recording.id}.{fmt}"
            shared_exports[fmt] = (filename, content.encode("utf-8"), media_type)
        md_name = f"wortlaut-{recording.id}.md"
        md_int_str, _ = render_export(data, "md", include_links=True)
        md_ext_str, _ = render_export(data, "md", include_links=False)
        md_internal = (md_name, md_int_str.encode("utf-8"))
        md_external = (md_name, md_ext_str.encode("utf-8"))
        common_files = {fname: raw for fname, raw, _ in shared_exports.values()}
        zip_internal = _pack_zip({md_name: md_internal[1], **common_files})
        zip_external = _pack_zip({md_name: md_external[1], **common_files})

    return RecordingMailPayload(
        data=data,
        has_transcript=has_transcript,
        title=title,
        human_provider=human_provider,
        human_period=human_period,
        date_short=date_short,
        time_origin_utc=data.get("time_origin_utc") or period.get("start"),
        summary=data.get("summary") if isinstance(data.get("summary"), dict) else None,
        speakers=_speaker_breakdown(data),
        turns=group_transcript_turns(data.get("segments") or []),
        pause_windows=data.get("pause_windows") or [],
        keyframe_count=len(data.get("keyframes") or []),
        notices=notices,
        shared_exports=shared_exports,
        md_internal=md_internal,
        md_external=md_external,
        zip_internal=zip_internal,
        zip_external=zip_external,
    )


def _provenance_footer(source: str) -> str:
    if source == "result_recipient":
        return (
            "Sie erhalten diese E-Mail als konfigurierter Protokoll-Empfänger "
            "dieser wortlaut-Instanz."
        )
    return "Sie erhalten diese E-Mail, weil Sie wortlaut für dieses Meeting eingeplant haben."


def _build_completed_bodies(
    *,
    title: str,
    human_provider: str,
    human_period: str,
    time_origin_utc: str | None = None,
    summary: dict | None = None,
    speakers: list[dict],
    turns: list[dict],
    pause_windows: list[dict] | None = None,
    keyframe_count: int = 0,
    notices: list[str],
    is_internal: bool,
    recording_ui_url: str | None,
    source: str,
    tier: AttachmentTier,
    include_inline_transcript: bool = True,
) -> tuple[str, str]:
    total_speech_sec = sum(s["seconds"] for s in speakers)
    speech_summary = (
        f"{format_duration_de(total_speech_sec)} ({len(speakers)} Sprecher)"
        if speakers
        else "Audio erfasst (keine Sprachsegmente erkannt)"
    )

    summary_text = str(summary.get("summary") or "").strip() if isinstance(summary, dict) else ""
    decisions = [
        d
        for d in ((summary.get("decisions") if isinstance(summary, dict) else None) or [])
        if isinstance(d, dict) and str(d.get("text") or "").strip()
    ]
    topics = [
        t
        for t in ((summary.get("topics") if isinstance(summary, dict) else None) or [])
        if isinstance(t, dict) and (t.get("title") or t.get("details"))
    ]
    actions = [
        a
        for a in ((summary.get("action_items") if isinstance(summary, dict) else None) or [])
        if isinstance(a, dict) and str(a.get("task") or "").strip()
    ]

    def _plain_ts(item_obj: dict) -> str:
        ts_v = " ".join(str(item_obj.get("timestamp") or "").split())
        return f" [{ts_v}]" if ts_v else ""

    def _html_ts(item_obj: dict) -> str:
        ts_v = " ".join(str(item_obj.get("timestamp") or "").split())
        if not ts_v:
            return ""
        return (
            " <span class='wl-pill' style='display:inline-block;font-size:12px;"
            "font-family:Liberation Mono,DejaVu Sans Mono,ui-monospace,monospace;"
            "font-variant-numeric:tabular-nums;background:#fafaf9;border:1px solid #e7e5e4;"
            f"color:#78716c;padding:1px 7px;border-radius:999px;'>{escape(ts_v)}</span>"
        )

    plain_lines = [
        f"WORTPROTOKOLL · {title}",
        "=" * 68,
        "",
        f"Plattform:    {human_provider}",
        f"Termin:       {human_period}",
        f"Sprechzeit:   {speech_summary}",
    ]
    if is_internal and recording_ui_url:
        plain_lines.append(f"Web-Ansicht:  {recording_ui_url}")

    if notices:
        plain_lines.extend(["", "Hinweise zur Sitzung:"])
        plain_lines.extend(f"• {note}" for note in notices)

    has_summary_content = bool(summary_text or decisions or topics or actions)
    if summary_text or decisions or topics:
        plain_lines.extend(["", "ZUSAMMENFASSUNG", "-" * 68])
        if summary_text:
            plain_lines.append(summary_text)
        if decisions:
            if summary_text:
                plain_lines.append("")
            plain_lines.append("Entscheidungen:")
            for d in decisions:
                d_txt = " ".join(str(d["text"]).split())
                plain_lines.append(f"• {d_txt}{_plain_ts(d)}")
        if topics:
            if summary_text or decisions:
                plain_lines.append("")
            for t in topics:
                t_title = " ".join(str(t.get("title") or "Thema").split())
                t_details = " ".join(str(t.get("details") or "").split())
                t_ts = _plain_ts(t)
                plain_lines.append(
                    f"• {t_title}: {t_details}{t_ts}" if t_details else f"• {t_title}{t_ts}"
                )

    if has_summary_content:
        plain_lines.extend(["", "TO-DO-LISTE", "-" * 68])
        if actions:
            for a in actions:
                owner = " ".join(str(a.get("owner") or "Team").split()) or "Team"
                task = " ".join(str(a["task"]).split())
                due = " ".join(str(a.get("due") or "").split())
                suffix = f" (Fällig: {due})" if due else ""
                plain_lines.append(f"[ ] {owner}: {task}{suffix}{_plain_ts(a)}")
        else:
            plain_lines.append("Keine offenen Aufgaben vereinbart.")

    if speakers:
        plain_lines.extend(["", "SPRECHERANTEILE", "-" * 68])
        plain_lines.extend(
            f"• {sp['name']} — {sp['duration']} ({sp['share_pct']} %)" for sp in speakers
        )

    initials_by_speaker = {sp["name"]: sp["initials"] for sp in speakers}
    inline_turns: list[dict] = []
    inline_truncated = False
    if include_inline_transcript and turns:
        char_budget = 3600
        used_chars = 0
        for turn in turns:
            snippet = turn["text"]
            if len(snippet) > 420:
                snippet = snippet[:417].rstrip() + "…"
                inline_truncated = True
            if used_chars + len(snippet) > char_budget and inline_turns:
                inline_truncated = True
                break
            inline_turns.append({**turn, "snippet": snippet})
            used_chars += len(snippet)
            if len(inline_turns) >= 24 and len(turns) > 24:
                inline_truncated = True
                break

    timeline_entries: list[dict] = [
        {"kind": "turn", "start": float(t["start"]), "turn": t} for t in inline_turns
    ]
    if include_inline_transcript and pause_windows:
        max_shown_start = max((float(t["start"]) for t in inline_turns), default=float("inf"))
        for pw in pause_windows:
            p_start = float(pw.get("offset_seconds") or pw.get("start") or 0.0)
            if not inline_truncated or p_start <= max_shown_start + 30.0:
                timeline_entries.append({"kind": "pause", "start": p_start, "pause": pw})
        timeline_entries.sort(key=lambda e: (e["start"], 0 if e["kind"] == "pause" else 1))

    if include_inline_transcript:
        plain_lines.extend(["", "WORTPROTOKOLL", "-" * 68])
        if not timeline_entries:
            plain_lines.append("Keine gesprochenen Textsegmente im Aufzeichnungszeitraum erkannt.")
        else:
            for item in timeline_entries:
                if item["kind"] == "pause":
                    pw = item["pause"]
                    p_s = float(pw.get("offset_seconds") or pw.get("start") or 0.0)
                    ts0 = wall_clock_time_de(time_origin_utc, p_s)
                    p_end = (
                        pw.get("end_offset_seconds")
                        if pw.get("end_offset_seconds") is not None
                        else pw.get("end")
                    )
                    ts_range = (
                        f"{ts0}–{wall_clock_time_de(time_origin_utc, float(p_end))}"
                        if p_end is not None
                        else f"ab {ts0}"
                    )
                    by = " ".join(str(pw.get("by") or pw.get("paused_by") or "").split())
                    who = f" ({by})" if by else ""
                    plain_lines.append(f"[{ts_range}] Off-the-Record-Pause{who}")
                    plain_lines.append("")
                else:
                    turn = item["turn"]
                    ts = wall_clock_time_de(time_origin_utc, turn["start"])
                    plain_lines.append(f"[{ts}] {turn['speaker']}:")
                    plain_lines.append(turn["snippet"])
                    plain_lines.append("")
            if inline_truncated:
                if is_internal:
                    plain_lines.append(
                        "… Vollständiges Wortprotokoll im angehängten Markdown-Dokument (.md) "
                        "sowie in der Web-Ansicht."
                    )
                else:
                    plain_lines.append(
                        "… Vollständiges Wortprotokoll im angehängten Markdown-Dokument (.md)."
                    )
                plain_lines.append("")

    if tier == "raw":
        plain_attachment_note = (
            "Anhänge: Markdown (.md), Text (.txt), Untertitel (.vtt), Rohdaten (.json)"
        )
        html_attachment_note = (
            "<strong class='wl-ink' style='color:#57534e;'>Angehängte Dateien:</strong> "
            "Markdown-Protokoll (<code>.md</code>), Text-Transkript (<code>.txt</code>), "
            "Untertitel (<code>.vtt</code>) und strukturierte Metadaten (<code>.json</code>)."
        )
    elif tier == "zip_all":
        plain_attachment_note = (
            "Anhänge: Die vier vollständigen Exporte (.md, .txt, .vtt, .json) liegen im ZIP-Anhang."
        )
        html_attachment_note = (
            "<strong class='wl-ink' style='color:#57534e;'>Angehängte Dateien:</strong> "
            "Die vier vollständigen Exporte (<code>.md</code>, <code>.txt</code>, "
            "<code>.vtt</code>, <code>.json</code>) liegen gebündelt im ZIP-Anhang."
        )
    elif is_internal and recording_ui_url:
        plain_attachment_note = (
            "Die vollständigen Exporte überschreiten das Anhangslimit. "
            f"Öffnen Sie das vollständige Protokoll in der Web-Ansicht:\n{recording_ui_url}"
        )
        html_attachment_note = (
            "<strong class='wl-ink' style='color:#57534e;'>Hinweis zu Anhängen:</strong> "
            "Die vollständigen Exporte überschreiten das Anhangslimit und wurden nicht angehängt. "
            "Öffnen Sie das vollständige Protokoll über die Schaltfläche oben in der Web-Ansicht."
        )
    else:
        plain_attachment_note = (
            "Die vollständigen Exporte überschreiten das Anhangslimit und wurden nicht angehängt. "
            "Bitte wenden Sie sich bei Bedarf an den Meeting-Organisator."
        )
        html_attachment_note = (
            "<strong class='wl-ink' style='color:#57534e;'>Hinweis zu Anhängen:</strong> "
            "Die vollständigen Exporte überschreiten das Anhangslimit und wurden nicht angehängt. "
            "Bitte wenden Sie sich bei Bedarf an den Meeting-Organisator."
        )

    provenance_text = _provenance_footer(source)
    plain_lines.extend(["-" * 68, plain_attachment_note, "", provenance_text])
    plain_body = "\n".join(plain_lines).rstrip() + "\n"

    notice_html = ""
    if notices:
        items_html = "".join(
            f"<div style='margin:3px 0;'>• {escape(note)}</div>" for note in notices
        )
        notice_html = (
            "<div class='wl-warn' style='background:#fef3c7;border:1px solid #fde68a;"
            "border-radius:8px;padding:12px 16px;margin-bottom:22px;color:#78350f;"
            "font-size:13px;line-height:1.55;'>"
            "<strong style='display:block;margin-bottom:2px;'>Hinweis zur Sitzung</strong>"
            f"{items_html}</div>"
        )

    summary_html = ""
    if has_summary_content:
        summary_parts = []
        if summary_text:
            summary_parts.append(
                "<div class='wl-body-text' style='font-size:14px;line-height:1.65;"
                f"color:#1c1917;margin-bottom:14px;white-space:pre-line;'>"
                f"{escape(summary_text)}</div>"
            )
        if decisions:
            dec_rows = []
            for d in decisions:
                d_txt = " ".join(str(d["text"]).split())
                dec_rows.append(
                    "<li class='wl-body-text' style='margin:6px 0;font-size:14px;"
                    f"line-height:1.58;color:#1c1917;'>{escape(d_txt)}{_html_ts(d)}</li>"
                )
            summary_parts.append(
                "<div style='margin-top:10px;margin-bottom:12px;'>"
                "<div class='wl-emerald-text' style='font-size:13px;font-weight:600;"
                "color:#047857;margin-bottom:6px;'>Entscheidungen</div>"
                f"<ul style='margin:0;padding-left:18px;'>{''.join(dec_rows)}</ul></div>"
            )
        if topics:
            topic_rows = []
            for t in topics:
                t_title = " ".join(str(t.get("title") or "Thema").split())
                t_details = " ".join(str(t.get("details") or "").split())
                body_html = (
                    f"<strong class='wl-ink'>{escape(t_title)}:</strong> {escape(t_details)}"
                    if t_details
                    else f"<strong>{escape(t_title)}</strong>"
                )
                topic_rows.append(
                    "<li class='wl-body-text' style='margin:6px 0;font-size:14px;"
                    f"line-height:1.58;color:#1c1917;'>{body_html}{_html_ts(t)}</li>"
                )
            summary_parts.append(
                "<div style='margin-top:10px;'>"
                "<div class='wl-muted' style='font-size:13px;font-weight:600;"
                "color:#57534e;margin-bottom:6px;'>"
                "Besprochene Themen &amp; Ergebnisse</div>"
                f"<ul style='margin:0;padding-left:18px;'>{''.join(topic_rows)}</ul></div>"
            )
        if actions:
            action_rows = []
            for a in actions:
                owner = " ".join(str(a.get("owner") or "Team").split()) or "Team"
                task = " ".join(str(a["task"]).split())
                due = " ".join(str(a.get("due") or "").split())
                due_html = (
                    f" <span class='wl-muted' style='color:#78716c;font-size:13px;'>"
                    f"(Fällig: {escape(due)})</span>"
                    if due
                    else ""
                )
                action_rows.append(
                    "<div class='wl-body-text' style='margin:6px 0;font-size:14px;"
                    "line-height:1.55;color:#1c1917;'>"
                    f"☐ <strong class='wl-ink'>{escape(owner)}:</strong> "
                    f"{escape(task)}{due_html}{_html_ts(a)}</div>"
                )
            action_items_html = "".join(action_rows)
        else:
            action_items_html = (
                "<div class='wl-muted' style='font-size:13px;line-height:1.5;color:#78716c;'>"
                "Keine offenen Aufgaben vereinbart.</div>"
            )
        summary_parts.append(
            "<div class='wl-rule-soft' style='margin-top:14px;padding-top:12px;"
            "border-top:1px solid #e7e5e4;'>"
            "<div class='wl-emerald-text' style='font-size:13px;font-weight:600;"
            "color:#047857;margin-bottom:6px;'>To-Do-Liste</div>"
            f"{action_items_html}</div>"
        )
        summary_html = (
            "<div class='wl-rule' style='padding-bottom:22px;margin-bottom:22px;"
            "border-bottom:1px solid #e7e5e4;'>"
            "<h2 class='wl-ink' style='margin:0 0 12px;font-size:16px;font-weight:600;"
            "letter-spacing:-0.01em;color:#1c1917;'>Zusammenfassung &amp; Aufgaben</h2>"
            + "".join(summary_parts)
            + "</div>"
        )

    speakers_html = ""
    if speakers:
        rows = []
        for sp in speakers:
            pct = max(3, min(100, sp["share_pct"]))
            rows.append(
                "<div style='margin-bottom:11px;'>"
                "<table role='presentation' width='100%' cellpadding='0' cellspacing='0' "
                "border='0' style='margin-bottom:4px;'><tr>"
                "<td class='wl-ink' style='font-size:13px;font-weight:600;color:#1c1917;'>"
                f"{escape(sp['name'])}</td>"
                "<td align='right' class='wl-muted' style='font-size:13px;color:#78716c;"
                "font-family:Liberation Mono,DejaVu Sans Mono,ui-monospace,monospace;'>"
                f"{escape(sp['duration'])} · {sp['share_pct']}&nbsp;%</td>"
                "</tr></table>"
                "<div class='wl-track' style='height:6px;background:#e7e5e4;"
                "border-radius:999px;overflow:hidden;'>"
                f"<div class='wl-bar' style='width:{pct}%;height:6px;background:#059669;"
                "border-radius:999px;'></div>"
                "</div></div>"
            )
        speakers_html = (
            "<div class='wl-rule' style='padding-bottom:16px;margin-bottom:22px;"
            "border-bottom:1px solid #e7e5e4;'>"
            "<h2 class='wl-ink' style='margin:0 0 12px;font-size:16px;font-weight:600;"
            "letter-spacing:-0.01em;color:#1c1917;'>Sprecheranteile</h2>" + "".join(rows) + "</div>"
        )

    transcript_html = ""
    if include_inline_transcript:
        if not timeline_entries:
            turn_blocks = (
                "<p class='wl-muted' style='color:#78716c;font-size:14px;margin:0;'>"
                "Keine gesprochenen Textsegmente im Aufzeichnungszeitraum erkannt.</p>"
            )
        else:
            blocks = []
            for item in timeline_entries:
                if item["kind"] == "pause":
                    pw = item["pause"]
                    p_s = float(pw.get("offset_seconds") or pw.get("start") or 0.0)
                    ts0 = wall_clock_time_de(time_origin_utc, p_s)
                    p_end = (
                        pw.get("end_offset_seconds")
                        if pw.get("end_offset_seconds") is not None
                        else pw.get("end")
                    )
                    ts_range = (
                        f"{ts0} – {wall_clock_time_de(time_origin_utc, float(p_end))}"
                        if p_end is not None
                        else f"ab {ts0}"
                    )
                    by = " ".join(str(pw.get("by") or pw.get("paused_by") or "").split())
                    who_html = f" · {escape(by)}" if by else ""
                    blocks.append(
                        "<div class='wl-warn' style='margin:10px 0;padding:8px 12px;"
                        "background:#fef3c7;border:1px solid #fde68a;border-radius:8px;"
                        "font-size:13px;color:#78350f;'>"
                        f"<strong>Off-the-Record-Pause</strong> · {escape(ts_range)}{who_html}"
                        "</div>"
                    )
                else:
                    turn = item["turn"]
                    initials = initials_by_speaker.get(
                        turn["speaker"], _speaker_initials(turn["speaker"])
                    )
                    ts = wall_clock_time_de(time_origin_utc, turn["start"])
                    blocks.append(
                        "<div class='wl-rule-soft' style='padding:12px 0;"
                        "border-bottom:1px solid #e7e5e4;'>"
                        "<div style='margin-bottom:5px;'>"
                        "<span class='wl-avatar' style='display:inline-block;width:22px;"
                        "height:22px;line-height:20px;text-align:center;border-radius:999px;"
                        "background:#fafaf9;border:1px solid #e7e5e4;color:#57534e;"
                        "font-size:13px;font-weight:700;vertical-align:middle;margin-right:7px;'>"
                        f"{escape(initials[:1])}</span>"
                        "<span class='wl-ink' style='font-weight:600;font-size:14px;"
                        f"color:#1c1917;vertical-align:middle;'>{escape(turn['speaker'])}</span>"
                        "<span class='wl-ts' style='font-size:13px;color:#78716c;"
                        "margin-left:8px;vertical-align:middle;"
                        "font-family:Liberation Mono,DejaVu Sans Mono,ui-monospace,monospace;'>"
                        f"{ts}</span>"
                        "</div>"
                        "<div class='wl-body-text' style='font-size:14px;line-height:1.6;"
                        f"color:#1c1917;'>{escape(turn['snippet'])}</div></div>"
                    )
            if inline_truncated:
                trunc_text = (
                    "Vollständiges Wortprotokoll im angehängten Markdown-Dokument "
                    "(<code>.md</code>) oder in der interaktiven Web-Ansicht."
                    if is_internal
                    else "Vollständiges Wortprotokoll im angehängten Markdown-Dokument "
                    "(<code>.md</code>)."
                )
                blocks.append(
                    "<div class='wl-muted' style='padding-top:12px;font-size:13px;"
                    f"color:#57534e;'>{trunc_text}</div>"
                )
            turn_blocks = "".join(blocks)
        transcript_html = (
            "<div style='margin-top:4px;'>"
            "<h2 class='wl-ink' style='margin:0 0 8px;font-size:16px;font-weight:600;"
            "letter-spacing:-0.01em;color:#1c1917;'>Wortprotokoll</h2>"
            f"{turn_blocks}</div>"
        )

    slides_meta = (
        f" · {keyframe_count} {'Bildschirm-Folie' if keyframe_count == 1 else 'Bildschirm-Folien'}"
        if is_internal and keyframe_count > 0
        else ""
    )
    cta_html = (
        "<div style='margin-top:16px;'>"
        f"<a href='{escape(recording_ui_url)}' class='wl-cta' style='display:inline-block;"
        "background:#047857;color:#ffffff;text-decoration:none;font-weight:600;"
        "font-size:14px;padding:10px 18px;border-radius:999px;'>"
        "Protokoll im Browser öffnen →</a>"
        "</div>"
        if is_internal and recording_ui_url
        else ""
    )

    html_body = (
        f"<!DOCTYPE html><html lang='de'><head>{_EMAIL_HEAD_STYLE}</head>"
        "<body class='wl-body' style='margin:0;padding:28px 12px;background:#fafaf9;"
        "font-family:system-ui,-apple-system,Liberation Sans,sans-serif;"
        "color:#1c1917;-webkit-font-smoothing:antialiased;'>"
        "<div class='wl-sheet' style='max-width:680px;margin:0 auto;background:#ffffff;"
        "border-radius:12px;border:1px solid #e7e5e4;overflow:hidden;'>"
        "<div class='wl-rule' style='padding:16px 28px;border-bottom:1px solid #e7e5e4;'>"
        "<table role='presentation' width='100%' cellpadding='0' cellspacing='0' border='0'>"
        "<tr><td valign='middle'>"
        f"{_EMAIL_BRAND_MARK_HTML}"
        "<span class='wl-ink' style='font-size:14px;font-weight:700;color:#1c1917;"
        "vertical-align:middle;letter-spacing:-0.01em;'>Wortlaut.cloud</span>"
        "</td><td align='right' valign='middle'>"
        "<span class='wl-pill' style='display:inline-block;font-size:13px;font-weight:600;"
        "background:#fafaf9;border:1px solid #e7e5e4;color:#57534e;"
        f"padding:3px 10px;border-radius:999px;'>{escape(human_provider)}</span>"
        "</td></tr></table></div>"
        "<div class='wl-rule' style='padding:24px 28px 22px;border-bottom:1px solid #e7e5e4;'>"
        "<h1 class='wl-ink' style='margin:0 0 6px;font-size:22px;font-weight:700;"
        f"line-height:1.25;letter-spacing:-0.02em;color:#1c1917;'>{escape(title)}</h1>"
        "<div class='wl-muted' style='font-size:13px;color:#57534e;"
        "font-variant-numeric:tabular-nums;'>"
        f"{escape(human_period)} · {escape(speech_summary)}{escape(slides_meta)}</div>"
        f"{cta_html}"
        "</div>"
        "<div style='padding:24px 28px;'>"
        f"{notice_html}"
        f"{summary_html}"
        f"{speakers_html}"
        f"{transcript_html}"
        "<div class='wl-rule wl-muted' style='margin-top:24px;padding-top:16px;"
        "border-top:1px solid #e7e5e4;font-size:13px;color:#78716c;line-height:1.55;'>"
        f"<div>{html_attachment_note}</div>"
        f"<div style='margin-top:8px;'>{escape(provenance_text)}</div>"
        "</div></div></div></body></html>"
    )
    return plain_body, html_body


DEFAULT_SMTP_FROM_NAME = "Wortlaut.Cloud Robot"


def format_sender_header(raw_from: str) -> str:
    display_name, address = parseaddr(raw_from)
    addr = (address or raw_from).strip()
    name = display_name.strip() or DEFAULT_SMTP_FROM_NAME
    return formataddr((name, addr))


def _assemble_tier_message(
    *,
    payload: RecordingMailPayload,
    recording: Recording,
    recipient_row: DeliveryRecipient,
    settings: Settings,
    tier: AttachmentTier,
) -> EmailMessage:
    is_internal = recipient_row.recipient_class == "internal"
    public_base = settings.public_base_url()
    recording_ui_url = f"{public_base}/ui#view=meetings&id={recording.id}" if is_internal else None

    message = EmailMessage()
    message["From"] = format_sender_header(settings.smtp_from)
    message["To"] = recipient_row.recipient_email
    message["Message-ID"] = recipient_row.message_id
    clean_title = " ".join(str(recording.title).split()) if recording.title else ""
    message["Subject"] = (
        f"wortlaut · Wortprotokoll: {clean_title} ({payload.date_short})"
        if clean_title
        else f"wortlaut · Wortprotokoll ({payload.human_provider}, {payload.date_short})"
    )

    plain_body, html_body = _build_completed_bodies(
        title=payload.title,
        human_provider=payload.human_provider,
        human_period=payload.human_period,
        time_origin_utc=payload.time_origin_utc,
        summary=payload.summary,
        speakers=payload.speakers,
        turns=payload.turns,
        pause_windows=payload.pause_windows,
        keyframe_count=payload.keyframe_count,
        notices=payload.notices,
        is_internal=is_internal,
        recording_ui_url=recording_ui_url,
        source=recipient_row.source,
        tier=tier,
        include_inline_transcript=(tier == "raw"),
    )
    message.set_content(plain_body)
    message.add_alternative(html_body, subtype="html")

    if tier == "raw":
        md_filename, md_bytes = payload.md_internal if is_internal else payload.md_external
        message.add_attachment(
            md_bytes.decode("utf-8"),
            subtype="markdown",
            charset="utf-8",
            filename=md_filename,
        )
        for fmt in ("txt", "vtt", "json"):
            filename, raw_bytes, media_type = payload.shared_exports[fmt]
            major, minor = media_type.split(";", 1)[0].split("/", 1)
            if major == "text":
                message.add_attachment(
                    raw_bytes.decode("utf-8"),
                    subtype=minor,
                    charset="utf-8",
                    filename=filename,
                )
            else:
                message.add_attachment(
                    raw_bytes,
                    maintype=major,
                    subtype=minor,
                    filename=filename,
                )
    elif tier == "zip_all":
        zip_bytes = payload.zip_internal if is_internal else payload.zip_external
        message.add_attachment(
            zip_bytes,
            maintype="application",
            subtype="zip",
            filename=f"wortlaut-{recording.id}.zip",
        )
    return message


def build_recipient_message(
    payload: RecordingMailPayload,
    recording: Recording,
    recipient_row: DeliveryRecipient,
    *,
    settings: Settings | None = None,
) -> tuple[EmailMessage, AttachmentTier]:
    cfg = settings or get_settings()
    limit = cfg.mail_attachment_limit_bytes
    for tier in ("raw", "zip_all", "body_only"):
        message = _assemble_tier_message(
            payload=payload,
            recording=recording,
            recipient_row=recipient_row,
            settings=cfg,
            tier=tier,
        )
        if len(message.as_bytes()) <= limit:
            return message, tier
    raise _MessageTooLargeError("message_too_large")


def resolve_delivery_recipients(
    db: Session,
    recording: Recording,
    settings: Settings | None = None,
) -> list[tuple[str, str, str]]:
    """Resolve deduplicated `(email, recipient_class, source)` tuples capped at 25."""
    cfg = settings or get_settings()
    meta = recording.protocol_meta if isinstance(recording.protocol_meta, dict) else {}
    entry = (
        db.get(CalendarEntry, recording.calendar_entry_id) if recording.calendar_entry_id else None
    )

    inviters: set[str] = set()
    if "inviter_emails" in meta and isinstance(meta.get("inviter_emails"), list):
        for raw in meta["inviter_emails"]:
            norm = normalize_routable_email(raw)
            if norm:
                inviters.add(norm)
    else:
        for raw in (recording.owner_email, entry.organizer if entry else None):
            norm = normalize_routable_email(raw)
            if norm:
                inviters.add(norm)
        synced_events = db.scalars(
            select(CalendarSyncedEvent).where(
                CalendarSyncedEvent.recording_id == recording.id,
                CalendarSyncedEvent.status == "confirmed",
                CalendarSyncedEvent.auto_record.is_(True),
            )
        ).all()
        for ev in synced_events:
            if (ev.owner_email or "").strip().lower() == "operator@local":
                conn = db.get(CalendarConnection, ev.connection_id)
                raw_ev = conn.account_email if conn is not None else None
            else:
                raw_ev = ev.owner_email
            norm = normalize_routable_email(raw_ev)
            if norm:
                inviters.add(norm)

    rr_map = {
        k.strip().lower(): v
        for k, v in (cfg.result_recipients or {}).items()
        if isinstance(k, str) and k.strip()
    }
    lookup_keys: set[str] = set(inviters)
    if entry and entry.organizer:
        lookup_keys.add(entry.organizer.strip().lower())
    if recording.owner_email:
        lookup_keys.add(recording.owner_email.strip().lower())
    lookup_keys.discard("default")

    result_recips: set[str] = set()
    for key in lookup_keys:
        for raw in rr_map.get(key) or []:
            norm = normalize_routable_email(raw)
            if norm:
                result_recips.add(norm)
    if not inviters:
        for raw in rr_map.get("default") or []:
            norm = normalize_routable_email(raw)
            if norm:
                result_recips.add(norm)

    combined: dict[str, str] = {}
    for addr in sorted(inviters):
        combined[addr] = "inviter"
    for addr in sorted(result_recips):
        if addr not in combined:
            combined[addr] = "result_recipient"

    ordered = sorted(combined.items(), key=lambda kv: (0 if kv[1] == "inviter" else 1, kv[0]))
    if len(ordered) > _MAX_RECIPIENTS_PER_RECORDING:
        _MAIL_LOGGER.warning(
            "mail_recipients_truncated recording_id=%s total=%s limit=%s",
            recording.id,
            len(ordered),
            _MAX_RECIPIENTS_PER_RECORDING,
        )
        ordered = ordered[:_MAX_RECIPIENTS_PER_RECORDING]

    return [
        (
            email,
            "internal" if is_internal_recipient(db, email, cfg) else "external",
            source,
        )
        for email, source in ordered
    ]


def _classify_smtp_code(code: int | None) -> tuple[TransmitOutcome, int | None, str]:
    if code is None:
        return "permanent_failed", None, "recipients_refused"
    if 400 <= code < 500:
        return "retryable", code, "smtp_4xx"
    if 500 <= code < 600:
        return "permanent_failed", code, "smtp_5xx"
    return "permanent_failed", code, "recipients_refused"


def transmit(
    message: EmailMessage, recipient_email: str
) -> tuple[TransmitOutcome, int | None, str | None]:
    settings = get_settings()
    if not settings.smtp_host:
        return "permanent_failed", None, "smtp_host_missing"
    if settings.smtp_username and not settings.smtp_password:
        return "permanent_failed", None, "smtp_credentials_missing"
    connection = None
    sending = False
    try:
        if settings.smtp_tls == "implicit":
            connection = smtplib.SMTP_SSL(
                settings.smtp_host,
                settings.smtp_port,
                timeout=15,
                context=ssl.create_default_context(),
            )
        else:
            connection = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=15)
            if settings.smtp_tls == "starttls":
                connection.starttls(context=ssl.create_default_context())
        if settings.smtp_username and settings.smtp_password:
            connection.login(settings.smtp_username, settings.smtp_password.get_secret_value())
        sending = True
        envelope_from = parseaddr(settings.smtp_from)[1] or None
        refused = connection.send_message(
            message, from_addr=envelope_from, to_addrs=[recipient_email]
        )
        if refused:
            entry = refused.get(recipient_email) or next(iter(refused.values()))
            return _classify_smtp_code(int(entry[0]))
        return "accepted", None, None
    except smtplib.SMTPRecipientsRefused as error:
        entry = error.recipients.get(recipient_email) or (
            next(iter(error.recipients.values())) if error.recipients else None
        )
        code = int(entry[0]) if entry is not None else None
        return _classify_smtp_code(code)
    except smtplib.SMTPResponseException as error:
        code = int(error.smtp_code)
        if 400 <= code < 500:
            return "retryable", code, "smtp_4xx"
        if 500 <= code < 600:
            return "permanent_failed", code, "smtp_5xx"
        return "retryable", code, "smtp_disconnected"
    except OSError, smtplib.SMTPException:
        # Once DATA begins a disconnect may follow accepted DATA; never auto-retry.
        return ("unknown" if sending else "retryable"), None, "smtp_disconnected"
    finally:
        if connection:
            # QUIT failure after an accepted DATA reply must not erase success.
            connection.close()


def recompute_delivery_rollup(delivery: Delivery, recipients: Sequence[DeliveryRecipient]) -> None:
    if not recipients:
        return
    statuses = [r.status for r in recipients]
    delivered_times = [r.delivered_at for r in recipients if r.delivered_at is not None]
    delivery.delivered_at = max(delivered_times) if delivered_times else None
    delivery.attempts = max((r.attempts for r in recipients), default=0)
    pending_retries = [
        r.retry_at for r in recipients if r.status == "pending" and r.retry_at is not None
    ]
    delivery.retry_at = min(pending_retries) if pending_retries else None

    sorted_children = sorted(recipients, key=lambda r: r.recipient_email)
    unknown_err = next(
        (r.error for r in sorted_children if r.status == "delivery_unknown" and r.error),
        None,
    )
    failed_err = next(
        (r.error for r in sorted_children if r.status == "failed" and r.error),
        None,
    )

    if any(s == "sending" for s in statuses):
        delivery.status = "sending"
        delivery.error = None
    elif all(s == "delivered" for s in statuses):
        delivery.status = "delivered"
        delivery.error = None
    elif any(s == "delivered" for s in statuses):
        delivery.status = "partial"
        delivery.error = unknown_err or failed_err
    elif any(s == "pending" for s in statuses):
        delivery.status = "pending"
        delivery.error = None
    elif any(s == "delivery_unknown" for s in statuses):
        delivery.status = "delivery_unknown"
        delivery.error = unknown_err or failed_err
    else:
        delivery.status = "failed"
        delivery.error = failed_err or unknown_err


def _message_id_domain(settings: Settings) -> str:
    raw_from = parseaddr(settings.smtp_from)[1]
    return raw_from.rsplit("@", 1)[-1] if "@" in raw_from else "localhost"


def _recover_stale_sending_leases(engine, now: datetime) -> None:
    stale_cutoff = now - _SENDING_LEASE_TIMEOUT
    with Session(engine) as db:
        stale_rec_ids = list(
            db.scalars(
                select(DeliveryRecipient.recording_id)
                .where(
                    DeliveryRecipient.status == "sending",
                    or_(
                        DeliveryRecipient.sending_started_at.is_(None),
                        DeliveryRecipient.sending_started_at < stale_cutoff,
                    ),
                )
                .distinct()
                .order_by(DeliveryRecipient.recording_id.asc())
            ).all()
        )
        for rec_id in stale_rec_ids:
            delivery = db.scalar(
                select(Delivery).where(Delivery.recording_id == rec_id).with_for_update()
            )
            children = list(
                db.scalars(
                    select(DeliveryRecipient)
                    .where(DeliveryRecipient.recording_id == rec_id)
                    .order_by(DeliveryRecipient.id.asc())
                    .with_for_update()
                ).all()
            )
            changed = False
            for child in children:
                if child.status == "sending" and (
                    child.sending_started_at is None or child.sending_started_at < stale_cutoff
                ):
                    child.status = "delivery_unknown"
                    child.error = "process_interrupted"
                    child.sending_started_at = None
                    child.retry_at = None
                    changed = True
            if changed and delivery is not None:
                recompute_delivery_rollup(delivery, children)
        if stale_rec_ids:
            db.commit()


def _create_suppressed_delivery(
    db: Session, recording_id: uuid.UUID, domain: str, reason: str
) -> None:
    db.add(
        Delivery(
            recording_id=recording_id,
            message_id=f"<wortlaut.{recording_id.hex}@{domain}>",
            status="suppressed",
            error=reason,
            recipients=[],
            accepted_recipients=[],
            refused_codes={},
            attempts=0,
        )
    )
    db.commit()
    _MAIL_LOGGER.info("mail_delivery_suppressed recording_id=%s reason=%s", recording_id, reason)


def _fail_pending_children_transcript_deleted(db: Session, rec_id: uuid.UUID) -> None:
    delivery = db.scalar(select(Delivery).where(Delivery.recording_id == rec_id).with_for_update())
    all_children = list(
        db.scalars(
            select(DeliveryRecipient)
            .where(DeliveryRecipient.recording_id == rec_id)
            .order_by(DeliveryRecipient.id.asc())
            .with_for_update()
        ).all()
    )
    for ch in all_children:
        if ch.status == "pending":
            ch.status = "failed"
            ch.error = "transcript_deleted"
            ch.retry_at = None
    if delivery is not None:
        recompute_delivery_rollup(delivery, all_children)
    db.commit()


def smtp_pass(engine) -> None:
    settings = get_settings()
    if not settings.smtp_host:
        return
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as lock_conn:
        acquired = bool(
            lock_conn.execute(
                text("SELECT pg_try_advisory_lock(:lock_key)"),
                {"lock_key": _SMTP_ADVISORY_LOCK_KEY},
            ).scalar()
        )
        if not acquired:
            return
        try:
            now = datetime.now(UTC)
            _recover_stale_sending_leases(engine, now)
            rendered_cache: dict[uuid.UUID, RecordingMailPayload] = {}
            domain = _message_id_domain(settings)

            with Session(engine) as db:
                candidate_ids = list(
                    db.scalars(
                        select(Recording.id)
                        .outerjoin(Delivery, Delivery.recording_id == Recording.id)
                        .where(
                            Delivery.recording_id.is_(None),
                            Recording.processing.in_(["completed", "failed"]),
                            Recording.transcript_deleted_at.is_(None),
                            Recording.metadata_deleted_at.is_(None),
                        )
                        .order_by(Recording.ends_at.asc(), Recording.id.asc())
                    ).all()
                )

            for rec_id in candidate_ids:
                with Session(engine) as db:
                    recording = db.scalar(
                        select(Recording)
                        .where(Recording.id == rec_id)
                        .with_for_update(skip_locked=True)
                    )
                    if (
                        recording is None
                        or recording.transcript_deleted_at is not None
                        or recording.metadata_deleted_at is not None
                        or db.get(Delivery, rec_id) is not None
                    ):
                        continue
                    if recording.processing == "failed":
                        _create_suppressed_delivery(db, recording.id, domain, "processing_failed")
                        continue
                    finished_at = recording.processing_finished_at or recording.ends_at
                    if finished_at < now - _DELIVERY_FRESHNESS_WINDOW:
                        _create_suppressed_delivery(
                            db, recording.id, domain, "delivery_window_expired"
                        )
                        continue
                    payload = render_recording_payload(db, recording)
                    if not payload.has_transcript:
                        if recording.cancelled_at is not None:
                            reason = "cancelled"
                        elif effective_participation_reason(payload.data) in FAILURE_REASONS:
                            reason = "failed_join"
                        else:
                            reason = "empty_transcript"
                        _create_suppressed_delivery(db, recording.id, domain, reason)
                        continue
                    resolved = resolve_delivery_recipients(db, recording, settings)
                    if not resolved:
                        _create_suppressed_delivery(db, recording.id, domain, "no_recipients")
                        continue
                    delivery = Delivery(
                        recording_id=recording.id,
                        message_id=f"<wortlaut.{recording.id.hex}@{domain}>",
                        status="pending",
                        recipients=[],
                        accepted_recipients=[],
                        refused_codes={},
                        attempts=0,
                    )
                    db.add(delivery)
                    db.flush()
                    for email, recipient_class, source in resolved:
                        child_id = uuid.uuid4()
                        db.add(
                            DeliveryRecipient(
                                id=child_id,
                                recording_id=recording.id,
                                recipient_email=email,
                                recipient_class=recipient_class,
                                source=source,
                                message_id=(
                                    f"<wortlaut.{recording.id.hex}.{child_id.hex[:12]}@{domain}>"
                                ),
                                status="pending",
                                attempts=0,
                            )
                        )
                    db.commit()
                    rendered_cache[recording.id] = payload

            with Session(engine) as db:
                pending_rec_ids = list(
                    db.scalars(
                        select(DeliveryRecipient.recording_id)
                        .where(
                            DeliveryRecipient.status == "pending",
                            or_(
                                DeliveryRecipient.retry_at.is_(None),
                                DeliveryRecipient.retry_at <= now,
                            ),
                        )
                        .distinct()
                        .order_by(DeliveryRecipient.recording_id.asc())
                    ).all()
                )

            for rec_id in pending_rec_ids:
                with Session(engine) as db:
                    recording = db.scalar(
                        select(Recording)
                        .where(Recording.id == rec_id)
                        .with_for_update(skip_locked=True)
                    )
                    if recording is None:
                        continue
                    if (
                        recording.transcript_deleted_at is not None
                        or recording.metadata_deleted_at is not None
                    ):
                        _fail_pending_children_transcript_deleted(db, rec_id)
                        continue
                    payload = rendered_cache.get(rec_id)
                    if payload is None:
                        payload = render_recording_payload(db, recording)
                        rendered_cache[rec_id] = payload
                    if not payload.has_transcript:
                        _fail_pending_children_transcript_deleted(db, rec_id)
                        continue
                    child_ids = list(
                        db.scalars(
                            select(DeliveryRecipient.id)
                            .where(
                                DeliveryRecipient.recording_id == rec_id,
                                DeliveryRecipient.status == "pending",
                                or_(
                                    DeliveryRecipient.retry_at.is_(None),
                                    DeliveryRecipient.retry_at <= now,
                                ),
                            )
                            .order_by(
                                DeliveryRecipient.recipient_email.asc(),
                                DeliveryRecipient.id.asc(),
                            )
                        ).all()
                    )

                for child_id in child_ids:
                    message: EmailMessage | None = None
                    attachment_tier: AttachmentTier = "raw"
                    recipient_email = ""
                    recipient_class = ""
                    source = ""
                    with Session(engine) as db:
                        recording = db.scalar(
                            select(Recording)
                            .where(Recording.id == rec_id)
                            .with_for_update(skip_locked=True)
                        )
                        if recording is None:
                            continue
                        delivery = db.scalar(
                            select(Delivery)
                            .where(Delivery.recording_id == rec_id)
                            .with_for_update()
                        )
                        all_children = list(
                            db.scalars(
                                select(DeliveryRecipient)
                                .where(DeliveryRecipient.recording_id == rec_id)
                                .order_by(DeliveryRecipient.id.asc())
                                .with_for_update()
                            ).all()
                        )
                        child = next((c for c in all_children if c.id == child_id), None)
                        if delivery is None or child is None:
                            continue
                        claim_now = datetime.now(UTC)
                        if child.status != "pending" or (
                            child.retry_at is not None and child.retry_at > claim_now
                        ):
                            continue
                        if (
                            recording.transcript_deleted_at is not None
                            or recording.metadata_deleted_at is not None
                        ):
                            child.status = "failed"
                            child.error = "transcript_deleted"
                            child.retry_at = None
                            recompute_delivery_rollup(delivery, all_children)
                            db.commit()
                            continue

                        recipient_email = child.recipient_email
                        recipient_class = child.recipient_class
                        source = child.source
                        try:
                            message, attachment_tier = build_recipient_message(
                                payload, recording, child, settings=settings
                            )
                        except _MessageTooLargeError:
                            child.status = "failed"
                            child.error = "message_too_large"
                            child.retry_at = None
                            recompute_delivery_rollup(delivery, all_children)
                            db.commit()
                            _MAIL_LOGGER.warning(
                                "mail_delivery_dispatch recording_id=%s recipient_id=%s "
                                "recipient_class=%s source=%s attachment_tier=body_only "
                                "status=failed smtp_code=- error=message_too_large has_summary=%s",
                                rec_id,
                                child_id,
                                recipient_class,
                                source,
                                bool(payload.summary),
                            )
                            emit_audit_event(
                                "mail.delivery.dispatch",
                                recording_id=rec_id,
                                recipient_id=child_id,
                                recipient_class=recipient_class,
                                source=source,
                                attachment_tier="body_only",
                                status="failed",
                                smtp_code="-",
                                error="message_too_large",
                            )
                            continue
                        except ValueError, TypeError, UnicodeError:
                            child.status = "failed"
                            child.error = "mail_configuration_invalid"
                            child.retry_at = None
                            recompute_delivery_rollup(delivery, all_children)
                            db.commit()
                            _MAIL_LOGGER.warning(
                                "mail_delivery_dispatch recording_id=%s recipient_id=%s "
                                "recipient_class=%s source=%s attachment_tier=raw "
                                "status=failed smtp_code=- error=mail_configuration_invalid "
                                "has_summary=%s",
                                rec_id,
                                child_id,
                                recipient_class,
                                source,
                                bool(payload.summary),
                            )
                            emit_audit_event(
                                "mail.delivery.dispatch",
                                recording_id=rec_id,
                                recipient_id=child_id,
                                recipient_class=recipient_class,
                                source=source,
                                attachment_tier="raw",
                                status="failed",
                                smtp_code="-",
                                error="mail_configuration_invalid",
                            )
                            continue

                        child.status = "sending"
                        child.sending_started_at = claim_now
                        child.attempts += 1
                        recompute_delivery_rollup(delivery, all_children)
                        db.commit()

                    if message is None:
                        continue

                    outcome, smtp_code, err_code = transmit(message, recipient_email)

                    with Session(engine) as db:
                        delivery = db.scalar(
                            select(Delivery)
                            .where(Delivery.recording_id == rec_id)
                            .with_for_update()
                        )
                        all_children = list(
                            db.scalars(
                                select(DeliveryRecipient)
                                .where(DeliveryRecipient.recording_id == rec_id)
                                .order_by(DeliveryRecipient.id.asc())
                                .with_for_update()
                            ).all()
                        )
                        child = next((c for c in all_children if c.id == child_id), None)
                        if delivery is None or child is None:
                            continue
                        done_now = datetime.now(UTC)
                        child.sending_started_at = None
                        child.smtp_code = smtp_code
                        if outcome == "accepted":
                            child.status = "delivered"
                            child.error = None
                            child.retry_at = None
                            child.delivered_at = done_now
                        elif outcome == "unknown":
                            child.status = "delivery_unknown"
                            child.error = err_code or "smtp_disconnected"
                            child.retry_at = None
                        elif outcome == "permanent_failed":
                            child.status = "failed"
                            child.error = err_code or "smtp_5xx"
                            child.retry_at = None
                        else:
                            child.error = err_code or "smtp_4xx"
                            if child.attempts >= settings.mail_max_attempts:
                                child.status = "failed"
                                child.retry_at = None
                            else:
                                child.status = "pending"
                                child.retry_at = done_now + timedelta(seconds=60 * child.attempts)
                        final_status = child.status
                        final_error = child.error or "-"
                        recompute_delivery_rollup(delivery, all_children)
                        db.commit()

                    _MAIL_LOGGER.info(
                        "mail_delivery_dispatch recording_id=%s recipient_id=%s "
                        "recipient_class=%s source=%s attachment_tier=%s status=%s "
                        "smtp_code=%s error=%s has_summary=%s",
                        rec_id,
                        child_id,
                        recipient_class,
                        source,
                        attachment_tier,
                        final_status,
                        smtp_code if smtp_code is not None else "-",
                        final_error,
                        bool(payload.summary),
                    )
                    emit_audit_event(
                        "mail.delivery.dispatch",
                        recording_id=rec_id,
                        recipient_id=child_id,
                        recipient_class=recipient_class,
                        source=source,
                        attachment_tier=attachment_tier,
                        status=final_status,
                        smtp_code=smtp_code if smtp_code is not None else "-",
                        error=final_error,
                    )
        finally:
            try:
                lock_conn.execute(
                    text("SELECT pg_advisory_unlock(:lock_key)"),
                    {"lock_key": _SMTP_ADVISORY_LOCK_KEY},
                )
            except Exception as exc:
                _MAIL_LOGGER.warning("smtp_advisory_unlock_failed error=%s", type(exc).__name__)
                lock_conn.invalidate()
