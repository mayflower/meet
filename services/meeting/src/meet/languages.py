"""Canonical Qwen3-ASR 30-language registry, UI locale mapping, and alias normalization."""

import re
from typing import Literal

QWEN_ASR_LANGUAGES: tuple[str, ...] = (
    "Chinese",
    "English",
    "Cantonese",
    "Arabic",
    "German",
    "French",
    "Spanish",
    "Portuguese",
    "Indonesian",
    "Italian",
    "Korean",
    "Russian",
    "Thai",
    "Vietnamese",
    "Japanese",
    "Turkish",
    "Hindi",
    "Malay",
    "Dutch",
    "Swedish",
    "Danish",
    "Finnish",
    "Polish",
    "Czech",
    "Filipino",
    "Persian",
    "Greek",
    "Hungarian",
    "Macedonian",
    "Romanian",
)

UiLocale = Literal[
    "de",
    "en",
    "fr",
    "es",
    "it",
    "pt",
    "nl",
    "pl",
    "cs",
    "da",
    "sv",
    "fi",
    "hu",
    "ro",
    "el",
    "mk",
    "ru",
    "tr",
    "ar",
    "fa",
    "hi",
    "zh",
    "yue",
    "ja",
    "ko",
    "th",
    "vi",
    "id",
    "ms",
    "fil",
]

UI_LOCALES: tuple[UiLocale, ...] = (
    "de",
    "en",
    "fr",
    "es",
    "it",
    "pt",
    "nl",
    "pl",
    "cs",
    "da",
    "sv",
    "fi",
    "hu",
    "ro",
    "el",
    "mk",
    "ru",
    "tr",
    "ar",
    "fa",
    "hi",
    "zh",
    "yue",
    "ja",
    "ko",
    "th",
    "vi",
    "id",
    "ms",
    "fil",
)

UI_LOCALE_TO_ASR_LANGUAGE: dict[UiLocale, str] = {
    "de": "German",
    "en": "English",
    "fr": "French",
    "es": "Spanish",
    "it": "Italian",
    "pt": "Portuguese",
    "nl": "Dutch",
    "pl": "Polish",
    "cs": "Czech",
    "da": "Danish",
    "sv": "Swedish",
    "fi": "Finnish",
    "hu": "Hungarian",
    "ro": "Romanian",
    "el": "Greek",
    "mk": "Macedonian",
    "ru": "Russian",
    "tr": "Turkish",
    "ar": "Arabic",
    "fa": "Persian",
    "hi": "Hindi",
    "zh": "Chinese",
    "yue": "Cantonese",
    "ja": "Japanese",
    "ko": "Korean",
    "th": "Thai",
    "vi": "Vietnamese",
    "id": "Indonesian",
    "ms": "Malay",
    "fil": "Filipino",
}

ASR_LANGUAGE_TO_UI_LOCALE: dict[str, UiLocale] = {
    asr: code for code, asr in UI_LOCALE_TO_ASR_LANGUAGE.items()
}

UI_LOCALE_BCP47: dict[UiLocale, str] = {
    "de": "de-DE",
    "en": "en-US",
    "fr": "fr-FR",
    "es": "es-ES",
    "it": "it-IT",
    "pt": "pt-PT",
    "nl": "nl-NL",
    "pl": "pl-PL",
    "cs": "cs-CZ",
    "da": "da-DK",
    "sv": "sv-SE",
    "fi": "fi-FI",
    "hu": "hu-HU",
    "ro": "ro-RO",
    "el": "el-GR",
    "mk": "mk-MK",
    "ru": "ru-RU",
    "tr": "tr-TR",
    "ar": "ar-SA",
    "fa": "fa-IR",
    "hi": "hi-IN",
    "zh": "zh-CN",
    "yue": "zh-HK",
    "ja": "ja-JP",
    "ko": "ko-KR",
    "th": "th-TH",
    "vi": "vi-VN",
    "id": "id-ID",
    "ms": "ms-MY",
    "fil": "fil-PH",
}

