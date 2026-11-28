# wortlaut.cloud — Static Product & Open-Source Website

## Overview

This directory contains the static, bilingual (**English / German**) product and open-source marketing website for **`wortlaut.cloud`** (deployed directly via GitHub Pages with no build step). It mirrors the Astryx Stone design tokens (`@astryxdesign/theme-stone`) and showcases interactive client-side previews of the `wortlaut` workspace, Hybrid RAG MCP search, `1280×720` Horizon video tile, calendar recording toggle, and self-hosting quickstarts.

## Interface

No subdirectories exist under `site/`. All runtime behavior is encapsulated in a `"use strict"` IIFE in [`app.js`](app.js) with zero global `window` exports, bound to DOM selectors, element IDs, and URL query parameters declared in [`index.html`](index.html):

- `[index.html:html]` — Static HTML5 entry point (`lang="en"`, `data-theme="dark"`) loading `./styles.css`, `./favicon.svg`, Google Fonts stylesheets, and `./app.js`.
- `[app.js:DOMContentLoaded]` — Page bootstrap initializing theme, language, feature tabs, RAG demo, Horizon tile preview, calendar toggle, speaker filter/citations, quickstart code tabs, and copy buttons.
- `[app.js:I18N]`, `[app.js:detectInitialLang]`, `[app.js:applyLang]`, `[app.js:initLanguageSwitcher]` — Bilingual (`en` / `de`) copy dictionary and switcher driven by `?lang=de|en`, `.lang-btn[data-lang]`, `[data-i18n]`, and `[data-i18n-html]`.
- `[app.js:detectInitialTheme]`, `[app.js:applyTheme]`, `[app.js:updateThemeButtonLabel]`, `[app.js:initThemeSwitcher]` — Dark/light theme controller driven by `?theme=dark|light`, `#theme-toggle`, `#theme-toggle-label`, `#theme-icon-sun`, `#theme-icon-moon`, and `<html data-theme>`.
- `[app.js:initFeatureTabs]` — Feature tab switcher binding `.feature-tab-btn[data-tab]` to `.feature-panel[data-panel]` with `aria-selected` updates and wrapping `ArrowLeft` / `ArrowRight` keyboard navigation.
- `[app.js:RAG_DEMO]`, `[app.js:renderRagResults]`, `[app.js:initRagDemo]` — Interactive Hybrid RAG demo keyed by `[data-rag-query]` (`helm`, `otr`, `slides`) rendering localized result rows into `#rag-results-list`.
- `[app.js:syncHorizonStatus]`, `[app.js:initHorizonDemo]` — Interactive `1280×720` Horizon video tile toggle binding `#ht-btn-live`, `#ht-btn-pause`, `#horizon-tile-preview`, and `#ht-status-text`.
- `[app.js:initCalendarToggle]` — Interactive per-event recording toggle on `#demo-external-toggle` switching `.off`, `aria-pressed`, and localized `toggle_on` / `toggle_off` copy.
- `[app.js:initSpeakerFilterAndCitations]` — Transcript speaker filter (`[data-speaker-filter]` -> `[data-speaker-turn]`) and `[HH:MM:SS]` citation jump (`[data-cite-turn]` -> `.wl-turn-row` / `.wl-citation-chip`).
- `[app.js:initCodeTabs]`, `[app.js:initCopyButtons]` — Self-hosting quickstart tab switcher (`.code-tab[data-ctab]` -> `.code-pane[data-cpane]`) and clipboard copy button (`[data-copy]`).

## Invariants

