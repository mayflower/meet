"""Shared structured audit logging helpers (`wortlaut.audit`)."""

from __future__ import annotations

import logging

_AUDIT_LOGGER = logging.getLogger("wortlaut.audit")


def audit_safe(value: object, *, max_len: int = 160) -> str:
    """Strip CR/LF and control characters before writing structured audit log fields."""
    text = str(value if value is not None else "-")
    text = text.replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    text = "".join(ch if ch >= " " and ch != "\x7f" else " " for ch in text)
    cleaned = " ".join(text.split())
    return cleaned[:max_len] if cleaned else "-"


def emit_audit_event(event: str, **fields: object) -> None:
    """Emit a single-line key=value record to the `wortlaut.audit` structured logger."""
    parts = [f"audit_event={audit_safe(event)}"]
    for key, val in fields.items():
        parts.append(f"{key}={audit_safe(val)}")
    _AUDIT_LOGGER.info(" ".join(parts))