UI_LOCALE_NATIVE_NAMES: dict[UiLocale, str] = {
    "de": "Deutsch",
    "en": "English",
    "fr": "Français",
    "es": "Español",
    "it": "Italiano",
    "pt": "Português",
    "nl": "Nederlands",
    "pl": "Polski",
    "cs": "Čeština",
    "da": "Dansk",
    "sv": "Svenska",
    "fi": "Suomi",
    "hu": "Magyar",
    "ro": "Română",
    "el": "Ελληνικά",
    "mk": "Македонски",
    "ru": "Русский",
    "tr": "Türkçe",
    "ar": "العربية",
    "fa": "فارسی",
    "hi": "हिन्दी",
    "zh": "中文",
    "yue": "粵語",
    "ja": "日本語",
    "ko": "한국어",
    "th": "ไทย",
    "vi": "Tiếng Việt",
    "id": "Bahasa Indonesia",
    "ms": "Bahasa Melayu",
    "fil": "Tagalog",
}

RTL_LOCALES: frozenset[UiLocale] = frozenset({"ar", "fa"})

_CANONICAL_LOWER: dict[str, str] = {lang.lower(): lang for lang in QWEN_ASR_LANGUAGES}

LANGUAGE_ALIASES: dict[str, str] = {
    **_CANONICAL_LOWER,
    # ISO-639 codes & common regional tags
    "zh": "Chinese",
    "zh-cn": "Chinese",
    "zh-sg": "Chinese",
    "zh-tw": "Chinese",
    "zh-hans": "Chinese",
    "zh-hant": "Chinese",
    "cmn": "Chinese",
    "mandarin": "Chinese",
    "chinesisch": "Chinese",
    "中文": "Chinese",
    "汉语": "Chinese",
    "普通话": "Chinese",
    "en": "English",
    "en-us": "English",
    "en-gb": "English",
    "en-au": "English",
    "en-ca": "English",
    "eng": "English",
    "englisch": "English",
    "yue": "Cantonese",
    "zh-hk": "Cantonese",
    "zh-yue": "Cantonese",
    "kantonesisch": "Cantonese",
    "粵語": "Cantonese",
    "粤语": "Cantonese",
    "广东话": "Cantonese",
    "ar": "Arabic",
    "ara": "Arabic",
    "arabisch": "Arabic",
    "العربية": "Arabic",
    "de": "German",
    "de-de": "German",
    "de-at": "German",
    "de-ch": "German",
    "deu": "German",
    "ger": "German",
    "deutsch": "German",
    "fr": "French",
    "fr-fr": "French",
    "fr-ca": "French",
    "fr-ch": "French",
    "fra": "French",
    "fre": "French",
    "französisch": "French",
    "franzoesisch": "French",
    "français": "French",
    "francais": "French",
    "es": "Spanish",
    "es-es": "Spanish",
    "es-mx": "Spanish",
    "es-419": "Spanish",
    "spa": "Spanish",
    "spanisch": "Spanish",
    "español": "Spanish",
    "espanol": "Spanish",
    "pt": "Portuguese",
    "pt-pt": "Portuguese",
    "pt-br": "Portuguese",
    "por": "Portuguese",
    "portugiesisch": "Portuguese",
    "português": "Portuguese",
    "portugues": "Portuguese",
    "id": "Indonesian",
    "id-id": "Indonesian",
    "ind": "Indonesian",
    "indonesisch": "Indonesian",
    "bahasa indonesia": "Indonesian",
    "it": "Italian",
    "it-it": "Italian",
    "ita": "Italian",
    "italienisch": "Italian",
    "italiano": "Italian",
    "ko": "Korean",
    "ko-kr": "Korean",
    "kor": "Korean",
    "koreanisch": "Korean",
    "한국어": "Korean",
    "ru": "Russian",
    "ru-ru": "Russian",
    "rus": "Russian",
    "russisch": "Russian",
    "русский": "Russian",
    "th": "Thai",
    "th-th": "Thai",
    "tha": "Thai",
    "thailändisch": "Thai",
    "thailaendisch": "Thai",
    "ไทย": "Thai",
    "vi": "Vietnamese",
    "vi-vn": "Vietnamese",
    "vie": "Vietnamese",
    "vietnamesisch": "Vietnamese",
    "tiếng việt": "Vietnamese",
    "tieng viet": "Vietnamese",
    "ja": "Japanese",
    "ja-jp": "Japanese",
    "jp": "Japanese",
    "jpn": "Japanese",
    "japanisch": "Japanese",
    "日本語": "Japanese",
    "tr": "Turkish",
    "tr-tr": "Turkish",
    "tur": "Turkish",
    "türkisch": "Turkish",
    "tuerkisch": "Turkish",
    "türkçe": "Turkish",
    "turkce": "Turkish",
    "hi": "Hindi",
    "hi-in": "Hindi",
    "hin": "Hindi",
    "हिन्दी": "Hindi",
    "हिंदी": "Hindi",
    "ms": "Malay",
    "ms-my": "Malay",
    "msa": "Malay",
    "may": "Malay",
    "malaiisch": "Malay",
    "bahasa melayu": "Malay",
    "nl": "Dutch",
    "nl-nl": "Dutch",
    "nl-be": "Dutch",
    "nld": "Dutch",
    "dut": "Dutch",
    "niederländisch": "Dutch",
    "niederlaendisch": "Dutch",
    "holländisch": "Dutch",
    "nederlands": "Dutch",
    "sv": "Swedish",
    "sv-se": "Swedish",
    "swe": "Swedish",
    "schwedisch": "Swedish",
    "svenska": "Swedish",
    "da": "Danish",
    "da-dk": "Danish",
    "dan": "Danish",
    "dänisch": "Danish",
    "daenisch": "Danish",
    "dansk": "Danish",
    "fi": "Finnish",
    "fi-fi": "Finnish",
    "fin": "Finnish",
    "finnisch": "Finnish",
    "suomi": "Finnish",
    "pl": "Polish",
    "pl-pl": "Polish",
    "pol": "Polish",
    "polnisch": "Polish",
    "polski": "Polish",
    "cs": "Czech",
    "cs-cz": "Czech",
    "cz": "Czech",
    "ces": "Czech",
    "cze": "Czech",
    "tschechisch": "Czech",
    "čeština": "Czech",
    "cestina": "Czech",
    "fil": "Filipino",
    "fil-ph": "Filipino",
    "tl": "Filipino",
    "tl-ph": "Filipino",
    "tagalog": "Filipino",
    "fa": "Persian",
    "fa-ir": "Persian",
    "fas": "Persian",
    "per": "Persian",
    "farsi": "Persian",
    "persisch": "Persian",
    "فارسی": "Persian",
    "el": "Greek",
    "el-gr": "Greek",
    "gr": "Greek",
    "ell": "Greek",
    "gre": "Greek",
    "griechisch": "Greek",
    "ελληνικά": "Greek",
    "hu": "Hungarian",
    "hu-hu": "Hungarian",
    "hun": "Hungarian",
    "ungarisch": "Hungarian",
    "magyar": "Hungarian",
    "mk": "Macedonian",
    "mk-mk": "Macedonian",
    "mkd": "Macedonian",
    "mac": "Macedonian",
    "mazedonisch": "Macedonian",
    "македонски": "Macedonian",
    "ro": "Romanian",
    "ro-ro": "Romanian",
    "ron": "Romanian",
    "rum": "Romanian",
    "rumänisch": "Romanian",
    "rumaenisch": "Romanian",
    "română": "Romanian",
    "romana": "Romanian",
}