- `[app.js:DOMContentLoaded]` — `initThemeSwitcher()` must run before `initLanguageSwitcher()` so `<html data-theme>` is resolved before `applyLang()` updates the localized theme toggle label via `updateThemeButtonLabel()`.
- `[app.js:detectInitialLang]`, `[app.js:applyLang]` — Language resolution precedence is `?lang=de|en` > `localStorage["wortlaut_site_lang"]` > `navigator.language` (`de*`) > `"en"`, and any value other than `"de"` resolves to `"en"`.
- `[app.js:detectInitialTheme]`, `[app.js:applyTheme]` — Theme resolution precedence is `?theme=dark|light` > `localStorage["wortlaut_site_theme"]` > `"dark"`, and any value other than `"light"` resolves to `"dark"`.
- `[app.js:I18N]`, `[index.html:data-i18n]` — Every `[data-i18n]` and `[data-i18n-html]` key in `index.html` must exist in both `I18N.en` and `I18N.de`; `[data-i18n-html]` assigns `innerHTML` and must only reference trusted static dictionary entries (`hero_title_html`, `hero_meta_html`).
- `[app.js:RAG_DEMO]`, `[app.js:renderRagResults]` — `RAG_DEMO` must keep matching query keys (`helm`, `otr`, `slides`) in both `en` and `de`; dynamic result nodes are constructed via `document.createElement` and `textContent` (no `innerHTML`).
- `[app.js:initSpeakerFilterAndCitations]` — Clicking a `[data-cite-turn]` citation chip always resets the speaker filter via `applyFilter("all")` before toggling `.wl-turn-cited` and calling `scrollIntoView`, ensuring a filtered-out turn becomes visible.
- `[app.js:detectInitialLang]`, `[app.js:initCopyButtons]` — All `localStorage` reads/writes are guarded with `try / catch`, and `navigator.clipboard?.writeText(...)` suppresses rejections so restricted or non-HTTPS previews never throw.
- `[index.html:script]`, `[../.github/workflows/pages.yml:deploy]` — Zero build step: `site/` is served and deployed directly as static assets using relative paths (`./styles.css`, `./app.js`, `./favicon.svg`).

## Side Effects

- `[app.js:applyLang]`, `[app.js:applyTheme]` — Writes user preferences to browser `localStorage` under `"wortlaut_site_lang"` and `"wortlaut_site_theme"`.
- `[app.js:applyLang]`, `[app.js:applyTheme]`, `[app.js:renderRagResults]`, `[app.js:syncHorizonStatus]`, `[app.js:initSpeakerFilterAndCitations]` — Mutates DOM attributes (`lang`, `data-theme`, `aria-pressed`, `aria-selected`, CSS classes, inline `display` styles), `document.title`, `meta[name="description"]`, and viewport scroll position (`scrollIntoView`).
- `[app.js:initCopyButtons]` — Writes trimmed `.code-pane.active` text to the system clipboard via `navigator.clipboard.writeText` and schedules a `1600ms` `setTimeout` to restore button text.
- `[index.html:head]` — Issues external requests to Google Fonts (`fonts.googleapis.com` / `fonts.gstatic.com`) on page load and references Open Graph / Twitter preview imagery at `raw.githubusercontent.com`; makes no backend API requests (`fetch` / `XMLHttpRequest`).
- `[../.github/workflows/pages.yml:deploy]` — Pushes touching `site/**` on `main` (or manual `workflow_dispatch`) publish `./site` directly to GitHub Pages.

## Verification

- Run static syntax check: `node --check site/app.js`
- Run local preview server and manually verify `?lang=en`, `?lang=de`, `?theme=dark`, `?theme=light`, and interactive widgets:
  ```bash
  python3 -m http.server 8080 --directory site
  # -> http://127.0.0.1:8080/?lang=en (English, Dark Stone default)
  # -> http://127.0.0.1:8080/?lang=de (Deutsch, Dark Stone default)
  # -> http://127.0.0.1:8080/?lang=de&theme=light (Deutsch, Light Stone)
  ```
- Run repository verification: `make qa` / `make test-local`

## Design System

