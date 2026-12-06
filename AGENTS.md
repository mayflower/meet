# meet

## Auftrag und Architektur

- [README.md](README.md) beschreibt Einrichtung, Betrieb und aktuelle Grenzen. Die folgenden Architekturvorgaben gelten für die Weiterentwicklung; arbeite am jeweils ausdrücklich beauftragten Umfang.
- Produktname: `meet`. Webex ([webex-browser.ts](worker/runtime/webex-browser.ts)), Google Meet ([meet.ts](worker/runtime/meet.ts), [meet-page.ts](worker/src/meet-page.ts), [capture.ts](worker/src/capture.ts)), Microsoft Teams ([teams-browser.ts](worker/runtime/teams-browser.ts)) und Zoom ([zoom-browser.ts](worker/runtime/zoom-browser.ts), [zoom-url.ts](worker/src/zoom-url.ts)) werden parallel in derselben Instanz unterstützt. Provider je Aufnahme wählen, keine globale Providerumschaltung. Zugänge und Startvoraussetzungen je Provider getrennt prüfen, Infrastruktur und Kapazitätsgrenzen gemeinsam nutzen. Meet verwendet für die Konferenzteilnahme ausschließlich Playwright/Chromium und direkte WebRTC-Erfassung im Webclient (keine Google-Media- oder Meet-REST-API für die Audioerfassung); für die Terminsynchronisation und das Rückschreiben des Protokoll-Links in den Termin werden neben IMAP/`.ics` auch OAuth2-Kalenderanbindungen (Google Calendar `calendar.events` und Microsoft Graph `Calendars.ReadWrite`) im Meeting-Dienst unterstützt. Getrennte empfangene Audioquellen vor dem Mix erfassen; ASR pro Quelle. Keine Diarisierung, Voiceprints, Active-Speaker-Namensheuristiken oder gemischtes Audio als Ersatz.
- Meeting-Dienst ([services/meeting](services/meeting), [app.py](services/meeting/src/meet/app.py), [settings.py](services/meeting/src/meet/settings.py)): Python 3.14 / FastAPI, PostgreSQL, API, integrierte Web-UI ([ui.py](services/meeting/src/meet/ui.py), [worker/src/ui](worker/src/ui)), OIDC- / Microsoft-Entra-ID- / Google-Nutzerauthentifizierung ([oidc.py](services/meeting/src/meet/oidc.py)), Kalender & OAuth2-Sync ([calendar.py](services/meeting/src/meet/calendar.py), [calendar_oauth.py](services/meeting/src/meet/calendar_oauth.py)), Scheduler, Kubernetes-/Docker-/Local-Reconciliation ([controller.py](services/meeting/src/meet/controller.py)), Ingest, Exporte ([exports.py](services/meeting/src/meet/exports.py)) und Mail ([mail.py](services/meeting/src/meet/mail.py)) in einem Prozess.
- ASR-Dienst ([services/asr](services/asr), [app.py](services/asr/app.py)): ein gemeinsam geladenes lokales ASR-Modell — per `MEET_ASR_BACKEND` umschaltbar zwischen `qwen3` (`Qwen/Qwen3-ASR-1.7B-hf`, Transformers/PyTorch, 30 Sprachen) und `parakeet` (`istupakov/parakeet-tdt-0.6b-v3-onnx` via `onnx-asr`, 25 europäische Sprachen, schnell auf CPU & GPU). Einheitlich Python 3.14 (`services/asr/Dockerfile` für GPU, `services/asr/Dockerfile.cpu` schlankes Multi-Arch-CPU-Image ohne PyTorch/CUDA).
- Worker ([worker](worker)): TypeScript/Playwright/Chromium, kurzlebiger Kubernetes-Job / Docker-Container / lokaler Prozess, eigene HTTPS-SDK-Seite.
- Sprecheridentität ist die nachgewiesene Provider-Teilnehmersitzung. Stabile anonyme Quellenlabels allein erfüllen die Anforderung nicht; fehlende Anzeigenamen sind bei erhaltener Teilnehmerbindung zulässig. Quellenbindung und Teilnehmermetadaten erhalten; Meet, Teams, Webex und Zoom getrennt bewerten, keine Providerabnahme ohne echte Nachweise behaupten. Fehlender Providerzugang bedeutet ungeprüft, nicht capability_unsupported; SDK-Ereignisse und zugänglichen WebRTC-Pfad untersuchen. Webex-Zugang darf Meet, Teams oder Zoom nicht blockieren.

## Entwicklung