_AUTO_TOKENS = frozenset({"*", "auto", "all", "automatisch", "automatic", "multilingual", "alle"})


def normalize_asr_language(raw: str | None) -> str | None:
    """Validate and normalize an ASR language specification.

    Returns:
      - `None` if `raw` is `None` or blank (meaning unset / inherit default),
      - `"auto"` for `*` / `auto` / `all` (all 30 Qwen3-ASR languages),
      - comma-separated canonical Qwen3-ASR language names (e.g. `"Japanese"` or
        `"German,English"`).
    Raises `ValueError` on unrecognized language names.
    """
    if raw is None:
        return None
    cleaned = " ".join(str(raw).split()).strip()
    if not cleaned:
        return None
    if cleaned.lower() in _AUTO_TOKENS:
        return "auto"
    parts = [p.strip() for p in re.split(r"[,+/;&|]+", cleaned) if p.strip()]
    if not parts:
        return None
    resolved: list[str] = []
    seen: set[str] = set()
    for part in parts:
        key = part.lower().replace("_", "-")
        if key in _AUTO_TOKENS:
            return "auto"
        canon = LANGUAGE_ALIASES.get(key)
        if canon is None and "-" in key:
            canon = LANGUAGE_ALIASES.get(key.split("-", 1)[0])
        if canon is None:
            raise ValueError(
                f"Unsupported Qwen3-ASR language '{part}'. "
                f"Supported: auto (*) or {', '.join(QWEN_ASR_LANGUAGES)}"
            )
        if canon not in seen:
            seen.add(canon)
            resolved.append(canon)
    if len(resolved) >= len(QWEN_ASR_LANGUAGES):
        return "auto"
    return ",".join(resolved)


