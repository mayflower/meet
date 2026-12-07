<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/meet-logo-horizontal-on-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/meet-logo-horizontal-on-light.svg" />
  <img alt="mAIstack meet" src="docs/assets/brand/meet-logo-horizontal-on-light.svg" height="56" />
</picture>

# mAIstack meet

[![Checks](https://github.com/mayflower/meet/actions/workflows/checks.yml/badge.svg)](https://github.com/mayflower/meet/actions/workflows/checks.yml)
[![Security](https://github.com/mayflower/meet/actions/workflows/security.yml/badge.svg)](https://github.com/mayflower/meet/actions/workflows/security.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/mayflower/meet/badge)](https://scorecard.dev/viewer/?uri=github.com/mayflower/meet)
[![Container Images](https://github.com/mayflower/meet/actions/workflows/release.yml/badge.svg)](https://github.com/mayflower/meet/pkgs/container/meet-meeting)
[![Latest Release](https://img.shields.io/github/v/release/mayflower/meet)](https://github.com/mayflower/meet/releases)
[![Website](https://img.shields.io/badge/Website-mayflower.github.io/meet-205EA5)](https://mayflower.github.io/meet/)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

**[English](README.md) · Deutsch** | **Website:** [mayflower.github.io/meet](https://mayflower.github.io/meet/) · **Docker-Quickstart:** [`docker-compose.yml`](docker-compose.yml) · **Helm Chart:** [`charts/meet`](charts/meet/README.md) · **Konfiguration:** [`docs/configuration.md`](docs/configuration.md) · **Compliance (DSGVO / AI Act):** [`docs/compliance/`](docs/compliance/README.de.md) · **Betrieb:** [`docs/operations.md`](docs/operations.md) · **Threat Model:** [`docs/security-threat-model.md`](docs/security-threat-model.md) · **Changelog:** [`CHANGELOG.md`](CHANGELOG.md) · **Security:** [`SECURITY.md`](SECURITY.md)

**Sprechergenaue Wortprotokolle für Google Meet, Microsoft Teams, Cisco Webex und Zoom — zu 100 % selbstgehostet auf Ihrer eigenen Infrastruktur.**

**mAIstack meet** nimmt als transparenter Browser-Teilnehmer an Online-Besprechungen teil, zeichnet jeden Sprecher auf seiner eigenen WebRTC-Tonspur **vor dem Abmischen** auf und erstellt lokal (ohne externe Cloud-Sprachdienste) ein durchsuchbares Wortprotokoll inklusive automatischer Verlinkung im Kalendereintrag, Markdown-Export und E-Mail-Versand.

![mAIstack meet Wortprotokoll-Ansicht mit Sprecheranteilen, lokaler KI-Zusammenfassung und Audio-Snippet-Prüfung](docs/assets/transcript-view.png)

---

## Warum mAIstack meet?

Kommerzielle Meeting-Bots (*Fireflies, Otter, Fathom, Read.ai*) leiten Gesprächsinhalte in Dritt-Clouds weiter, legen biometrische Stimmprofile an und lassen Teilnehmenden nur die Wahl, entweder komplett aufgenommen zu werden oder das Meeting zu verlassen.

**mAIstack meet** löst dieses Dilemma für datenschutzbewusste Teams, Beratungen, Behörden und Engineering-Organisationen:

| Was Teams im Alltag brauchen | Wie mAIstack meet es löst |
| :--- | :--- |
| **Kein Datenabfluss in Dritt-Clouds** | Spracherkennung (**Qwen3-ASR 1.7B** mit 30 Sprachen auf GPU oder **Parakeet TDT 0.6B v3 ONNX** mit 25 europäischen Sprachen schnell auf CPU & GPU) und optionale Zusammenfassungen (**Ollama**) laufen komplett auf eigener Hardware. |
| **Wer hat was gesagt – ohne Raten** | Statt eines gemischten Audiostroms mit fehleranfälliger Stimm-Diarisierung greift mAIstack meet die getrennten WebRTC-Empfangsspuren (`RTCRtpReceiver`) jedes Teilnehmers vor dem Konferenz-Mix ab. |
| **Individueller Opt-out mitten im Call** | Wer nicht protokolliert werden möchte, schreibt im Meeting-Chat einfach **`no`** oder **`opt out`**. Das Gespräch läuft für alle anderen weiter – die Aussagen dieser Person werden sofort verworfen und rückstandslos gelöscht. |
| **Protokoll direkt dort, wo man sucht** | Nach dem Gespräch trägt mAIstack meet den schreibgeschützten Protokoll-Link automatisch in den **Google-Calendar-** oder **Outlook/M365-Termin** ein, verschickt das Ergebnis per E-Mail und stellt `.md`, `.txt`, `.vtt` und `.json` bereit. |
| **Sekundengenaue Prüfbarkeit** | Jedes Zitat besitzt einen klickbaren Zeitstempel. Innerhalb der 24-stündigen Audio-Aufbewahrungsfrist lässt sich jeder Satz direkt im Browser mit dem Original-Ton gegenhören, bevor das Roh-Audio automatisch gelöscht wird. |
| **Folien-Keyframes nur bei Bildschirmfreigabe (niemals Kameravideo)** | Erfasst statische PNG-Standbilder (`<= 1280 × 720`) ausschließlich von nachgewiesenen Bildschirmfreigabe-Spuren (`MEET_ENABLE_KEYFRAMES=true`) – Kamerabilder von Teilnehmenden werden strikt fail-closed verworfen. Folien erscheinen chronologisch im Protokoll und über MCP ganz ohne Videoüberwachung. |

---

## So funktioniert mAIstack meet im Alltag

### 1. Besprechung aufzeichnen (3 Wege)

* **Automatisch über den Kalender (Google Calendar & Microsoft 365):**
  Verbinden Sie Ihren Kalender einmalig per OAuth2 in der Web-UI (`/ui#view=calendar`). Eigene Termine mit bestätigten Gästen werden automatisch protokolliert; externe Termine lassen sich per **1-Klick-Schalter** zu- oder abschalten.
* **Sofort im Browser (Ad-hoc):**
  Fügen Sie einen beliebigen **Google Meet-**, **Microsoft Teams-**, **Cisco Webex-** oder **Zoom-Link** auf der Startseite ein – mAIstack meet tritt innerhalb weniger Sekunden bei.
* **Per E-Mail-Einladung (`.ics`):**
  Laden Sie die Bot-Adresse einfach wie einen normalen Teilnehmer zum Kalendereintrag ein oder laden Sie eine `.ics`-Datei hoch.

![mAIstack meet Kalender-Synchronisation für Google Calendar und Microsoft 365](docs/assets/calendar-view.png)

### 2. Transparente Teilnahme, On-Screen-Anleitung & Live-Steuerung im Chat

* Beim Beitritt erscheint mAIstack meet klar erkennbar mit dem Namen der einladenden Person – z. B. **`meet (Elena Rostova)`** –, zeigt alle verfügbaren **Chat-Befehle direkt auf seiner Live-Videokachel (`1280×720`)** ([video-tile.ts](worker/runtime/video-tile.ts)) und postet im Meeting-Chat einen kurzen Hinweis (`DE` oder `EN`) samt Link zur [Datenschutz-Information (`/privacy`)](services/meeting/src/meet/ui.py) (inklusive explizitem Hinweis bei `MEET_ENABLE_KEYFRAMES=true`, dass niemals Kameravideos aufgezeichnet werden, sondern lediglich statische Standbilder aktiver Bildschirmfreigaben; siehe [`./docs/configuration.md`](./docs/configuration.md)).
* **Live-Chat-Opt-out:** Schreibt eine teilnehmende Person im Meeting-Chat `no`, `opt out`, `optout`, `stop` oder `widerspruch`, werden Tonspur und Folien-Erfassung dieser Person sofort gestoppt und bereits transkribierte Sätze sowie gespeicherte Bildschirmfreigabe-Folien rückstandslos aus PostgreSQL und S3 gelöscht ([meet-page.ts](worker/src/meet-page.ts), [processing.py](services/meeting/src/meet/processing.py)).
* **Off-the-Record-Pause (`#pause` / `#resume` / `#weiter`):** Mit `#pause` (oder `/pause`, `!pause`, `#pausieren`, `#off-the-record`) im Konferenz-Chat wird die Audio-Erfassung sofort im Worker-RAM genullt, die Folien-Erfassung ausgesetzt und die Videokachel deutlich sichtbar auf **OFF THE RECORD — Aufnahme pausiert** umgeschaltet. `#resume` oder `#weiter` setzt die Aufnahme lückenlos fort ([capture.ts](worker/src/capture.ts), [meet-page.ts](worker/src/meet-page.ts)).
* **Live-Pegelanzeige („Ton wird aufgezeichnet“):** Eine Echtzeit-Wellenform auf der `16:9`-Videokachel und in der Web-UI signalisiert sofort sichtbar, sobald aktiv Ton aufgezeichnet wird.

### 3. Nachbereiten, Prüfen & Teilen

* **Direkt im Kalendereintrag verlinkt:** Sobald das Protokoll fertig ist, trägt mAIstack meet den Lese-Link (`meet-read-…`) automatisch in die Terminbeschreibung in Google Calendar bzw. Microsoft 365 ein ([calendar_oauth.py](services/meeting/src/meet/calendar_oauth.py)).
* **Zweisprachige Web-UI (`DE` / `EN`) & Editor:** Oberfläche jederzeit zwischen Deutsch und Englisch umschaltbar; Volltextsuche über alle Meetings, Umbenennen von Gast-Teilnehmern (`speaker_overrides`) und globale Korrektur von Fachbegriffen per Klick.
* **Exporte für jedes Werkzeug:** Kopieren Sie das Protokoll als **GitHub-Flavored Markdown (`.md`)** nach Confluence, Notion, GitLab oder Jira, laden Sie `.txt`, `.vtt` oder `.json` herunter oder teilen Sie einen schreibgeschützten **Lese-Link (`meet-read-…`)** ([exports.py](services/meeting/src/meet/exports.py)).

---

## Unterstützte Konferenzplattformen

Alle vier Plattformen laufen parallel in derselben mAIstack meet-Instanz:

| Plattform | Beitritt & Funktionsumfang |
| :--- | :--- |
| **Google Meet** | Beitritt als Gast oder mit hinterlegtem Google-Konto ([meet.ts](worker/runtime/meet.ts), [meet-page.ts](worker/src/meet-page.ts), [capture.ts](worker/src/capture.ts)); getrennte WebRTC-Einzelspuren, Teilnehmer-Zuordnung, `1280×720` (`16:9`)-Live-Videokachel ([video-tile.ts](worker/runtime/video-tile.ts)), Bildschirmfreigabe-Keyframes (`a=content:slides` + Screencast-DOM, Kameraspuren ausgeschlossen) und Live-Steuerung im Chat (`no`/`opt out`, `#pause`/`#resume`). |
| **Microsoft Teams** | Beitritt als Gast mit deutscher/englischer Steuerung ([teams-browser.ts](worker/runtime/teams-browser.ts)); getrennte WebRTC-Empfangsspuren, CSI-Sprecher-Bindung, `1280×720` (`16:9`)-Live-Videokachel, `applicationsharing-video`-Folien-Keyframes und Live-Steuerung im Chat (`no`/`opt out`, `#pause`/`#resume`). |
| **Cisco Webex** | Beitritt als Browser-Gast ([webex-browser.ts](worker/runtime/webex-browser.ts)) oder per Service-App-SDK; Multistream-`AUDIO-MAIN`-Erfassung, `activeSpeakerNotification`-Zuordnung, `1280×720` (`16:9`)-Live-Videokachel + `VIDEO`/`SLIDES`-Folien-Keyframes im Browser-Modus (`"unsupported"` im Guest-Issuer-SDK-Modus) und Live-Steuerung im Chat (`no`/`opt out`, `#pause`/`#resume`). |
| **Zoom** | Beitritt über den Zoom Web-Client als Gast oder mit hinterlegter Sitzung ([zoom-browser.ts](worker/runtime/zoom-browser.ts), [zoom-url.ts](worker/src/zoom-url.ts)); Warteraum-Unterstützung, Opus-Audio-Erfassung, `1280×720` (`16:9`)-Live-Videokachel, `.sharing-layout-container`-/`#sharee-container-canvas`-Folien-Keyframes bei eindeutiger Teilnehmer-Zuordnung und Live-Steuerung im Chat (`no`/`opt out`, `#pause`/`#resume`). |

*(Kann eine Tonspur vom Konferenzanbieter nicht eindeutig einer Teilnehmersitzung zugeordnet werden, weist mAIstack meet dies im Protokoll transparent als `attribution_unknown: true` aus, statt Namen zu erraten.)*

---

## Quickstart & Self-Hosting

mAIstack meet unterstützt vier Betriebsarten ([runtime_backends.py](services/meeting/src/meet/runtime_backends.py)) und läuft sowohl mit **NVIDIA-GPU** als auch per **CPU-Fallback**:

### Option 1: Docker Compose (Einzelserver / VM – schnellster Start)

Startet `meet-meeting` (unprivilegiert über isolierten `docker-socket-proxy`), `meet-asr`, PostgreSQL 17 und RustFS S3 ([docker-compose.yml](docker-compose.yml)):

```sh
cp .env.example .env
# MEET_API_TOKEN und Passwörter in .env setzen, dann starten:
docker compose up -d

# Empfohlen bei vorhandener NVIDIA-GPU (Echtzeit-ASR mit Qwen3-ASR):
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d
# Web-UI öffnen: http://127.0.0.1:34601/ui
```

### Option 2: Kubernetes mit Helm Chart (Evaluation & Produktion)

**1-Befehl-Evaluationsmodus** für K3s, kind oder Homelabs (deployt automatisch eingebettetes PostgreSQL 17, RustFS S3 und persistente Zufalls-Secrets):

```sh
helm upgrade --install meet oci://ghcr.io/mayflower/charts/meet \
  --namespace meet --create-namespace \
  --set host=meet.local \
  --set bundled.enabled=true \
  --set asr.backend=parakeet --set asr.device=cpu
```

**Produktiver Cluster-Betrieb** mit externem PostgreSQL, S3, GPU-Node und OIDC-SSO (vollständige Anleitung in [charts/meet/README.md](charts/meet/README.md) und [docs/configuration.md](docs/configuration.md)):

```sh
helm upgrade --install meet oci://ghcr.io/mayflower/charts/meet \
  --namespace meet --create-namespace \
  --set host=meet.example.org \
  --set oidc.issuer=https://auth.example.org
```

### Option 3: Lokal / Bare-Metal (`MEET_CONTROLLER_BACKEND=local`)

```sh
./scripts/run-local.sh
```

---

## Spracherkennungsmodelle (`Qwen3-ASR` & `Parakeet TDT v3`)

Der `meet-asr`-Dienst ([services/asr/app.py](services/asr/app.py)) unterstützt zwei per Flag umschaltbare lokale ASR-Backends über `MEET_ASR_BACKEND` (`qwen3` oder `parakeet`), `MEET_ASR_DEVICE` (`auto`, `cuda`, `cpu`, `mps`) und `MEET_ASR_QUANTIZATION` (`auto`, `int8`, `fp32`, `bfloat16`, `float16`, `float32`) – jeweils mit gepinnter Hugging-Face-Revision (`MEET_ASR_MODEL_REPO` und `MEET_ASR_MODEL_REVISION` überschreiben beides):

| Backend (`MEET_ASR_BACKEND`) | Standard-Checkpoint | Sprachen | Ideal für |
| :--- | :--- | :--- | :--- |
| **`qwen3`** (Helm-Standard, GPU-Image) | [`Qwen/Qwen3-ASR-1.7B-hf`](https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf) | **30 Sprachen** (`*`, pro Aufnahme umschaltbar) | NVIDIA-GPU-Cluster, Glossar-/Kontext-Prompts (`MEET_ASR_GLOSSARY`), außereuropäische Sprachen |
| **`parakeet`** (Compose-CPU-Standard, GPU- & schlankes Multi-Arch-Image `meet-asr-cpu`) | [`istupakov/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx) | **25 europäische Sprachen** (automatisch erkannt) | Schnelle CPU- (`int8`, ~650 MB, amd64 & arm64) oder sehr schnelle GPU-Inferenz (`fp32`) mit nativen Wort-Zeitstempeln & Log-Prob-Konfidenz |

`Qwen3-ASR` unterstützt alle **30 Sprachen** (`MEET_ASR_LANGUAGES=*`: Chinesisch, Englisch, Kantonesisch, Arabisch, Deutsch, Französisch, Spanisch, Portugiesisch, Indonesisch, Italienisch, Koreanisch, Russisch, Thai, Vietnamesisch, Japanisch, Türkisch, Hindi, Malaiisch, Niederländisch, Schwedisch, Dänisch, Finnisch, Polnisch, Tschechisch, Filipino, Persisch, Griechisch, Ungarisch, Mazedonisch, Rumänisch) sowie Kontext-Prompts über `MEET_ASR_GLOSSARY="BegriffA, BegriffB"`, Meeting-Titel und bestätigte Teilnehmernamen. `Parakeet TDT 0.6B v3` läuft über ONNX Runtime (`onnx-asr`), liefert native Wort-Zeitstempel und Token-Konfidenzen ohne PyTorch im schlanken `meet-asr-cpu`-Image und verzichtet im Helm-Chart bei `asr.backend=parakeet` und `asr.device=cpu` (oder `asr.allowCpu=true`) automatisch auf `nvidia.com/gpu`-Ressourcen. Überzieht eine aktive Besprechung ihre geplante Endzeit (`ends_at`), verlängert mAIstack meet das Aufnahmefenster automatisch in 15-Minuten-Schritten bis maximal `MEET_MAX_OVERTIME_SECONDS` (Standard `3600` = 60 Minuten).

Für eine komplett englischsprachige Standard-Oberfläche samt englischem Bot-Chathinweis genügt zusätzlich `MEET_DEFAULT_LOCALE=en`.

---

## Datenschutz & Aufbewahrungsfristen

1. **Kurze Roh-Audio-Aufbewahrung (24 Stunden):** Aufgezeichnete Audiospuren dienen ausschließlich der Transkription und der kurzen Satz-Überprüfung und werden standardmäßig **24 Stunden nach Meeting-Ende** automatisch aus dem S3-Speicher gelöscht.
2. **Automatische Protokoll- & Folien-Löschfrist (30 Tage):** Transkripte, Bildschirmfreigabe-Keyframes (`keyframes/{recording_id}/`) und Metadaten teilen sich die Frist `MEET_TRANSCRIPT_RETENTION_DAYS` (standardmäßig **30 Tage** in [settings.py](services/meeting/src/meet/settings.py), angerechnet auf `MEET_MAX_STORED_AUDIO_BYTES`) und können jederzeit komplett (`DELETE /v1/recordings/{id}`) oder einzeln je Folie (`DELETE /v1/recordings/{id}/keyframes/{keyframe_id}`) gelöscht werden.
3. **Mandantentrennung & Scoped Links:** Über **OIDC** (Dex, Keycloak, Authentik), **Microsoft Entra ID** oder **Google Auth** ([oidc.py](services/meeting/src/meet/oidc.py)) angemeldete Nutzer sehen ausschließlich ihre eigenen Aufnahmen sowie Termine, zu denen sie eingeladen waren. Geteilte Lese-Links (`meet-read-<recording_id>.<hmac>`) gewähren ausschließlich Lesezugriff auf genau ein Protokoll.

---

## Optionale Erweiterungen

### Authentifizierter Model-Context-Protocol-(MCP)-Server (`/mcp` + OAuth 2.1)

mAIstack meet stellt einen integrierten **MCP-Streamable-HTTP**-Server (`POST /mcp`, [mcp_server.py](services/meeting/src/meet/mcp_server.py)) mit vollständiger **OAuth-2.1-Browser-Authentifizierung (`mcp auth`)** bereit (RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 7591 Dynamic Client Registration, PKCE `S256` und expliziter Nutzerfreigabe in [mcp_oauth.py](services/meeting/src/meet/mcp_oauth.py)):

```sh
claude mcp add --transport http meet https://meet.example.org/mcp
```

Über `mcp:read` und optional `mcp:write` greifen KI-Clients ausschließlich auf die eigenen bzw. freigegebenen Besprechungen und synchronisierten Kalendertermine des angemeldeten Nutzers zu (`search_protocols` für hybride semantische + Volltext-Suche mittels lokaler CPU-ONNX-Embeddings `Snowflake/snowflake-arctic-embed-m-v2.0` `int8` (256d MRL), PostgreSQL-17-`tsvector`-RRF und begrenztem Nachbar-Turn-Kontext ohne `pgvector` oder externe `/v1/embeddings`-API, `list_recordings`, `get_recording`, `get_transcript`, `get_keyframe`, `list_calendar_events`, `get_previous_meeting_context`, `schedule_recording`, `cancel_recording`, `update_protocol`, `toggle_calendar_event_recording` sowie Bildschirmfreigabe-Folien über `meet://recordings/{recording_id}/keyframes/{keyframe_id}.png`); aktive MCP-Clients lassen sich jederzeit unter `/ui#view=mcp` einsehen und widerrufen.

### KI-Zusammenfassung, Stateless Ask AI & ein OpenAI-kompatibler Endpunkt (Ollama oder OpenAI)

Verbinden Sie mAIstack meet mit einer selbstbetriebenen **Ollama**-Instanz – oder konfigurieren Sie einen einzelnen externen **OpenAI-kompatiblen** `/v1/chat/completions`-Endpunkt – für Zusammenfassungen, Beschlüsse, Themen, Aufgaben, automatische Vorlagenwahl, Folien-Textauszüge und zustandsloses **Ask AI** Q&A (`POST /v1/search/ask`). `MEET_OPENAI_BASE_URL` allein aktiviert lediglich eine begrenzte Suchbegriffserweiterung in `search_protocols` (ohne Übertragung von Protokolltexten; abschaltbar über `MEET_ENABLE_RAG_QUERY_EXPANSION=false`); Zusammenfassungen, Folien-OCR, Vorlagenwahl und Ask AI erfordern stets explizites `MEET_ENABLE_LLM_SUMMARY=true` und werden auf `/privacy` transparent ausgewiesen:

```dotenv
MEET_ENABLE_LLM_SUMMARY=true
# Option A — Selbstbetriebenes Ollama (Standard ohne MEET_OPENAI_BASE_URL):
MEET_OLLAMA_URL=http://ollama.ollama.svc.cluster.local:11434
MEET_OLLAMA_MODEL=qwen3.8:latest
# Option B — Einzelner externer OpenAI-kompatibler Chat-Endpunkt (kein /v1/embeddings nötig):
# MEET_OPENAI_BASE_URL=https://api.openai.com/v1
# MEET_OPENAI_API_KEY=REPLACE_PRIVATELY
# MEET_OPENAI_MODEL=gpt-4o-mini
```

### E-Mail-Einladungen (IMAP) & Ergebnisversand (SMTP)

Fertige Protokolle werden bei aktiviertem SMTP einmalig pro abgeschlossener Aufnahme getrennt an alle einladenden Personen versendet (interne OIDC-Empfänger mit normalem Web-UI-Link ohne Login-freies Token, externe Empfänger vollständig ohne Links; Fehlermails bei fehlgeschlagenem Beitritt oder leerem Transkript werden unterdrückt; `MEET_MAIL_REPLY_TO_SENDER` ist veraltet und ohne Funktion):

```dotenv
MEET_ENABLE_IMAP=true
MEET_IMAP_HOST=imap.example.org
MEET_IMAP_USERNAME=bot@example.org
MEET_IMAP_PASSWORD=REPLACE_PRIVATELY
MEET_MAIL_SENDER_AUTH=dkim
MEET_MAIL_ALLOWED_SENDER_DOMAINS=["example.org"]
MEET_ENABLE_SMTP=true
MEET_SMTP_HOST=smtp.example.org
MEET_SMTP_USERNAME=bot@example.org
MEET_SMTP_PASSWORD=REPLACE_PRIVATELY
MEET_SMTP_FROM=bot@example.org
```

---

## Technische Architektur & REST-API

```mermaid
flowchart LR
    CALL["Konferenzräume<br/>(Meet · Teams · Webex · Zoom)"] -->|"Isolierte WebRTC-Spuren<br/>& Folien-Keyframes"| WORKER["meet-worker<br/>(Kurzlebiger Playwright/Chromium-Job)"]
    WORKER -->|"Attempt-gebundener Ingest"| MEETING["meet-meeting<br/>(FastAPI · Web-UI · OIDC · MCP · Hybrid-RAG)"]
    MEETING -->|"PCM16 / 16 kHz"| ASR["meet-asr<br/>(Qwen3-ASR / Parakeet ONNX)"]
    MEETING --> PG["PostgreSQL 17"]
    MEETING --> S3["RustFS / S3<br/>(24 h Audio · 30 d Keyframes)"]
    CAL["Google- / M365-Kalender<br/>& IMAP/SMTP"] <-->|"OAuth2-Sync & Writeback"| MEETING
    CLIENTS["Web-UI & MCP-KI-Agenten<br/>(OAuth 2.1 PKCE)"] <-->|"HTTPS /mcp & /v1"| MEETING
```

* **Meeting-Dienst** ([services/meeting](services/meeting), [app.py](services/meeting/src/meet/app.py), [settings.py](services/meeting/src/meet/settings.py)) — Python/FastAPI (`linux/amd64` & `linux/arm64`), integrierte Web-UI ([ui.py](services/meeting/src/meet/ui.py)), OIDC-PKCE ([oidc.py](services/meeting/src/meet/oidc.py)), Kalender- & OAuth2-Sync ([calendar.py](services/meeting/src/meet/calendar.py), [calendar_oauth.py](services/meeting/src/meet/calendar_oauth.py)), Scheduler, Worker-Reconciliation ([controller.py](services/meeting/src/meet/controller.py)), Audio-Ingest, Exporte ([exports.py](services/meeting/src/meet/exports.py)) und Mail ([mail.py](services/meeting/src/meet/mail.py)).
* **Browser-Worker** ([worker](worker)) — TypeScript, Playwright und gesandboxtes Chromium; ein kurzlebiger Job/Container pro Besprechung.
* **ASR-Dienst** ([services/asr](services/asr), [services/asr/app.py](services/asr/app.py)) — Gemeinsam genutztes lokales **Qwen3-ASR**- oder **Parakeet-TDT-v3-ONNX**-Spracherkennungsmodell (`MEET_ASR_BACKEND`, `MEET_ASR_DEVICE`, `MEET_ASR_QUANTIZATION`, `MEET_ASR_MODEL_REPO`, `MEET_ASR_MODEL_REVISION`, `MEET_ASR_ALLOW_CPU`).

### Zentrale REST- & MCP-Endpunkte (Interaktive OpenAPI-Dokumentation unter `/docs`)

| Endpunkt | Funktion |
| :--- | :--- |
| `POST /v1/recordings` | Besprechungsaufnahme planen oder sofort starten (unterstützt `Idempotency-Key`) |
| `GET /v1/recordings` | Aufnahmen auflisten & Volltext/Sprechernamen durchsuchen (`?q=`) |
| `GET /v1/recordings/{id}` | Aufnahmestatus, Spur-Diagnose (`live_status`, `live_status.paused`) und `opted_out_speakers` |
| `POST /v1/recordings/{id}/cancel` / `/rejoin` | Laufende/geplante Aufnahme beenden oder frischen Worker zum Wiederbeitritt starten |
| `PATCH /v1/recordings/{id}` | Titel, Notizen, `speaker_overrides`, `term_replacements`, Aufgaben oder `opted_out_speakers` aktualisieren |
| `DELETE /v1/recordings/{id}` | Aufnahme, Transkript, S3-Audioschnipsel und Folien-Keyframes sofort löschen |
| `GET /v1/recordings/{id}/transcript` | Sprechergebundene Segmente, Wortkonfidenzen, `keyframes` und `pause_windows` abrufen |
| `GET /v1/recordings/{id}/exports/{format}` | Protokoll als `md`, `txt`, `vtt` oder `json` herunterladen |
| `GET /v1/recordings/{id}/audio-snippet` | Isolierten WAV-Ausschnitt zur Zitatprüfung abrufen (24-h-Fenster) |
| `GET /v1/recordings/{id}/keyframes/{kf_id}.png` (`DELETE …/{kf_id}`) | Statisches Bildschirmfreigabe-Standbild abrufen (`Authorization: Bearer`) oder dauerhaft löschen |
| `POST /v1/recordings/{id}/summary` | KI-Zusammenfassung & Aufgabenliste mit Standard-, gewählter oder automatisch passender Vorlage erzeugen |
| `POST /v1/search/ask` | Zustandsloses Ask-AI-Q&A über ein einzelnes Protokoll oder das freigegebene Archiv mit serverseitig geprüften Zitaten |
| `GET / POST / PATCH / DELETE /v1/summary-templates` | Integrierte und geteilte Zusammenfassungs-Vorlagen auflisten, anlegen, bearbeiten und löschen (`POST …/preview` für Trockenlauf) |
| `POST /v1/recordings/{id}/calendar-link` | Protokoll-Link in den verknüpften Google-Calendar- oder M365-Termin schreiben |
| `POST /v1/recordings/{id}/reader-token` | Schreibgeschützten `meet-read-…`-Freigabelink ausstellen |
| `POST /v1/calendar/messages` | `.ics`- oder RFC822-`.eml`-Kalendereinladungen importieren |
| `GET /v1/calendar` | Verbundene OAuth2-Kalender, synchronisierte Termine, Serienregeln und `.ics`-Einladungen abrufen |
| `POST /v1/calendar/oauth/exchange` | Google Calendar (`calendar.events`) oder M365 (`Calendars.ReadWrite`) per PKCE verbinden |
| `POST /v1/calendar/oauth/events/{id}/toggle` (`PATCH …/series/{id}`, `GET …/events/{id}/previous`) | Termin- oder Serien-Aufnahme umschalten und Vorkontext aus der Serie abrufen |
| `POST /mcp` (`GET/DELETE /v1/mcp/grants`) | Authentifizierter MCP-Streamable-HTTP-Server (OAuth 2.1 `mcp:read` / `mcp:write`) & Client-Widerruf |
| `GET /privacy` / `GET /metrics` | Öffentlicher Datenschutz- & Transparenzhinweis (`?lang=de` / `?lang=en`) und Prometheus-Metriken |

---

## Supply-Chain-Verifikation, Compliance & Betrieb

- **Signierte Images, OCI-Helm-Chart & CycloneDX-SBOMs:** Alle Container-Images (`ghcr.io/mayflower/meet-{meeting,worker,asr,asr-cpu}`) sowie das OCI-Helm-Chart (`oci://ghcr.io/mayflower/charts/meet`) sind keyless mit **Sigstore Cosign** signiert und liefern **SLSA-Build-Provenance** sowie **CycloneDX-SBOM**-Attestierungen mit (Prüfbefehle in [`SECURITY.md`](SECURITY.md)).
- **Enterprise-Compliance-Paket (DE / EN):** Kopierfertige Bausteine für VVT (Art. 30 DSGVO), TOM-Katalog (Art. 32), DSFA-Vorlage (Art. 35), Datenschutzhinweise (Art. 13/14), EU AI Act (Art. 4, 5, 50) und Betriebsrats-/Dienstvereinbarungs-Muster unter [`docs/compliance/`](docs/compliance/README.de.md).
- **Produktionsbetrieb & Zero-Egress:** Backup/Restore, Secret-Rotation und abgeschotteter `NetworkPolicy`-Betrieb in [`docs/operations.md`](docs/operations.md); Lizenzübersicht inkl. KI-Modelle in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

## Entwicklung & Mitwirken

Externe Mitwirkende benötigen lokal lediglich Python 3.14 (`uv`), Node.js 26 und Docker (alle Tool-Versionen sind in [`mise.toml`](mise.toml) gepinnt) — **kein Kubernetes-Cluster erforderlich** (siehe [CONTRIBUTING.md](CONTRIBUTING.md)):

```sh
make setup-local   # Python- & Node-Abhängigkeiten installieren, Bundles bauen & Git-QA-Hooks einrichten
make qa            # Schnelle Secret-, Lint-, Typecheck- & Helm/Workflow-Prüfungen ausführen
make test-local    # Linter + vollständige PostgreSQL-, S3- & Worker-Tests in Einweg-Containern
```

Alle Konfigurationsparameter sind in [settings.py](services/meeting/src/meet/settings.py) und [docs/configuration.md](docs/configuration.md) dokumentiert. Sicherheitslücken bitte vertraulich gemäß [SECURITY.md](SECURITY.md) melden.
