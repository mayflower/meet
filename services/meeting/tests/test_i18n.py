from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from sqlalchemy.orm import Session
from test_mail import finished_capture
from test_recordings import API

from wortlaut.i18n import FAILURE_REASON_KEYS, load_catalog, localized_failure_reasons, text_dir
from wortlaut.languages import (
    ASR_LANGUAGE_TO_UI_LOCALE,
    RTL_LOCALES,
    UI_LOCALE_BCP47,
    UI_LOCALE_NATIVE_NAMES,
    UI_LOCALE_TO_ASR_LANGUAGE,
    UI_LOCALES,
    is_rtl_locale,
    normalize_ui_locale,
    parse_accept_language,
    ui_locale_to_asr_language,
)
from wortlaut.mail import build_recipient_message, render_recording_payload
from wortlaut.mcp_oauth import _render_consent_html, _render_provider_chooser_html
from wortlaut.models import DeliveryRecipient, Recording
from wortlaut.oidc import OidcProviderConfig
from wortlaut.routes.attempts import build_chat_intro
from wortlaut.settings import Settings, get_settings
from wortlaut.templates import BUILTIN_TEMPLATE_SLUGS, get_builtin_template

PLACEHOLDER_RE = re.compile(r"\{([a-zA-Z0-9_]+)\}")


def _flatten_leaves(obj: object, prefix: str = "") -> dict[str, str]:
    out: dict[str, str] = {}
    if isinstance(obj, dict):
        for k, v in obj.items():
            key = f"{prefix}.{k}" if prefix else str(k)
            out.update(_flatten_leaves(v, key))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            out.update(_flatten_leaves(item, f"{prefix}[{idx}]"))
    else:
        out[prefix] = str(obj)
    return out


def test_registry_covers_all_30_qwen3_asr_languages():
    assert len(UI_LOCALES) == 30
    assert len(set(UI_LOCALES)) == 30
    assert set(UI_LOCALE_TO_ASR_LANGUAGE.keys()) == set(UI_LOCALES)
    assert set(ASR_LANGUAGE_TO_UI_LOCALE.values()) == set(UI_LOCALES)
    assert set(UI_LOCALE_BCP47.keys()) == set(UI_LOCALES)
    assert set(UI_LOCALE_NATIVE_NAMES.keys()) == set(UI_LOCALES)
    assert RTL_LOCALES == frozenset({"ar", "fa"})
    for code in UI_LOCALES:
        assert is_rtl_locale(code) is (code in {"ar", "fa"})
        assert text_dir(code) == ("rtl" if code in {"ar", "fa"} else "ltr")
        assert ui_locale_to_asr_language(code) == UI_LOCALE_TO_ASR_LANGUAGE[code]


def test_locale_normalization_and_accept_language():
    assert normalize_ui_locale("ja-JP") == "ja"
    assert normalize_ui_locale("zh-HK") == "yue"
    assert normalize_ui_locale("zh-CN") == "zh"
    assert normalize_ui_locale("tl-PH") == "fil"
    assert normalize_ui_locale("fa-IR") == "fa"
    assert normalize_ui_locale("ar_SA") == "ar"
    assert normalize_ui_locale("unknown-xx", default="en") == "en"
    assert parse_accept_language("fr-FR,fr;q=0.9,en;q=0.8", default="de") == "fr"
    assert parse_accept_language("xx-YY,ja-JP;q=0.7,de;q=0.5", default="de") == "ja"
    assert parse_accept_language("ar-EG,ar;q=0.9", default="de") == "ar"
    assert parse_accept_language(None, default="es") == "es"


def test_settings_default_locale_accepts_all_30_and_rejects_invalid():
    for code in UI_LOCALES:
        s = Settings(default_locale=code)
        assert s.default_locale == code
    assert Settings(default_locale="zh-HK").default_locale == "yue"
    assert Settings(default_locale="ja-JP").default_locale == "ja"
    with pytest.raises(ValidationError):
        Settings(default_locale="xx-invalid")


def test_all_30_backend_catalogs_have_100_percent_key_and_placeholder_parity():
    base_leaves = _flatten_leaves(load_catalog("en"))
    assert len(base_leaves) >= 180
    for code in UI_LOCALES:
        cat = load_catalog(code)
        leaves = _flatten_leaves(cat)
        assert set(leaves.keys()) == set(base_leaves.keys()), f"Key mismatch in {code}"
        for k, en_val in base_leaves.items():
            val = leaves[k]
            if en_val.strip():
                assert val.strip(), f"Empty value in {code}:{k}"
            if k == "privacy.ai_card_body_local":
                assert set(PLACEHOLDER_RE.findall(val)).issubset({"asr_model", "asr_local"}), (
                    f"Unexpected placeholder in {code}:{k}"
                )
            elif k == "privacy.pause_body":
                phs = set(PLACEHOLDER_RE.findall(val))
                assert {"kbd_pause", "kbd_resume"}.issubset(phs) and phs.issubset(
                    {"kbd_pause", "kbd_resume", "kbd_weiter"}
                ), f"Unexpected placeholder in {code}:{k}: {phs}"
            else:
                assert set(PLACEHOLDER_RE.findall(val)) == set(PLACEHOLDER_RE.findall(en_val)), (
                    f"Placeholder mismatch in {code}:{k}"
                )
        reasons = localized_failure_reasons(code)
        assert set(reasons.keys()) == set(FAILURE_REASON_KEYS)
        assert all(v.strip() for v in reasons.values())


