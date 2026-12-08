"""Self-contained operator and transcript web UI served directly by the meeting service."""

import hashlib
import html
import json
from email.utils import parseaddr
from functools import lru_cache
from pathlib import Path

from meet.i18n import localized_failure_reasons, t, text_dir
from meet.languages import (
    QWEN_ASR_LANGUAGES,
    UI_LOCALE_NATIVE_NAMES,
    UI_LOCALES,
    effective_recording_language,
    normalize_ui_locale,
    parse_accept_language,
)
from meet.oidc import (
    _provider_fallback_discovery,
    get_configured_auth_providers,
    provider_extra_auth_params,
)
from meet.passwordless_auth import passkeys_enabled
from meet.settings import get_settings


@lru_cache(maxsize=1)
def _asset_version() -> str:
    digest = hashlib.sha256()
    found = False
    here = Path(__file__).resolve()
    candidates = [Path("/app/sdk/ui/app.js"), Path("/app/sdk/ui/app.css")]
    if len(here.parents) > 4:
        candidates.extend(
            [
                here.parents[4] / "worker/dist/ui/app.js",
                here.parents[4] / "worker/dist/ui/app.css",
            ]
        )
    for candidate in candidates:
        if candidate.is_file():
            digest.update(candidate.read_bytes())
            found = True
    return digest.hexdigest()[:12] if found else "1"


FAVICON_DATA_URI = (
    "data:image/svg+xml,"
    "%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 400'%3E"
    "%3Cpath d='M28,260L200,346L200,364L28,278Z' fill='%231b4183'/%3E"
    "%3Cpath d='M200,346L372,260L372,278L200,364Z' fill='%23112c5c'/%3E"
    "%3Cpath d='M200,174L372,260L200,346L28,260Z' fill='%2312264a'/%3E"
    "%3Cpath d='M100,39L116,31L300,123L284,131Z' fill='%235ab4ff'/%3E"
    "%3Cpath d='M284,131L300,123L300,293L284,301Z' fill='%232a7fd6'/%3E"
    "%3Cpath d='M226,272L242,264L190,294L174,302Z' fill='%23205ea5'/%3E"
    "%3Cpath d='M100,39L284,131L284,301L226,272L174,302L174,246L100,209Z' fill='%23bfe0f7'/%3E"
    "%3Cpath d='M122,96L262,166L262,192L122,122Z' fill='%23112c5c'/%3E"
    "%3Cpath d='M122,141L210,185L210,211L122,167Z' fill='%23112c5c'/%3E"
    "%3C/svg%3E"
)

STONE_THEME_VARS_CSS = """    :root {
      color-scheme: light dark;
      --bg: light-dark(#fafaf9, #111113);
      --surface: light-dark(#ffffff, #18181b);
      --muted-bg: light-dark(#f5f5f4, #222226);
      --border: light-dark(#e7e5e4, #27272a);
      --text: light-dark(#1c1917, #fafaf9);
      --muted: light-dark(#57534e, #a8a29e);
      --accent: light-dark(#205ea5, #2a7fd6);
      --accent-fg: light-dark(#ffffff, #ffffff);
      --accent-hover: light-dark(#1b4183, #5ab4ff);
      --meet-accent-ink: light-dark(#1b4183, #5ab4ff);
      --meet-accent-bg: light-dark(rgba(32, 94, 165, 0.09), rgba(90, 180, 255, 0.14));
      --meet-accent-border: light-dark(rgba(32, 94, 165, 0.28), rgba(90, 180, 255, 0.34));
      --amber: light-dark(#92400e, #fbbf24);
      --amber-bg: light-dark(#fffbeb, rgba(245, 158, 11, 0.09));
      --amber-border: light-dark(#fde68a, rgba(245, 158, 11, 0.34));
      --danger-bg: light-dark(#fef2f2, rgba(239, 68, 68, 0.12));
      --danger-border: light-dark(#fecaca, rgba(239, 68, 68, 0.36));
      --danger-text: light-dark(#991b1b, #fca5a5);
    }
    html[data-theme="light"] { color-scheme: light; }
    html[data-theme="dark"] { color-scheme: dark; }"""

STONE_THEME_INIT_SCRIPT = """  <script>
    (function () {
      try {
        var m = localStorage.getItem('meet_theme_mode');
        var sys = window.matchMedia('(prefers-color-scheme: dark)').matches;
        var dark = m === 'dark' || (m !== 'light' && sys);
        document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
      } catch (e) {}
    })();
  </script>"""

