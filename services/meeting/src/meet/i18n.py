"""Backend 30-language i18n catalog loader and translation helpers."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any

from meet.languages import (
    UI_LOCALES,
    UiLocale,
    is_rtl_locale,
    normalize_ui_locale,
)

_LOCALES_DIR = Path(__file__).resolve().parent / "locales"
_LOCALE_FILES: dict[UiLocale, Path] = {
    locale: _LOCALES_DIR / f"{locale}.json" for locale in UI_LOCALES
}

FAILURE_REASON_KEYS: tuple[str, ...] = (
    "lobby_timeout",
    "admission_denied",
    "prejoin_denied",
    "human_verification_required",
    "consent_required",
    "teams_auth_required",
    "teams_verification_required",
    "teams_prejoin_timeout",
    "zoom_auth_required",
    "zoom_passcode_required",
    "zoom_web_client_disabled",
    "zoom_prejoin_timeout",
    "auth_session_missing",
    "join_button_missing",
    "guest_name_missing",
    "guest_name_input_failed",
    "meeting_not_found",
    "missed",
    "removed",
    "room_empty",
    "worker_failed",
    "worker_startup_failed",
)


def locales_dir() -> Path:
    return _LOCALES_DIR


@lru_cache(maxsize=64)
def load_catalog(lang: str | None) -> dict[str, Any]:
    """Load the JSON catalog for a normalized `UiLocale` (cached in memory)."""
    code: UiLocale = normalize_ui_locale(lang)
    path = _LOCALE_FILES.get(code)
    if path is None or not path.is_file():
        if code != "en":
            return load_catalog("en")
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def _lookup(catalog: dict[str, Any], key: str) -> Any:
    if key in catalog:
        return catalog[key]
    node: Any = catalog
    for part in key.split("."):
        if isinstance(node, dict) and part in node:
            node = node[part]
        else:
            return None
    return node


def get_value(lang: str | None, key: str) -> Any:
    """Resolve a dotted key from the target locale catalog with `en` -> `de` fallback."""
    code = normalize_ui_locale(lang)
    for candidate in (code, "en", "de"):
        val = _lookup(load_catalog(candidate), key)
        if val is not None:
            return val
    return None


def t(lang: str | None, key: str, **kwargs: Any) -> str:
    """Translate a dotted key for `lang` and format optional `{placeholder}` variables."""
    val = get_value(lang, key)
    if not isinstance(val, str):
        return key
    if kwargs:
        try:
            return val.format(**kwargs)
        except KeyError:
            return val
    return val


def localized_failure_reasons(lang: str | None) -> dict[str, str]:
    """Return all 22 failure reason explanations localized for `lang`."""
    return {code: t(lang, f"failure_reasons.{code}") for code in FAILURE_REASON_KEYS}


def text_dir(lang: str | None) -> str:
    """Return HTML `dir` attribute value (`'rtl'` or `'ltr'`) for `lang`."""
    return "rtl" if is_rtl_locale(lang) else "ltr"


def supported_ui_locales() -> tuple[UiLocale, ...]:
    return UI_LOCALES