def test_chat_intro_under_500_chars_and_includes_commands_across_all_30_locales():
    for code in UI_LOCALES:
        for enable_keyframes in (True, False):
            cfg = SimpleNamespace(
                enable_chat_intro=True,
                enable_keyframes=enable_keyframes,
                default_locale=code,
                privacy_url="https://wortlaut.example.org/privacy",
                public_base_url="https://wortlaut.example.org",
            )
            msg = build_chat_intro("wortlaut", "Alex Rivera", None, cfg)
            assert msg is not None
            assert len(msg) < 500, f"chat_intro too long ({len(msg)}) for {code}"
            assert "no" in msg
            assert "opt out" in msg
            assert "#pause" in msg
            assert "#resume" in msg
            if code != "de":
                assert f"?lang={code}" in msg


def test_privacy_page_renders_all_30_locales_rtl_and_accept_language(client):
    for code in UI_LOCALES:
        res = client.get(f"/privacy?lang={code}")
        assert res.status_code == 200
        body = res.text
        expected_dir = "rtl" if code in RTL_LOCALES else "ltr"
        assert f'<html lang="{code}" dir="{expected_dir}"' in body
        assert f'value="{code}" selected' in body

    res_accept = client.get("/privacy", headers={"Accept-Language": "ar-SA,ar;q=0.9,en;q=0.5"})
    assert res_accept.status_code == 200
    assert '<html lang="ar" dir="rtl"' in res_accept.text

    res_ja = client.get("/privacy", headers={"Accept-Language": "ja-JP,ja;q=0.9"})
    assert res_ja.status_code == 200
    assert '<html lang="ja" dir="ltr"' in res_ja.text


def test_oauth_consent_and_chooser_localize_including_rtl():
    auth_row = SimpleNamespace(
        id=uuid.uuid4(),
        csrf_token="csrf-test-token",
        redirect_uri="http://127.0.0.1:43210/callback",
        user_name="Nadia Al-Mansoor",
        user_email="nadia@example.org",
        requested_scopes=["mcp:read", "mcp:write"],
    )
    client_row = SimpleNamespace(client_name="Claude Desktop")

    ar_html = _render_consent_html(
        auth_row=auth_row,
        client=client_row,
        require_local_token=False,
        lang="ar",
    )
    assert '<html lang="ar" dir="rtl"' in ar_html
    assert "Claude Desktop" in ar_html
    assert "Nadia Al-Mansoor" in ar_html

    ja_chooser = _render_provider_chooser_html(
        auth_row=auth_row,
        client=client_row,
        providers=[
            OidcProviderConfig(
                id="google",
                label="Google",
                issuer="https://accounts.google.com",
                client_id="cid",
            )
        ],
        lang="ja",
    )
    assert '<html lang="ja" dir="ltr"' in ja_chooser
    assert "Google" in ja_chooser


def test_summary_templates_endpoint_localizes_for_all_locales(client):
    for code in ("de", "en", "fr", "ja", "ar", "fa"):
        res = client.get(f"/v1/summary-templates?lang={code}", headers=API)
        assert res.status_code == 200
        data = res.json()
        builtin = [t for t in data["templates"] if t["is_builtin"]]
        expected = {}
        for slug in BUILTIN_TEMPLATE_SLUGS:
            tpl = get_builtin_template(slug, lang=code)
            assert tpl is not None
            expected[tpl.id] = tpl.name
        assert len(expected) == len(BUILTIN_TEMPLATE_SLUGS)
        assert {t["id"]: t["name"] for t in builtin} == expected


def test_mail_payload_localizes_html_and_plain_including_rtl(
    client, database, storage, monkeypatch
):
    rec_id = finished_capture(client, database, add_transcript=True)
    with Session(database) as s:
        row = s.get(Recording, rec_id)
        assert row is not None
        row.starts_at = datetime.now(UTC) - timedelta(minutes=20)
        row.ends_at = datetime.now(UTC) - timedelta(minutes=5)
        row.summary_json = {
            "summary": "Executive summary line.",
            "decisions": [{"text": "Ship 30-language UI.", "timestamp": "00:05"}],
            "topics": [
                {
                    "title": "i18n",
                    "details": "All 30 languages ready.",
                    "timestamp": "00:05",
                }
            ],
            "action_items": [{"task": "Run QA", "owner": "Alex", "due": "Friday"}],
        }
        s.commit()

    recipient_row = DeliveryRecipient(
        recording_id=rec_id,
        recipient_email="alex@example.org",
        recipient_class="internal",
        source="inviter",
        status="pending",
    )
    for code, expected_dir, expected_marker in (
        ("de", "ltr", "WORTPROTOKOLL"),
        ("en", "ltr", "TRANSCRIPT"),
        ("ja", "ltr", "文字起こし"),
        ("ar", "rtl", "النص الحرفي"),
    ):
        monkeypatch.setenv("WORTLAUT_DEFAULT_LOCALE", code)
        get_settings.cache_clear()
        with Session(database) as s:
            row = s.get(Recording, rec_id)
            assert row is not None
            payload = render_recording_payload(s, row)
            msg, _tier = build_recipient_message(payload, row, recipient_row)
        plain_part = msg.get_body(preferencelist=("plain",))
        html_part = msg.get_body(preferencelist=("html",))
        assert plain_part is not None and html_part is not None
        plain_body = plain_part.get_content()
        html_body = html_part.get_content()
        assert f"<html lang='{code}' dir='{expected_dir}'>" in html_body
        assert expected_marker in plain_body
        if expected_dir == "rtl":
            assert "<body dir='rtl'" in html_body
            assert "align='left'" in html_body
        else:
            assert "<body dir='ltr'" in html_body
            assert "align='right'" in html_body
    get_settings.cache_clear()