def to_asr_header_value(lang_spec: str | None) -> str:
    """Convert normalized recording language spec into `X-ASR-Languages` header value."""
    if not lang_spec or lang_spec == "auto":
        return "*"
    return lang_spec


def effective_recording_language(recording_or_meta, settings=None) -> str:
    """Resolve effective normalized ASR language for a Recording (or protocol_meta dict)."""
    meta: dict = {}
    if isinstance(recording_or_meta, dict):
        meta = recording_or_meta
    elif recording_or_meta is not None:
        raw_meta = getattr(recording_or_meta, "protocol_meta", None)
        if isinstance(raw_meta, dict):
            meta = raw_meta
    raw_rec_lang = meta.get("asr_language")
    if isinstance(raw_rec_lang, str) and raw_rec_lang.strip():
        try:
            norm = normalize_asr_language(raw_rec_lang)
            if norm:
                return norm
        except ValueError:
            pass
    if settings is not None:
        raw_default = getattr(settings, "asr_languages", None)
        if isinstance(raw_default, str) and raw_default.strip():
            try:
                norm_def = normalize_asr_language(raw_default)
                if norm_def:
                    return norm_def
            except ValueError:
                pass
    return "auto"


def is_rtl_locale(locale: str | None) -> bool:
    """Return True if the normalized UI locale uses right-to-left script."""
    return normalize_ui_locale(locale) in RTL_LOCALES


def ui_locale_to_asr_language(locale: str | None) -> str:
    """Map a UI locale code (or alias) to its canonical Qwen3-ASR language name."""
    return UI_LOCALE_TO_ASR_LANGUAGE[normalize_ui_locale(locale)]


def ui_locale_to_bcp47(locale: str | None) -> str:
    """Map a UI locale code (or alias) to a canonical BCP-47 locale tag."""
    return UI_LOCALE_BCP47[normalize_ui_locale(locale)]


_CANONICAL_UI_LOCALE: dict[str, UiLocale] = {loc: loc for loc in UI_LOCALES}


def normalize_ui_locale(
    raw: str | None,
    *,
    default: UiLocale = "de",
    strict: bool = False,
) -> UiLocale:
    """Normalize a locale code, BCP-47 tag, or language name to one of the 30 `UiLocale` codes."""
    if raw is None:
        return default
    cleaned = " ".join(str(raw).split()).strip()
    if not cleaned:
        return default
    key = cleaned.lower().replace("_", "-")
    direct = _CANONICAL_UI_LOCALE.get(key)
    if direct is not None:
        return direct
    # Check Cantonese / Chinese tags before splitting primary subtag
    if key.startswith(("zh-hk", "zh-yue", "yue-")) or key == "yue":
        return "yue"
    canon = LANGUAGE_ALIASES.get(key)
    if canon is None and "-" in key:
        canon = LANGUAGE_ALIASES.get(key.split("-", 1)[0])
    if canon is not None:
        return ASR_LANGUAGE_TO_UI_LOCALE[canon]
    if strict:
        raise ValueError(f"Unsupported UI locale '{raw}'. Supported: {', '.join(UI_LOCALES)}")
    return default


def parse_accept_language(
    header: str | None,
    *,
    default: UiLocale = "de",
) -> UiLocale:
    """Select the highest-priority supported `UiLocale` from an HTTP Accept-Language header."""
    if not header:
        return default
    candidates: list[tuple[float, int, str]] = []
    for idx, part in enumerate(str(header).split(",")):
        item = part.strip()
        if not item:
            continue
        pieces = [p.strip() for p in item.split(";")]
        tag = pieces[0]
        if not tag or tag == "*":
            continue
        quality = 1.0
        for param in pieces[1:]:
            if param.lower().startswith("q="):
                try:
                    quality = float(param[2:].strip())
                except ValueError:
                    quality = 0.0
        if quality > 0:
            candidates.append((quality, -idx, tag))
    for _, _, tag in sorted(candidates, reverse=True):
        try:
            return normalize_ui_locale(tag, default=default, strict=True)
        except ValueError:
            continue
    return default