- Toolchain-Versionen sind in [mise.toml](mise.toml) gepinnt (`mise install`).
- **Lokaler Kubernetes-Dev-Loop (Standard, cluster-unabhängig):** `make setup` ([scripts/setup.sh](scripts/setup.sh)) erzeugt standardmäßig einen isolierten lokalen `kind`-Cluster (`kind-meet-dev`) samt ignorierter projektlokaler `.dev/kubeconfig` (niemals `~/.kube/config` oder den globalen Context ändern). `make dev` ([Tiltfile](Tiltfile)) rendert direkt [charts/meet](charts/meet) mit gebündeltem PostgreSQL + RustFS + Parakeet-CPU (`meet-asr-cpu`) und `live_update`.
- **Optionaler Remote-Cluster:** Für einen entfernten Cluster einfach `MEET_KUBE_CONTEXT=<ctx>` (und ggf. `MEET_SOURCE_KUBECONFIG`, `MEET_DEV_REGISTRY`, `MEET_DEV_DOMAIN`) in `.dev/dev.env` oder Umgebung setzen; [Tiltfile](Tiltfile) nutzt dann automatisch Remote-BuildKit ([scripts/build.sh](scripts/build.sh)).
- **Ohne Kubernetes:** `make setup-local` + `make test-local` (einweg PostgreSQL 17 + RustFS Container), `docker compose up -d` ([docker-compose.yml](docker-compose.yml)) oder `./scripts/run-local.sh`.
- Standard-Ports: Tilt `127.0.0.1:34604`, Meeting-API `127.0.0.1:34601`, ASR `127.0.0.1:34602`, RustFS `127.0.0.1:34609`, PostgreSQL `127.0.0.1:34632`. Vor Steuerung einer Tilt-Instanz deren Tiltfile-Pfad prüfen. Keine fremden Instanzen, Cluster oder Namespaces steuern.
- Kubernetes-Aufrufe immer mit explizitem `--kubeconfig`, `--context` und projektspezifischem Namespace (`meet-$(id -un)`). Keine Cluster-Operatoren, CRDs, GPU-Treiber oder gemeinsame Infrastruktur installieren oder verändern.
- Zugangsdaten ausschließlich in ignorierten lokalen Dateien (`.dev/`, `.env*`) und Kubernetes-Secrets (bzw. OIDC-PKCE-Flow in [oidc.py](services/meeting/src/meet/oidc.py)). Keine Tokenwerte in Logs, URLs, Images oder ConfigMaps. Fehlende Providerzugänge als konkrete offene Prüfung melden; keine Erfolgssimulation.

## Repo-Skills (`.agents/skills/`)

Für spezialisierte Workflows im Repository liegen fokussierte Skills bereit:
- [live-e2e](.agents/skills/live-e2e/SKILL.md): Isolierte `kind`-E2E-Läufe (`make test-e2e-kind`) und echte Live-Provider-Tests (Google Meet, Teams, Webex, Zoom) via headless Playwright-Container.
- [provider-driver](.agents/skills/provider-driver/SKILL.md): Harte Audio-, Sprecherbindungs-, Keyframe-Fail-Closed- und Chat-Steuerungs-Invarianten für Konferenz-Treiber.
- [release-qa](.agents/skills/release-qa/SKILL.md): Vollständige Helm-Matrix, Dockerfile-Hadolint, Trivy-Scans, Workflow-Audits (`actionlint`/`zizmor`) und Alembic-Prüfung.

## Arbeitsregeln

- Vorhandene Bibliotheken und Infrastruktur verwenden, kleinste passende Änderung. Keine zusätzlichen Frameworks, Dienste pro Modul, Queue-Systeme oder spekulative Skalierung.
- Unabhängige Änderungen erhalten. Selbst verursachte Ausführungsfehler untersuchen, korrigieren und den autorisierten Auftrag fortsetzen.
- `make lint`, `make qa` und `make test-local` für betroffene Implementierung verwenden. Tests schützen Verhalten und tatsächliche Fehlerpfade. PostgreSQL-/S3-Semantik durch echte Integrationsgrenzen prüfen; Quelltextassertionen und Mocks beweisen diese Semantik nicht.
- Echte Meet-/Teams-/Webex-/Zoom-Tests jeweils getrennt von synthetischen Audio-/Lifecycle-Tests berichten. Teilnahme und verständliches Mixaudio allein erfüllen die Sprecheranforderung nicht.
- Entwicklungsumgebung nach normaler Arbeit laufen lassen. Kein automatisches `tilt down`, Prune oder Löschen persistierter Daten.
- Keine Subagenten ohne ausdrücklichen Nutzerauftrag. Keine Commits oder Pushes ohne entsprechenden Auftrag; bei einem Commit nur die vorgesehenen Dateien stagen und Conventional Commits verwenden.