BRAND_WAVEFORM_SVG = (
    '<svg width="24" height="24" viewBox="0 0 400 400" fill="none" aria-hidden="true">'
    '<path d="M28,260L200,346L200,364L28,278Z" fill="#1b4183"/>'
    '<path d="M200,346L372,260L372,278L200,364Z" fill="#112c5c"/>'
    '<path d="M200,174L372,260L200,346L28,260Z" fill="#12264a"/>'
    '<path d="M100,39L116,31L300,123L284,131Z" fill="#5ab4ff"/>'
    '<path d="M284,131L300,123L300,293L284,301Z" fill="#2a7fd6"/>'
    '<path d="M226,272L242,264L190,294L174,302Z" fill="#205ea5"/>'
    '<path d="M100,39L284,131L284,301L226,272L174,302L174,246L100,209Z" fill="#bfe0f7"/>'
    '<path d="M122,96L262,166L262,192L122,122Z" fill="#112c5c"/>'
    '<path d="M122,141L210,185L210,211L122,167Z" fill="#112c5c"/>'
    "</svg>"
)

_PRIVACY_STYLE_BLOCK = (
    "  <style>\n" + STONE_THEME_VARS_CSS + """
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100vh;
      background-color: var(--bg);
      color: var(--text);
      font-family: var(--font-family-body, system-ui, -apple-system, sans-serif);
      line-height: 1.62;
      -webkit-font-smoothing: antialiased;
    }
    .priv-topbar {
      border-bottom: 1px solid var(--border);
      background: var(--bg);
    }
    .priv-topbar-inner {
      max-width: 820px;
      margin: 0 auto;
      padding: 14px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .priv-brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      text-decoration: none;
      color: var(--text);
      font-size: 14px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .priv-mark {
      width: 28px;
      height: 28px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      flex-shrink: 0;
    }
    .priv-pill {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--meet-accent-ink);
      background: var(--meet-accent-bg);
      border: 1px solid var(--meet-accent-border);
    }
    .priv-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 13px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
      background: var(--surface);
      border: 1px solid var(--border);
      text-decoration: none;
      white-space: nowrap;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .priv-btn:hover {
      background: var(--muted-bg);
    }
    .priv-lang-select {
      appearance: none;
      -webkit-appearance: none;
      padding: 6px 28px 6px 12px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      font-family: inherit;
      color: var(--text);
      background-color: var(--surface);
      background-image: url("data:image/svg+xml,"""
    "%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' "
    "fill='none' stroke='%23888' stroke-width='2.2' stroke-linecap='round' "
    "stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E"
    """");
      background-repeat: no-repeat;
      background-position: right 10px center;
      border: 1px solid var(--border);
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease;
    }
    [dir="rtl"] .priv-lang-select {
      padding: 6px 12px 6px 28px;
      background-position: left 10px center;
    }
    .priv-lang-select:hover {
      background-color: var(--muted-bg);
    }
    .priv-lang-select:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .priv-container {
      max-width: 820px;
      margin: 0 auto;
      padding: 36px 24px 64px;
      display: flex;
      flex-direction: column;
      gap: 28px;
    }
    .priv-hero {
      padding-bottom: 24px;
      border-bottom: 1px solid var(--border);
    }
    .priv-title {
      margin: 0;
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.02em;
      line-height: 1.22;
      color: var(--text);
      text-wrap: balance;
    }
    .priv-subtitle {
      margin: 10px 0 0;
      font-size: 14.5px;
      color: var(--muted);
      max-width: 68ch;
    }
    .priv-section {
      padding-bottom: 26px;
      border-bottom: 1px solid var(--border);
    }
    .priv-section h2 {
      margin: 0 0 10px;
      font-size: 16px;
      font-weight: 650;
      letter-spacing: -0.01em;
      color: var(--text);
    }
    .priv-section p {
      margin: 0;
      font-size: 14px;
      color: var(--muted);
      max-width: 58ch;
    }
    .priv-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
      padding-bottom: 26px;
      border-bottom: 1px solid var(--border);
    }
    @media (max-width: 640px) {
      .priv-grid { grid-template-columns: 1fr; }
    }
    .priv-card-sm {
      border-radius: 12px;
      border: 1px solid var(--border);
      background: var(--surface);
      padding: 20px;
    }
    .priv-card-sm h3 {
      margin: 0 0 8px;
      font-size: 14px;
      font-weight: 650;
      color: var(--text);
    }
    .priv-card-sm p {
      margin: 0;
      font-size: 13.5px;
      color: var(--muted);
    }
    .priv-list {
      margin: 0;
      padding-inline-start: 20px;
      font-size: 14px;
      color: var(--muted);
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-width: 58ch;
    }
    .priv-list strong, .priv-section p strong, .priv-callout p strong {
      color: var(--text);
      font-weight: 600;
    }
    .priv-kbd {
      display: inline-block;
      direction: ltr;
      unicode-bidi: isolate;
      padding: 1px 7px;
      border-radius: 6px;
      font-family: 'Liberation Mono', 'DejaVu Sans Mono', ui-monospace, monospace;
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text);
      background: var(--muted-bg);
      border: 1px solid var(--border);
    }
    .priv-callout {
      border-radius: 12px;
      border: 1px solid var(--amber-border);
      background: var(--amber-bg);
      padding: 22px 24px;
    }
    .priv-callout h2 {
      margin: 0 0 10px;
      font-size: 16px;
      font-weight: 650;
      color: var(--amber);
    }
    .priv-callout p {
      margin: 0;
      font-size: 14px;
      color: var(--muted);
      max-width: 58ch;
    }
    .priv-callout a {
      color: var(--amber);
      font-weight: 600;
      text-decoration: underline;
      text-underline-offset: 0.2em;
    }
  </style>
""" + STONE_THEME_INIT_SCRIPT
)