Aligned 1:1 with **`@astryxdesign/theme-stone`**, **`worker/src/ui/styles.css`**, and **`DESIGN.md` ("The Quiet Acoustic Ledger")**:
- Exact Astryx Stone Dark (`#101018` / `#1b1b21` / `#f0f0f9`, default matching the Web-UI) and Light (`#f0f0f7` / `#ffffff` / `#25252a`) tokens with a live `Dunkel / Hell` (`Dark / Light`) header switch (`?theme=dark|light`, persisted in `localStorage`).
- Exact Astryx Stone typography (`Montserrat` headings, `Figtree` body, `JetBrains Mono` code & timestamps) and tinted Astryx Provider Tokens (`Google Meet`, `Microsoft Teams`, `Webex`, `Zoom`).
- Flat hairline-divided sections (`1px solid`), zero nested card-in-card wrappers, zero uppercase eyebrow kickers, and zero rainbow speaker stripes.
- **State-Only Chroma**: Acoustic Emerald (`#059669` / `#10b981`) for active capture, focus, and verified states; Off-the-Record Amber (`#d97706` / `#fbbf24`) exclusively for `#pause` Off-the-Record state.

## Files

- [`index.html`](index.html) – Landing page with 5 sections reflecting **`wortlaut` 0.2.0**:
  1. **Hero (`#top`)** – Interactive Astryx Stone workspace showcase with `Meetings / Calendar / Glossary / MCP / System` sidebar, structured protocol & Decisions with clickable `[HH:MM:SS]` transcript citations, verified screen-share keyframes, interactive speaker filter chips, inline Off-the-Record `#pause` marker, and 24h verification snippets across Google Meet, Microsoft Teams, Cisco Webex, and Zoom.
  2. **How It Works (`#how-it-works`)** – 3-step editorial workflow from OAuth2 calendar sync / on-demand dispatch through the `1280×720` Horizon live video tile to structured protocols, writeback, `Wortlaut.Cloud Robot` mail, and Hybrid RAG MCP indexing.
  3. **Interactive Features (`#features`)** – 5 tabs:
     - **Hybrid RAG & MCP (`/mcp`)** with interactive `search_protocols()` demo (local CPU INT8 ONNX `multilingual-e5-small-int8` + PostgreSQL FTS RRF, 8 OAuth 2.1 tools, native `get_keyframe` PNGs).
     - **Horizon Video Tile & `#pause`** with interactive `16:9` preview toggling between **Recording Active (Emerald)** and **Off the Record `#pause` (Amber)**.
     - **Protocols & Screen-Share Slides** (local Ollama or OpenAI-compatible API with live `/privacy` disclosure, fail-closed camera exclusion, `.md`/`.txt`/`.vtt`/`.json` exports).
     - **Calendar & Writeback** with interactive per-event recording toggle.
     - **Pre-Mix Audio & 30 Languages** (Qwen3-ASR 1.7B, zero voiceprints, domain glossary, 24h verification snippets).
  4. **Privacy & Comparison (`#privacy`)** – Architectural privacy guarantees and side-by-side comparison against typical Cloud SaaS meeting bots.
  5. **Self-Hosting & Quickstart (`#self-hosting`)** – Dark Acoustic Ledger quickstart for Docker Compose (+ GPU overlay), OCI Helm Chart `0.2.0` (`1Gi/4Gi` meeting memory, `bundled.enabled=true`), and MCP client configuration (`claude mcp add` / JSON), plus the v0.2.0 stack overview (Python 3.14, PostgreSQL 17.12, RustFS S3, local ONNX RAG).
- [`styles.css`](styles.css) – Light & Dark Warm Stone tokens, flat hairline layout, interactive Horizon tile styling, and responsive rules.
- [`app.js`](app.js) – Bilingual dictionary (`EN` / `DE`, `?lang=en|de`), Light/Dark theme persistence (`?theme=light|dark`), interactive citation jump, speaker filter, RAG demo, Horizon tile toggle, calendar toggle, tabs, and copy buttons.
- [`favicon.svg`](favicon.svg) – `wortlaut` waveform mark.

## Deployment (`pages.yml`)

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) automatically publishes `site/` to GitHub Pages whenever changes on `site/**` land on `main` (or via manual `workflow_dispatch`).
