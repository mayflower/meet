# mAIstack meet — Static Product & Open-Source Website

Static, bilingual (**English / German**) product website for **mAIstack meet** (`mayflower.github.io/meet`), deployed directly to GitHub Pages via [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) with no build step.

## Files

- [`index.html`](index.html) – Landing page aligned with **`@astryxdesign/theme-stone`** and **`DESIGN.md`** (`?lang=en|de`, `?theme=dark|light`):
  - **Hero (`#top`)** – Interactive Astryx Stone workspace showcase with decisions, `[HH:MM:SS]` citations, verified keyframes, speaker filters, and `#pause` markers.
  - **How It Works (`#how-it-works`)** – Calendar OAuth2 sync, `1280×720` Horizon live video tile, and structured protocols with Hybrid RAG MCP indexing.
  - **Interactive Features (`#features`)** – Hybrid RAG & MCP (`snowflake-arctic-embed-m-v2.0` 256d MRL ONNX + PostgreSQL FTS RRF, 11 OAuth 2.1 tools), Horizon Tile & `#pause`, Protocols & Slides, Calendar & Writeback, and Pre-Mix Audio & 30 Languages.
  - **Privacy & Comparison (`#privacy`)** – Privacy guarantees and self-hosted vs. SaaS comparison.
  - **Self-Hosting & Quickstart (`#self-hosting`)** – Docker Compose, OCI Helm Chart, and MCP client quickstarts.
- [`styles.css`](styles.css) – Light & Dark Stone tokens, flat hairline layout, and responsive rules.
- [`app.js`](app.js) – Bilingual dictionary (`en` / `de`), theme persistence, and interactive preview controls.
- [`favicon.svg`](favicon.svg) – mAIstack meet waveform mark.

## Local Preview & Verification

```sh
node --check site/app.js
python3 -m http.server 8080 --directory site
```