_BRAND_MARK_SVG = f'<span class="priv-mark" aria-hidden="true">{BRAND_WAVEFORM_SVG}</span>'

UI_HTML = """<!DOCTYPE html>
<html lang="__DEFAULT_LOCALE__" dir="__TEXT_DIR__" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>mAIstack meet – Meeting-Transkription</title>
  <link rel="icon" type="image/svg+xml" href="__FAVICON_DATA_URI__">
  <link rel="stylesheet" href="/sdk/ui/v/__ASSET_VERSION__/app.css">
</head>
<body
  class="bg-[var(--color-background-body,#111113)]
         text-[var(--color-text-primary,#fafaf9)] antialiased"
>
  <div id="root">
    <!-- Bot in ein Meeting schicken · title-search · participation-filter -->
    <!-- rejoin-rec-btn · copy-transcript-btn -->
  </div>
  <script>
    window.__MEET_BOOT__ = __BOOT_PAYLOAD_JSON__;
  </script>
  <script type="module" src="/sdk/ui/v/__ASSET_VERSION__/app.js"></script>
</body>
</html>
"""


def _build_oidc_instance_info(s) -> dict:
    providers = get_configured_auth_providers()
    serialized = []
    for p in providers:
        fallback = _provider_fallback_discovery(p)
        serialized.append(
            {
                "id": p.id,
                "label": p.label,
                "issuer": p.issuer,
                "authorizationEndpoint": fallback["authorization_endpoint"],
                "clientId": p.client_id,
                "extraParams": provider_extra_auth_params(p),
            }
        )
    primary = serialized[0] if serialized else None
    return {
        "enabled": bool(serialized),
        "issuer": primary["issuer"] if primary else "",
        "authorizationEndpoint": primary["authorizationEndpoint"] if primary else "",
        "clientId": primary["clientId"] if primary else (s.oidc_client_id or "meet"),
        "allowedDomains": list(s.oidc_allowed_domains or []),
        "providers": serialized,
    }


def _build_instance_info() -> dict:
    try:
        s = get_settings()
    except Exception:
        return {
            "assistantName": "mAIstack meet",
            "defaultLocale": "de",
            "botEmail": None,
            "providers": {
                "google_meet": True,
                "google_meet_auth_session": False,
                "teams": True,
                "webex": True,
                "zoom": True,
                "zoom_auth_session": False,
            },
            "mail": {
                "imapEnabled": False,
                "smtpEnabled": False,
                "senderAuth": "gateway",
                "allowedDomains": [],
            },
            "limits": {
                "maxActiveMeetings": 15,
                "lobbyTimeoutSeconds": 600,
                "emptyRoomTimeoutSeconds": 300,
            },
            "retention": {
                "audioHours": 24,
                "transcriptDays": 30,
            },
            "oidc": {
                "enabled": False,
                "issuer": "",
                "clientId": "meet",
                "allowedDomains": [],
                "providers": [],
            },
            "calendarOAuth": {
                "googleEnabled": False,
                "microsoftEnabled": False,
                "googleClientId": "",
                "microsoftClientId": "",
                "microsoftTenantId": "common",
            },
            "privacyUrl": "/privacy",
            "enable_keyframes": True,
            "llmSummaryEnabled": False,
            "llmModel": "",
            "asrLanguages": list(QWEN_ASR_LANGUAGES),
            "defaultAsrLanguage": "auto",
        }

    bot_email: str | None = None
    if s.smtp_from and s.smtp_from != "meet@localhost":
        bot_email = parseaddr(s.smtp_from)[1] or s.smtp_from
    elif s.imap_username and "@" in s.imap_username:
        bot_email = s.imap_username

    return {
        "assistantName": s.assistant_name or "mAIstack meet",
        "defaultLocale": s.default_locale,
        "botEmail": bot_email,
        "providers": {
            "google_meet": bool(s.enable_google_meet),
            "google_meet_auth_session": bool(s.meet_storage_state_secret),
            "teams": bool(s.enable_teams),
            "webex": bool(s.webex_service_token) or bool(s.enable_webex_browser),
            "zoom": bool(s.enable_zoom),
            "zoom_auth_session": bool(s.zoom_storage_state_secret),
        },
        "mail": {
            "imapEnabled": bool(s.enable_imap),
            "smtpEnabled": bool(s.enable_smtp),
            "senderAuth": s.mail_sender_auth,
            "allowedDomains": list(s.mail_allowed_sender_domains or []),
        },
        "limits": {
            "maxActiveMeetings": s.max_active_meetings,
            "lobbyTimeoutSeconds": s.lobby_timeout_seconds,
            "emptyRoomTimeoutSeconds": s.empty_room_timeout_seconds,
        },
        "retention": {
            "audioHours": s.audio_retention_hours,
            "transcriptDays": s.transcript_retention_days,
        },
        "oidc": _build_oidc_instance_info(s),
        "emailAuth": {
            "enabled": s.email_auth_configured(),
            "passkeysEnabled": passkeys_enabled(s),
        },
        "calendarOAuth": {
            "googleEnabled": bool(s.google_calendar_client_id and s.google_calendar_client_secret),
            "microsoftEnabled": bool(s.microsoft_calendar_client_id),
            "googleClientId": s.google_calendar_client_id or "",
            "microsoftClientId": s.microsoft_calendar_client_id or "",
            "microsoftTenantId": s.microsoft_calendar_tenant_id or "common",
        },
        "privacyUrl": s.privacy_url or "/privacy",
        "enable_keyframes": bool(s.enable_keyframes),
        "llmSummaryEnabled": s.llm_summary_configured(),
        "llmModel": s.active_llm_model() if s.llm_summary_configured() else "",
        "asrLanguages": list(QWEN_ASR_LANGUAGES),
        "defaultAsrLanguage": effective_recording_language(None, s),
    }


def _safe_script_json(payload: object) -> str:
    """Serialize JSON safely for inline <script> injection (prevents </script> XSS)."""
    raw = json.dumps(payload, ensure_ascii=False)
    return (
        raw.replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def render_ui() -> str:
    instance = _build_instance_info()
    default_locale = normalize_ui_locale(instance.get("defaultLocale"))
    payload = {
        "failureReasons": localized_failure_reasons(default_locale),
        "instance": instance,
    }
    return (
        UI_HTML.replace("__DEFAULT_LOCALE__", default_locale)
        .replace("__TEXT_DIR__", text_dir(default_locale))
        .replace("__BOOT_PAYLOAD_JSON__", _safe_script_json(payload))
        .replace("__FAVICON_DATA_URI__", FAVICON_DATA_URI)
        .replace("__ASSET_VERSION__", _asset_version())
    )


def _priv_esc(lang: str, key: str, **kwargs) -> str:
    """Translate a privacy string, HTML-escape its template, then interpolate safe HTML slots."""
    raw = t(lang, f"privacy.{key}")
    escaped = html.escape(raw)
    if kwargs:
        return escaped.format(**kwargs)
    return escaped


def render_privacy(lang: str | None = None, *, accept_language: str | None = None) -> str:
    try:
        s = get_settings()
        assistant_name = s.assistant_name or "mAIstack meet"
        audio_hours = s.audio_retention_hours
        transcript_days = s.transcript_retention_days
        enable_keyframes = bool(s.enable_keyframes)
        openai_configured = s.openai_chat_configured()
        llm_summary_on = bool(s.enable_llm_summary)
        query_expansion_on = s.rag_query_expansion_configured()
        raw_asr_backend = (s.asr_backend or "").strip().lower()
        default_locale = normalize_ui_locale(s.default_locale)
    except Exception:
        assistant_name = "mAIstack meet"
        audio_hours = 24
        transcript_days = 30
        enable_keyframes = True
        openai_configured = False
        llm_summary_on = False
        query_expansion_on = False
        raw_asr_backend = ""
        default_locale = "de"

    if lang and str(lang).strip():
        loc = normalize_ui_locale(lang, default=default_locale)
    elif accept_language:
        loc = parse_accept_language(accept_language, default=default_locale)
    else:
        loc = default_locale

    if raw_asr_backend == "parakeet":
        asr_model = " (Parakeet TDT v3 ONNX)"
        asr_local = _priv_esc(loc, "asr_local_parakeet")
    elif raw_asr_backend == "qwen3":
        asr_model = " (Qwen3-ASR)"
        asr_local = _priv_esc(loc, "asr_local_qwen3")
    else:
        asr_model = ""
        asr_local = _priv_esc(loc, "asr_local_generic")

    external_summary_on = bool(openai_configured and llm_summary_on)
    if not external_summary_on and not query_expansion_on:
        ai_pill = _priv_esc(loc, "ai_pill_local")
        ai_card_title = _priv_esc(loc, "ai_card_title_local")
        ai_card_body = _priv_esc(
            loc,
            "ai_card_body_local",
            asr_model=html.escape(asr_model),
            asr_local=asr_local,
        )
    elif not external_summary_on:
        ai_pill = _priv_esc(loc, "ai_pill_query")
        ai_card_title = _priv_esc(loc, "ai_card_title_query")
        ai_card_body = _priv_esc(loc, "ai_card_body_query", asr_model=html.escape(asr_model))
    else:
        ai_pill = _priv_esc(loc, "ai_pill_external")
        ai_card_title = _priv_esc(loc, "ai_card_title_external")
        ext_key = (
            "ai_card_body_external_with_query" if query_expansion_on else "ai_card_body_external"
        )
        ai_card_body = _priv_esc(loc, ext_key, asr_model=html.escape(asr_model))

    escaped_name = html.escape(assistant_name)
    assistant_strong = f"<strong>{escaped_name}</strong>"
    audio_hours_strong = f"<strong>{_priv_esc(loc, 'audio_hours_unit', hours=audio_hours)}</strong>"
    transcript_days_strong = (
        f"<strong>{_priv_esc(loc, 'transcript_days_unit', days=transcript_days)}</strong>"
    )

    if enable_keyframes:
        video_title = _priv_esc(loc, "video_title_keyframes")
        video_body = _priv_esc(loc, "video_body_keyframes")
        retention_label = _priv_esc(loc, "retention_keyframes_label")
        retention_body = _priv_esc(
            loc, "retention_keyframes_body", transcript_days_strong=transcript_days_strong
        )
        optout_effect = _priv_esc(loc, "optout_effect_keyframes", assistant_name=escaped_name)
    else:
        video_title = _priv_esc(loc, "video_title_no_keyframes")
        video_body = _priv_esc(loc, "video_body_no_keyframes")
        retention_label = _priv_esc(loc, "retention_no_keyframes_label")
        retention_body = _priv_esc(
            loc, "retention_no_keyframes_body", transcript_days_strong=transcript_days_strong
        )
        optout_effect = _priv_esc(loc, "optout_effect_no_keyframes", assistant_name=escaped_name)

    quote_open, quote_close = ("„", "“") if loc == "de" else ('"', '"')
    kbd_no = f'<kbd class="priv-kbd">{quote_open}no{quote_close}</kbd>'
    kbd_opt_out = f'<kbd class="priv-kbd">{quote_open}opt out{quote_close}</kbd>'
    kbd_pause = f'<kbd class="priv-kbd">{quote_open}#pause{quote_close}</kbd>'
    kbd_resume = f'<kbd class="priv-kbd">{quote_open}#resume{quote_close}</kbd>'
    kbd_weiter = f'<kbd class="priv-kbd">{quote_open}#weiter{quote_close}</kbd>'
    ui_link = f'<a href="/ui">{_priv_esc(loc, "ui_link_text")}</a>'

    lang_options = "\n          ".join(
        f'<option value="{code}"{" selected" if code == loc else ""}>'
        f"{html.escape(UI_LOCALE_NATIVE_NAMES[code])}</option>"
        for code in UI_LOCALES
    )
    dir_attr = text_dir(loc)
    page_title = _priv_esc(loc, "page_title", assistant_name=escaped_name)
    lang_label = _priv_esc(loc, "language_label")
    open_ui_btn = _priv_esc(loc, "open_ui_btn")
    hero_title = _priv_esc(loc, "hero_title", assistant_name=escaped_name)
    hero_subtitle = _priv_esc(loc, "hero_subtitle")
    sec1_heading = _priv_esc(loc, "sec1_heading", assistant_name=escaped_name)
    sec1_body = _priv_esc(loc, "sec1_body", assistant_name_strong=assistant_strong)
    sec2_heading = _priv_esc(loc, "sec2_heading")
    access_label = _priv_esc(loc, "access_label")
    access_body = _priv_esc(loc, "access_body")
    email_label = _priv_esc(loc, "email_label")
    email_body = _priv_esc(loc, "email_body")
    raw_audio_label = _priv_esc(loc, "raw_audio_label")
    raw_audio_body = _priv_esc(loc, "raw_audio_body", audio_hours_strong=audio_hours_strong)
    sec3_heading = _priv_esc(loc, "sec3_heading")
    optout_label = _priv_esc(loc, "optout_label")
    optout_intro = _priv_esc(loc, "optout_intro", kbd_no=kbd_no, kbd_opt_out=kbd_opt_out)
    pause_label = _priv_esc(loc, "pause_label")
    pause_body = _priv_esc(
        loc,
        "pause_body",
        kbd_pause=kbd_pause,
        kbd_resume=kbd_resume,
        kbd_weiter=kbd_weiter,
    )
    stop_label = _priv_esc(loc, "stop_label")
    stop_body = _priv_esc(
        loc,
        "stop_body",
        assistant_name_strong=assistant_strong,
        ui_link=ui_link,
    )

    return f"""<!DOCTYPE html>
<html lang="{loc}" dir="{dir_attr}" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{page_title}</title>
  <link rel="icon" type="image/svg+xml" href="{FAVICON_DATA_URI}">
{_PRIVACY_STYLE_BLOCK}
</head>
<body>
  <nav class="priv-topbar" aria-label="Meet">
    <div class="priv-topbar-inner">
      <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
        <a href="/ui" class="priv-brand">{_BRAND_MARK_SVG}<span>mAIstack meet</span></a>
        <span class="priv-pill">{ai_pill}</span>
      </div>
      <div style="display: flex; align-items: center; gap: 8px;">
        <select
          class="priv-lang-select"
          aria-label="{lang_label}"
          onchange="if(this.value)location.href='/privacy?lang='+encodeURIComponent(this.value);"
        >
          {lang_options}
        </select>
        <a href="/ui" class="priv-btn">{open_ui_btn}</a>
      </div>
    </div>
  </nav>

  <main class="priv-container">
    <header class="priv-hero">
      <h1 class="priv-title">{hero_title}</h1>
      <p class="priv-subtitle">{hero_subtitle}</p>
    </header>

    <section class="priv-section">
      <h2>{sec1_heading}</h2>
      <p>{sec1_body}</p>
    </section>

    <section class="priv-grid">
      <div class="priv-card-sm">
        <h3>{ai_card_title}</h3>
        <p>{ai_card_body}</p>
      </div>
      <div class="priv-card-sm">
        <h3>{video_title}</h3>
        <p>{video_body}</p>
      </div>
    </section>

    <section class="priv-section">
      <h2>{sec2_heading}</h2>
      <ul class="priv-list">
        <li><strong>{access_label}</strong> {access_body}</li>
        <li><strong>{email_label}</strong> {email_body}</li>
        <li><strong>{raw_audio_label}</strong> {raw_audio_body}</li>
        <li><strong>{retention_label}</strong> {retention_body}</li>
      </ul>
    </section>

    <section class="priv-callout">
      <h2>{sec3_heading}</h2>
      <p>
        <strong>{optout_label}</strong> {optout_intro} {optout_effect}<br><br>
        <strong>{pause_label}</strong> {pause_body}<br><br>
        <strong>{stop_label}</strong> {stop_body}
      </p>
    </section>
  </main>
</body>
</html>
"""
