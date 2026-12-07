# DSGVO-Compliance-Paket: VVT (Art. 30), TOMs (Art. 32), DSFA (Art. 35) & Datenschutzhinweise (Art. 13/14)

**[English](gdpr-dpia-toms.md) · Deutsch** · [Compliance-Übersicht](README.de.md)

*Kopierfertige, am Quellcode verifizierte DSGVO-Arbeitsvorlage für selbstgehostete **mAIstack meet**-Instanzen. Bitte eckige Platzhalter (`[…]`) durch organisationsspezifische Angaben ersetzen und vor Produktivbetrieb mit dem/der Datenschutzbeauftragten (DSB) abstimmen.*

---

## 1. Verarbeitungsverzeichnis-Baustein (VVT) — Art. 30 DSGVO

| Pflichtangabe (Art. 30 Abs. 1 DSGVO) | Musterangabe für selbstgehostetes mAIstack meet |
| :--- | :--- |
| **a) Verantwortlicher & Kontakt** | `[Name der Organisation, Rechtsform, Straße, PLZ, Ort, Land]`<br/>Kontakt: `[datenschutz@organisation.example]` |
| **a) Datenschutzbeauftragte:r (DSB)** | `[Name / externe DSB-Gesellschaft, Anschrift, E-Mail, Telefon]` |
| **b) Bezeichnung & Zwecke der Verarbeitung** | **Automatisierte Meeting-Transkription & Protokollerstellung (mAIstack meet):** Erfassung getrennter WebRTC-Audiospuren von Teilnehmenden in Online-Besprechungen (Google Meet, Microsoft Teams, Cisco Webex, Zoom) zur Erstellung sprechergenauer Wortprotokolle, optionaler strukturierter Zusammenfassungen/Aufgabenlisten, optionaler Bildschirmfreigabe-Standbilder, automatischer Kalendereintrag-Verlinkung sowie berechtigungsgeprüfter interner Volltext-/Semantiksuche.<br/>**Ausdrücklicher Zweckausschluss:** Keine Leistungs- oder Verhaltenskontrolle von Beschäftigten, keine Emotions- oder Stimmungsanalyse, keine biometrische Stimmerkennung (Voiceprints), kein Training externer KI-Modelle. |
| **b) Rechtsgrundlagen (Art. 6 DSGVO / § 26 BDSG)** | Je nach Einsatzszenario auszuwählen:<br/>• **Interne Besprechungen (Beschäftigte):** Betriebs- bzw. Dienstvereinbarung (Art. 88 DSGVO i. V. m. § 26 Abs. 4 BDSG) oder freiwillige informierte Einwilligung (Art. 6 Abs. 1 lit. a DSGVO, § 26 Abs. 2 BDSG) mit jederzeitiger Sofort-Widerspruchsmöglichkeit im Call.<br/>• **Externe Besprechungen (Kunden, Partner, Lieferanten):** Informierte Einwilligung der Teilnehmenden (Art. 6 Abs. 1 lit. a DSGVO; abgesichert durch sichtbare Teilnahme, Chat-Hinweis und sofortiges `no`/`opt out`) oder berechtigtes Interesse an verlässlicher Projekt-/Vertragsdokumentation (Art. 6 Abs. 1 lit. f DSGVO), soweit rechtlich zulässig und jederzeit widersprechbar.<br/>• **Kalender-OAuth2-Synchronisation:** Durch Nutzende selbst ausgelöste OAuth2-PKCE-Freigabe (Art. 6 Abs. 1 lit. a / lit. b DSGVO), jederzeit pro Konto widerrufbar. |
| **c) Kategorien betroffener Personen** | • Interne Beschäftigte (Organisator:innen, Teilnehmende)<br/>• Externe Teilnehmende (Kunden, Dienstleister, Partner, Gäste) in aufgezeichneten Online-Besprechungen |
| **c) Kategorien personenbezogener Daten** | • **Audiodaten (kurzlebig):** Physisch getrennte 16-kHz-PCM16-Audioschnipsel je Sprecher (24-h-Aufbewahrung für ASR und Gegenhören)<br/>• **Transkript- & Protokolldaten:** Wörtliche Redebeiträge mit Zeitstempeln, ASR-Wortkonfidenzen, optionale KI-Zusammenfassungen/Beschlüsse/Aufgaben, optionale eigene Notizen<br/>• **Teilnehmer- & Termin-Metadaten:** Anzeigenamen, Konferenz-Sitzungs-IDs, E-Mail-Adressen von Organisator:in und Eingeladenen, Termintitel, Beitritts-URLs, Start-/Endzeiten, Pausenfenster, Opt-out-Markierungen<br/>• **Optionale Bildschirmfreigabe-Folien (`MEET_ENABLE_KEYFRAMES=true`):** Stabile statische PNG-Standbilder (`<= 1280×720`) ausschließlich aus verifizierten Screen-Share-Spuren (niemals Teilnehmerkameras)<br/>• **Authentifizierungs- & Integrationsdaten:** OIDC-Subject/E-Mail, verschlüsselte Google-/M365-OAuth2-Refresh-Tokens, widerrufbare OAuth-2.1-MCP-Client-Grants, strukturierte Sicherheits-Audit-Logs (`meet.audit`, ohne Klartext-Transkripte/Secrets)<br/>• **Besondere Kategorien (Art. 9 DSGVO):** **Nicht bezweckt.** Es werden keinerlei biometrische Voiceprints, Stimm-Embeddings oder Gesichtstemplates erzeugt oder gespeichert. Zufällig gesprochene sensible Inhalte lassen sich live per `#pause` (Off-the-Record) verhindern oder sofort via `no` / `opt out` bzw. `DELETE /v1/recordings/{id}` löschen. |
| **d) Kategorien von Empfängern** | • **Berechtigte interne Nutzende:** Strikt begrenzt auf Eigentümer:in und eingeladene Teilnehmende der jeweiligen Besprechung per OIDC/Entra-ID/Google-RBAC (`can_access_recording`)<br/>• **Empfänger geteilter Lese-Links (optional):** Personen mit einem explizit erzeugten, auf genau ein Protokoll beschränkten Nur-Lese-Token (`meet-read-<id>.<hmac>`)<br/>• **Konferenzplattform (vom Einladenden gewählt):** Kurzlebiger Worker tritt Google Meet / Microsoft Teams / Cisco Webex / Zoom als regulärer Browser-Client bei<br/>• **Kalender- / Mail-System (optional):** Google Calendar / Microsoft Graph API (bei aktiviertem OAuth2-Sync) bzw. interner SMTP-/IMAP-Server (bei aktiviertem Mailversand)<br/>• **Externes LLM-Gateway (optional, standardmäßig AUS):** Ausschließlich wenn Betreiber explizit `MEET_OPENAI_BASE_URL` + `MEET_ENABLE_LLM_SUMMARY=true` setzt (erfordert AVV und wird automatisch auf `/privacy` offengelegt). Im lokalen Standardbetrieb (lokale ASR + lokales Ollama oder `MEET_ENABLE_LLM_SUMMARY=false`) erhalten **keine Drittanbieter-KI-Clouds** Gesprächsinhalte.<br/>• **Externe MCP-Clients (optional, nutzerfreigegeben):** Nur von Nutzenden explizit per OAuth 2.1 PKCE autorisierte Clients (`mcp:read` / Opt-in `mcp:write`), strikt auf deren eigene Berechtigungen beschränkt. |
| **e) Drittlandübermittlung (Art. 44 ff. DSGVO)** | **Keine durch mAIstack meet im selbstgehosteten EU-Standardbetrieb.** Spracherkennung (Qwen3-ASR / Parakeet ONNX), Hybrid-RAG-Embeddings (lokales CPU-ONNX), Datenbank (PostgreSQL), Objektspeicher (RustFS/S3) und optionales Ollama-LLM laufen vollständig auf eigener Infrastruktur. Die Verbindung zur Konferenzplattform folgt dem bestehenden Vertrag des Organisators (z. B. EU Data Boundary / SCCs bei Google Workspace, M365, Webex oder Zoom). Wird bewusst ein externes Nicht-EU-LLM-Gateway konfiguriert, sind Garantien nach Art. 44–49 DSGVO (z. B. EU-US DPF / SCCs + TIA) zu dokumentieren und auf `/privacy` auszuweisen. |
| **f) Löschfristen** | • **Roh-Audioschnipsel (S3):** Automatische Löschung nach **24 Stunden** (`MEET_AUDIO_RETENTION_HOURS=24`, konfigurierbar)<br/>• **Transkripte, Zusammenfassungen, RAG-Chunks & Folien-Keyframes:** Automatische Löschung nach **30 Tagen** (`MEET_TRANSCRIPT_RETENTION_DAYS=30`, konfigurierbar)<br/>• **Aufnahme-Metadaten:** Automatische Löschung nach **90 Tagen** (`MEET_METADATA_RETENTION_DAYS=90`, konfigurierbar)<br/>• **Sofortlöschung:** `no` / `opt out` im Chat löscht sofort alle Segmente, Audioschnipsel, Folien und RAG-Einträge der Person; `DELETE /v1/recordings/{id}` löscht die gesamte Aufnahme aus PostgreSQL & S3; Einzelfolien sind per `DELETE /v1/recordings/{id}/keyframes/{kf_id}` löschbar. |
| **g) Technische & organisatorische Maßnahmen** | Siehe [Abschnitt 2 (Art.-32-TOM-Katalog)](#2-technische-und-organisatorische-maßnahmen-tom--art-32-dsgvo). |

---

## 2. Technische und organisatorische Maßnahmen (TOM) — Art. 32 DSGVO

Strukturiert nach den Gewährleistungszielen des Standard-Datenschutzmodells (SDM) / Art. 32 Abs. 1 DSGVO mit direktem Quellcode- und Manifest-Nachweis.

### 2.1 Vertraulichkeit (Zugangs-, Zugriffs-, Trennungskontrolle & Verschlüsselung)

| Prüfbereich | Konkrete technische Umsetzung in mAIstack meet | Prüfpunkt im Repository |
| :--- | :--- | :--- |
| **Zugangskontrolle (Authentifizierung)** | Multi-Provider-OIDC Authorization Code + PKCE (`S256`) für generisches OIDC (Keycloak, Authentik, Dex, Zitadel), Microsoft Entra ID und Google Sign-In; kryptografische ID-Token-Prüfung gegen Provider-JWKS; verpflichtende Domain-/Admin-Allowlists (`MEET_OIDC_ALLOWED_DOMAINS`, `MEET_OIDC_ADMIN_EMAILS`); Schutz vor Entra-ID-`nOAuth`-Spoofing (`xms_edov=1` / `email_verified=true` + Tenant-Pinning). | [`oidc.py`](../../services/meeting/src/meet/oidc.py), [`docs/configuration.md`](../configuration.md) |
| **Zugriffskontrolle & Mandantentrennung** | Strikte aufnahmebezogene Berechtigungsprüfung (`can_access_recording`) anhand Eigentümer, verifizierter Einladungs-/Teilnehmer-E-Mail oder Admin-Rolle über REST-API, Web-UI, Exporte, Keyframes, Hybrid-RAG-SQL, Ask AI und MCP-Tools. Geteilte Protokoll-Links (`meet-read-<id>.<hmac>`) sind per HMAC-SHA256 an genau eine `recording_id` + rotierbare Nonce gebunden und gewähren ausschließlich Lesezugriff. | [`routes/recordings.py`](../../services/meeting/src/meet/routes/recordings.py), [`reader_tokens.py`](../../services/meeting/src/meet/reader_tokens.py), [`mcp_server.py`](../../services/meeting/src/meet/mcp_server.py) |
| **MCP-OAuth-2.1-Minimalprinzip** | Streamable-HTTP-MCP-Server (`/mcp`) erzwingt OAuth 2.1 PKCE (`S256`) mit expliziter Browser-Freigabe, Standard-Lesescope (`mcp:read`), abgewähltem Opt-in-Schreibscope (`mcp:write`), Rate-Limits pro Principal und 1-Klick-Widerruf unter `/ui#view=mcp` (`DELETE /v1/mcp/grants/{id}`). | [`mcp_oauth.py`](../../services/meeting/src/meet/mcp_oauth.py), [`mcp_server.py`](../../services/meeting/src/meet/mcp_server.py) |
| **Trennungskontrolle & Laufzeit-Isolation** | Jede Aufnahme startet einen kurzlebigen, isolierten Kubernetes-`Job` bzw. unprivilegierten Docker-Container (`CapDrop: ALL`, `no-new-privileges`, einmaliges Attempt-Token). Unter Docker Compose läuft `meet-meeting` als Non-Root-UID `10001` über einen gehärteten `docker-socket-proxy` (`PRIVILEGED=0`, `VOLUMES=0`, `EXEC=0`). Integrierte Kubernetes-`NetworkPolicy` schottet `meet-asr`, PostgreSQL und RustFS/S3 gegen externen Datenverkehr ab und sperrt Worker-Egress zu RFC1918-Netzen sowie Cloud-Metadaten (`169.254.169.254`). | [`controller.py`](../../services/meeting/src/meet/controller.py), [`networkpolicies.yaml`](../../charts/meet/templates/networkpolicies.yaml), [`docker-compose.yml`](../../docker-compose.yml) |
| **Verschlüsselung (Art. 32 Abs. 1 lit. a)** | TLS/HTTPS über Ingress/Reverse-Proxy; WebRTC DTLS-SRTP für Medien; Anwendungsverschlüsselung (HKDF-SHA256 + Fernet/AES) für gespeicherte Google-/M365-OAuth2-Refresh-Tokens mittels eigenem `MEET_ENCRYPTION_KEY`; Zugangsdaten ausschließlich in Kubernetes-Secrets/`.env` (niemals in Logs, URLs, ConfigMaps oder Images). | [`calendar_oauth.py`](../../services/meeting/src/meet/calendar_oauth.py), [`settings.py`](../../services/meeting/src/meet/settings.py), [`workloads.yaml`](../../charts/meet/templates/workloads.yaml) |

### 2.2 Integrität (Weitergabe-, Eingabekontrolle & KI-Prompt-Isolation)

| Prüfbereich | Konkrete technische Umsetzung in mAIstack meet | Prüfpunkt im Repository |
| :--- | :--- | :--- |
| **Weitergabekontrolle** | Lokale ASR (mit Bearer-Token zwischen `meet-meeting` und `meet-asr`) und lokales CPU-ONNX-RAG verhindern standardmäßig jeden externen Datenabfluss. Optionaler E-Mail-Empfang prüft DKIM-Signaturen (`MEET_MAIL_SENDER_AUTH=dkim`), Versand enthält keine Login-freien Bearer-Tokens; bei fehlgeschlagenen Beitritten oder leeren Transkripten werden keine Mails versandt. | [`mail.py`](../../services/meeting/src/meet/mail.py), [`calendar.py`](../../services/meeting/src/meet/calendar.py), [`services/asr/app.py`](../../services/asr/app.py) |
| **Eingabekontrolle & Audit-Logging** | Strukturierte `meet.audit`-Ereignisse dokumentieren sicherheits- und datenschutzrelevante Vorgänge (`summary.generate`, `rag.ask`, `mcp.tool.write`, `template.*`, `mail.delivery.retry`) inkl. Principal-Metadaten und Log-Injection-Schutz (`audit_safe`), ohne jemals Secrets, Transkripttexte, Fragen oder Antworten zu protokollieren. | [`audit.py`](../../services/meeting/src/meet/audit.py), [`routes/recordings.py`](../../services/meeting/src/meet/routes/recordings.py) |
| **Prompt-Injection- & Ausgabeschutz** | Alle nicht vertrauenswürdigen Inhalte (Transkripte, Folien-OCR, Nutzer-Notizen, eigene Vorlagen, Ask-AI-Fragen) werden per XML-Grenzen-Sanitisierung (`wrap_untrusted_data`) strikt vom Systemprompt getrennt, rein zustandslos ohne serverseitige Tool-Ausführung verarbeitet und deterministisch von unsicheren URLs/Steuerzeichen bereinigt. | [`llm.py`](../../services/meeting/src/meet/llm.py), [`qa.py`](../../services/meeting/src/meet/qa.py), [`docs/security-threat-model.md`](../security-threat-model.md) |

### 2.3 Datenschutz durch Technikgestaltung & Voreinstellungen (Art. 25 DSGVO)

| Prüfbereich | Konkrete technische Umsetzung in mAIstack meet | Prüfpunkt im Repository |
| :--- | :--- | :--- |
| **Keine Biometrie / Pre-Mix-Isolation** | Erfasst getrennte WebRTC-`RTCRtpReceiver`-Spuren vor dem Konferenz-Mix; keine Voiceprints, keine Stimm-Embeddings, kein Active-Speaker-Raten. Fehlende Provider-Bindungen werden transparent als `attribution_unknown: true` ausgewiesen. | [`worker/src/capture.ts`](../../worker/src/capture.ts), [`exports.py`](../../services/meeting/src/meet/exports.py) |
| **Fail-closed Kamera- & Mikrofon-Ausschluss** | Der Folien-Sampler akzeptiert ausschließlich nachgewiesene Bildschirmfreigabe-Spuren (`a=content:slides` / `applicationsharing-video` / verifiziertes Share-DOM) und verwirft Teilnehmerkameras sowie die eigene Kachel fail-closed. Ausgehender Mikrofonzugriff des Workers wird browserseitig mit `NotFoundError` abgelehnt. | [`worker/src/keyframes.ts`](../../worker/src/keyframes.ts), [`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts) |
| **Echtzeit-Einwilligung (`no` / `#pause`)** | Chat-Befehl `no` / `opt out` stoppt die Erfassung der Person sofort und löscht bereits gespeicherte Segmente, Audioschnipsel, Folien und RAG-Chunks. `#pause` nullt PCM-Audiopuffer im Worker-RAM, stoppt Folien-Snapshots und färbt die `1280×720`-Kachel bernsteinfarben (**OFF THE RECORD**). | [`worker/src/meet-page.ts`](../../worker/src/meet-page.ts), [`processing.py`](../../services/meeting/src/meet/processing.py), [`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts) |
| **Automatische Speicherbegrenzung** | Zyklischer `retention_pass` löscht abgelaufenes Roh-Audio (24 h), Transkripte/Keyframes/RAG-Chunks (30 Tage) sowie Metadaten (90 Tage) automatisch und erzwingt konfigurierbare Speicherobergrenzen (`MEET_MAX_STORED_AUDIO_BYTES`). | [`retention.py`](../../services/meeting/src/meet/retention.py), [`settings.py`](../../services/meeting/src/meet/settings.py) |

### 2.4 Verfügbarkeit, Belastbarkeit & regelmäßige Überprüfung (Art. 32 Abs. 1 lit. b–d)

| Prüfbereich | Konkrete technische Umsetzung in mAIstack meet | Prüfpunkt im Repository |
| :--- | :--- | :--- |
| **Verfügbarkeit & Wiederherstellbarkeit** | Health-Probes (`/health/live`, `/health/ready`), Prometheus-Metriken (`/metrics`), dokumentiertes PostgreSQL-Backup/Restore-Runbook, CI-geprüfte Single-Head-Alembic-Migrationen sowie begrenzte Worker-Parallelität und Überziehungs-Limits (`MEET_MAX_OVERTIME_SECONDS`). | [`app.py`](../../services/meeting/src/meet/app.py), [`docs/operations.md`](../operations.md) |
| **Verfahren zur regelmäßigen Überprüfung (Art. 32 Abs. 1 lit. d)** | Automatisierte CI/CD-Prüfungen bei jeder Änderung: echte PostgreSQL-17- + RustFS-Integrationstests (265+ Tests), Chromium-Browser-Capture-Fixtures, CodeQL-SAST (Python & JS/TS), eigene Semgrep-Sicherheitsregeln, Trivy-Schwachstellen- & IaC-Gates, Gitleaks-Secret-Scan, Zizmor-Workflow-Audit, Schemathesis-OpenAPI-Fuzzing, OpenSSF Scorecard, CycloneDX-SBOMs, SLSA Build Provenance und schlüssellose Sigstore-Cosign-Signaturen. | [`checks.yml`](../../.github/workflows/checks.yml), [`security.yml`](../../.github/workflows/security.yml), [`release.yml`](../../.github/workflows/release.yml), [`api-fuzz.yml`](../../.github/workflows/api-fuzz.yml), [`scorecard.yml`](../../.github/workflows/scorecard.yml) |

---

## 3. Datenschutz-Folgenabschätzung (DSFA) — Art. 35 DSGVO

### 3.1 Schwellwertanalyse (Art. 35 Abs. 1 & 3 DSGVO)

Die Aufzeichnung gesprochener Besprechungen im Beschäftigungskontext und deren Transkription durch lokale KI-Spracherkennungsmodelle betrifft:
1. Personenbezogene Daten besonders schutzbedürftiger Betroffener (Beschäftigte im Abhängigkeitsverhältnis, vgl. WP 248 rev.01 / DSK-Kurzpapier Nr. 5); sowie
2. Den Einsatz innovativer Technologien (neuronale Spracherkennung und optionale lokale LLM-Zusammenfassung).

Die Durchführung und Dokumentation einer DSFA vor dem produktiven Einsatz ist daher ausdrücklich empfohlen (und im Beschäftigtenkontext regelmäßig Voraussetzung für die Freigabe durch DSB und Betriebs-/Personalrat).

### 3.2 Systematische Beschreibung & Datenfluss (Art. 35 Abs. 7 lit. a DSGVO)

```mermaid
flowchart LR
    ROOM["Online-Konferenzraum<br/>(Google Meet · Teams · Webex · Zoom)<br/>Sichtbare Kachel + Chat-Link /privacy"] -->|"Isoliertes Pre-Mix-WebRTC-Audio<br/>+ verifizierte Screen-Share-Folien<br/>(Kameras & Mikrofon gesperrt)"| WORKER["Kurzlebiger Browser-Worker<br/>(Isolierter K8s-Job / Container)<br/>#pause nullt RAM · no/opt out stoppt"]
    WORKER -->|"HTTPS · Einmal-Attempt-Token"| API["mAIstack meet Control Plane<br/>(FastAPI · OIDC-RBAC · /mcp)"]
    API -->|"PCM16 16 kHz (Internes Token)"| ASR["Lokaler ASR-Dienst<br/>(Qwen3-ASR / Parakeet ONNX)<br/>Kein Internet-Egress"]
    API -->|"Transkripte · Metadaten<br/>30 d / 90 d TTL · Verschlüsseltes OAuth"| PG["PostgreSQL 17<br/>(Lokaler CPU-ONNX-RAG-Index)"]
    API -->|"Roh-Audio 24 h TTL<br/>Folien-PNGs 30 d TTL"| S3["RustFS / S3<br/>(Interner Objektspeicher)"]
    API -.->|"Optional (MEET_ENABLE_LLM_SUMMARY=true)<br/>Lokales Ollama oder freigegebenes Gateway"| LLM["Protokoll- & Ask-AI-LLM<br/>(Auf /privacy ausgewiesen)"]
    API <-->|"Optionales OAuth2 PKCE<br/>Link-Writeback & Kalender-Sync"| CAL["Google / M365 Kalender<br/>& Internes SMTP/IMAP"]
```

### 3.3 Notwendigkeit, Verhältnismäßigkeit & Alternativenprüfung (Art. 35 Abs. 7 lit. b DSGVO)

| Kriterium | Bewertung |
| :--- | :--- |
| **Zweck & Erforderlichkeit** | Verlässliche Dokumentation von Architekturentscheidungen, Projektmaßnahmen und Kundenabstimmungen reduziert Missverständnisse sowie manuellen Protokollaufwand und ermöglicht allen Teilnehmenden eine aktive Gesprächsteilnahme. |
| **Alternativenprüfung (mildestes Mittel)** | • **Manuelle Protokollführung:** Geringere technische Eingriffsintensität, jedoch hoher Zeitaufwand, lückenhafte Dokumentation und Doppelbelastung der protokollierenden Person.<br/>• **Kommerzielle US-Cloud-Meeting-Bots (SaaS):** Deutlich höheres Risiko — Audiodaten verlassen die eigene Kontrolle, Anbieter erstellen häufig dauerhafte biometrische Stimmprofile, zeichnen komplette MP4-Webcam-Videos auf und binden Drittland-Unterauftragnehmer ein.<br/>• **Selbstgehostetes mAIstack meet (gewählt):** Mildestes geeignetes technisches Mittel für sprechergenaue Protokolle — keine Dritt-Sprachclouds, keine biometrischen Voiceprints, fail-closed Kamera-Ausschluss, 24-h-Roh-Audio-Löschung, sichtbare Statuskachel und sofortiges Opt-out/`#pause`. |
| **Wahrung der Betroffenenrechte (Art. 12–22 DSGVO)** | • **Information (Art. 13/14):** Hinweis in der Kalendereinladung + sichtbare Live-Videokachel + automatischer lokalisierter Chat-Link auf `/privacy` (30 Sprachen).<br/>• **Auskunft (Art. 15):** Berechtigte Nutzende sehen und exportieren ihre Protokolle direkt in `/ui` (`.md`, `.txt`, `.vtt`, `.json`); Administratoren können vollständige Auszüge aus PostgreSQL bereitstellen.<br/>• **Berichtigung (Art. 16):** Integrierter Protokoll-Editor für Sprecher-Umbenennung (`speaker_overrides`), Fachbegriff-Korrekturen (`term_replacements`) und Nachbearbeitung.<br/>• **Löschung (Art. 17):** Sofortige Selbstlöschung im Gespräch per `no` / `opt out`; sofortige Komplettlöschung via `DELETE /v1/recordings/{id}`; Einzelfolien-Löschung via `DELETE /v1/recordings/{id}/keyframes/{kf_id}`; automatische Fristlöschung über `retention_pass`.<br/>• **Einschränkung & Widerspruch (Art. 18, 21):** 1-Klick-Terminschalter (`Aufnahme AUS`), Warteraum-Einlasskontrolle, Live-`#pause` und dauerhaftes `no` / `opt out`.<br/>• **Datenübertragbarkeit (Art. 20):** Strukturierte Exporte als `.json`, `.md`, `.vtt` und `.txt`.<br/>• **Keine automatisierte Einzelentscheidung (Art. 22):** Ergebnisse sind rein informative Besprechungsprotokolle ohne rechtliche oder vergleichbar beeinträchtigende Automatik. |

### 3.4 Risikomatrix (Art. 35 Abs. 7 lit. c–d DSGVO)

*Bewertungsskala: **Vernachlässigbar** · **Gering** · **Mittel** · **Hoch** (Eintrittswahrscheinlichkeit × Schadensschwere).*

| Nr. | Risikoszenario | Ausgangsrisiko (ohne Maßnahmen) | Technische & organisatorische Abhilfemaßnahmen | Restrisiko |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Heimliche Aufzeichnung ohne Kenntnis der Teilnehmenden** | Hoch × Hoch = **Hoch** | Sichtbarer benannter Teilnehmer (`mAIstack meet (<Einladende Person>)`), Warteraum-Halt bis Einlass, `1280×720`-Live-Status-/Befehlskachel, automatischer lokalisierter Chat-Hinweis mit `/privacy`-Link sowie organisatorische Ansagepflicht. | **Gering** |
| **2** | **Weiteraufzeichnung trotz Widerspruch mitten im Gespräch** | Mittel × Hoch = **Hoch** | Chat-Kommando `no` / `opt out` / `stop` / `widerspruch` stoppt Erfassung der Person unmittelbar und löscht deren Segmente, Audioschnipsel, geteilte Folien und RAG-Chunks aus PostgreSQL & S3. | **Gering** |
| **3** | **Aufzeichnung vertraulicher / arbeitsrechtlicher Nebenabsprachen** | Mittel × Hoch = **Hoch** | Jede Person kann `#pause` im Chat schreiben → Worker nullt laufendes PCM-Audio sofort im RAM, stoppt Folien-Snapshots und färbt die Kachel bernsteinfarben (**OFF THE RECORD**) bis `#resume`/`#weiter`. | **Gering** |
| **4** | **Biometrische Stimmprofilbildung oder fehlerhaftes Sprecherraten** | Mittel × Hoch = **Hoch** | Keine Voiceprints, keine Stimm-Embeddings, keine Diarisierung; getrennte WebRTC-Spuren mit verifizierter Sitzungsbindung; nicht zuordenbare Spuren werden transparent als `attribution_unknown: true` markiert. | **Vernachlässigbar** |
| **5** | **Unbeabsichtigte Erfassung von Teilnehmerkameras / Gesichtern** | Mittel × Hoch = **Hoch** | Fail-closed Keyframe-Sampler akzeptiert ausschließlich nachgewiesene Bildschirmfreigabe-Spuren (`MEET_ENABLE_KEYFRAMES=true`); Kamerafeeds und Eigenkachel werden verworfen; 1-Klick-Einzellöschung + 30-Tage-TTL. | **Vernachlässigbar** |
| **6** | **Transkriptionsfehler oder KI-Halluzination mit Falschzitat** | Mittel × Mittel = **Mittel** | Klickbare `[HH:MM:SS]`-Quellenbelege verknüpfen jede Entscheidung mit der wörtlichen Passage; 24-h-Audio-Hörprobe zur direkten Prüfung; klare visuelle Trennung von Wortprotokoll, KI-Zusammenfassung und eigenen Notizen; Ask AI verweigert unbelegte Antworten (`no_evidence`). | **Gering** |
| **7** | **Indirekte Prompt Injection mit Datenabfluss über das LLM** | Mittel × Hoch = **Hoch** | XML-Grenzen-Sanitisierung (`wrap_untrusted_data`), zustandslose JSON-Synthese ohne serverseitige Tool-Ausführung, deterministische URL- & Steuerzeichen-Bereinigung (siehe [Threat Model](../security-threat-model.md)). | **Gering** |
| **8** | **Mandantenübergreifender Zugriff oder weitergeleiteter Lese-Link** | Gering × Hoch = **Mittel** | Aufnahmebezogenes OIDC-RBAC (`can_access_recording`), Entra-ID-`nOAuth`-Schutz, einzelaufnahmebezogene HMAC-SHA256-Lese-Tokens mit rotierbarer Nonce, linklose Benachrichtigungsmails an Externe. | **Gering** |
| **9** | **Überprivilegierter externer KI-Agent via MCP** | Mittel × Hoch = **Hoch** | OAuth 2.1 PKCE mit expliziter Nutzerfreigabe, Standard-Lesescope (`mcp:read`), Opt-in-Schreibscope (`mcp:write`), nutzerbezogenes SQL-Scoping, Write-Rate-Limits, `meet.audit`-Logging und 1-Klick-Widerruf unter `/ui#view=mcp`. | **Gering** |
| **10** | **Kompromittierung gespeicherter Kalender-OAuth-Tokens oder überlange Speicherung** | Gering × Hoch = **Mittel** | Anwendungsverschlüsselung der Refresh-Tokens per dediziertem `MEET_ENCRYPTION_KEY`, Kubernetes-`NetworkPolicy`-Isolation, automatischer `retention_pass` (24 h / 30 d / 90 d) sowie jederzeitiges Trennen/Neuverbinden in der UI. | **Gering** |

**Gesamtbewertung Restrisiko:** Bei Umsetzung der eingebauten technischen Schutzmaßnahmen und der organisatorischen Rollout-Vorgaben verbleibt für die Rechte und Freiheiten der betroffenen Personen ein **geringes Restrisiko**. Eine vorherige Konsultation der Aufsichtsbehörde nach Art. 36 DSGVO ist damit nicht erforderlich.

### 3.5 Beteiligung & Freigabe (Art. 35 Abs. 2 DSGVO)

| Rolle | Name | Prüfdatum | Votum / Auflagen | Unterschrift |
| :--- | :--- | :--- | :--- | :--- |
| **Fachverantwortliche:r / Verantwortlicher** | `[Name]` | `[TT.MM.JJJJ]` | `[Freigegeben / Auflagen]` | |
| **Datenschutzbeauftragte:r (DSB)** | `[Name]` | `[TT.MM.JJJJ]` | `[Stellungnahme nach Art. 35 Abs. 2 DSGVO]` | |
| **Informationssicherheit (CISO / ISB)** | `[Name]` | `[TT.MM.JJJJ]` | `[Freigegeben / Auflagen]` | |
| **Betriebsrat / Personalrat (falls einschlägig)** | `[Name]` | `[TT.MM.JJJJ]` | `[Verweis auf BV / DV]` | |

---

## 4. Kopierfertige Datenschutzhinweise für Teilnehmende (Art. 13 & 14 DSGVO)

### 4.1 Kurzhinweis für Kalendereinladungen (Copy & Paste)

> **Hinweis zur Besprechungsprotokollierung (mAIstack meet):**
> Diese Besprechung kann mit unserem selbstgehosteten Protokoll-Assistenten **mAIstack meet** dokumentiert werden (`100 %` auf eigenen Servern; keine externe Transkriptions-Cloud, keine biometrischen Voiceprints, keine Aufnahme von Teilnehmerkameras).
> - **Jederzeit widersprechen:** Einfach **`no`** oder **`opt out`** in den Meeting-Chat schreiben — Ihre Stimme und geteilte Folien werden sofort ausgeschlossen und bereits erfasste Beiträge gelöscht.
> - **Vertrauliches pausieren:** Mit **`#pause`** im Chat schaltet der Assistent sofort auf *Off the Record* (`#weiter` / `#resume` setzt fort).
> - **Details & Löschfristen:** `https://[ihre-meet-domain]/privacy`

### 4.2 Mündliche Ansage zu Meeting-Beginn (ca. 20 Sekunden)

> *„Kurzer Transparenzhinweis vorab: Unser selbstgehosteter Protokoll-Assistent **mAIstack meet** nimmt heute auf unseren eigenen Servern zur Protokollführung teil — es werden keine Kameras aufgezeichnet und keine Stimmprofile angelegt. Wer nicht protokolliert werden möchte, schreibt einfach jederzeit **`no`** oder **`opt out`** in den Chat, dann werden die eigenen Beiträge sofort ausgeschlossen und gelöscht. Und bei vertraulichen Punkten kann jede Person jederzeit **`#pause`** in den Chat schreiben. Ist das für alle in Ordnung?“*

### 4.3 Vollständiger Datenschutzhinweis für Intranet / Datenschutzportal (Art. 13 & 14 DSGVO)

```markdown
## Datenschutzhinweis: Protokollierung von Online-Besprechungen mit mAIstack meet (Art. 13 & 14 DSGVO)

### 1. Verantwortlicher und Datenschutzbeauftragte:r
Verantwortlich für die Datenverarbeitung ist **[Name der Organisation, Anschrift, E-Mail]**.
Unsere:n Datenschutzbeauftragte:n erreichen Sie unter **[E-Mail / Anschrift DSB]**.

### 2. Zwecke der Verarbeitung und Rechtsgrundlage
Wir setzen den selbstgehosteten Protokoll-Assistenten **mAIstack meet** ein, um für Online-Besprechungen (Google Meet, Microsoft Teams, Cisco Webex, Zoom) sprechergenaue Wortprotokolle, optionale strukturierte Zusammenfassungen/Aufgabenlisten sowie optionale statische Standbilder von Bildschirmfreigaben zu erstellen.
- **Rechtsgrundlage:** [Art. 6 Abs. 1 lit. a DSGVO (freiwillige Einwilligung) / Art. 6 Abs. 1 lit. f DSGVO (berechtigtes Interesse an verlässlicher Projektdokumentation) / Betriebs- bzw. Dienstvereinbarung gem. Art. 88 DSGVO, § 26 Abs. 4 BDSG — bitte passend auswählen].
- **Keine Überwachung und keine Biometrie:** mAIstack meet zeichnet **keine** Teilnehmerkameras auf, erstellt **keine** biometrischen Stimmprofile (Voiceprints) und wird **nicht** zur Leistungs-, Verhaltens- oder Emotionsbewertung eingesetzt.

### 3. Kategorien verarbeiteter personenbezogener Daten
- Isolierte gesprochene Audiospuren während des Meetings (automatische Löschung nach **[24 Stunden]**);
- Wörtliche Transkripttexte mit Sprechernamen und Zeitstempeln;
- Meeting-Metadaten (Titel, Datum/Uhrzeit, Organisator:in, eingeladene Personen);
- Optionale statische PNG-Standbilder aktiver Bildschirmfreigaben (Teilnehmerkameras sind technisch ausgeschlossen);
- Optionale strukturierte Protokoll-Zusammenfassungen über **[selbstbetriebenes Ollama / freigegebenes LLM-Gateway]**.

### 4. Empfänger und Verarbeitungsort
Spracherkennung, Indizierung und Speicherung laufen ausschließlich auf **[unseren eigenen Servern / unserem EU-Kubernetes-Cluster in Deutschland/EU]**. Zugriff auf ein Protokoll erhalten ausschließlich Organisator:in und eingeladene Teilnehmende (sofern keine berechtigte Person aktiv einen schreibgeschützten Einzellink teilt). Es erfolgt keine Übermittlung von Besprechungs-Audio an externe Transkriptions-Clouds.

### 5. Speicherdauer
- Roh-Audioschnipsel zur Gegenprüfung: **[24 Stunden]**
- Wortprotokolle, Zusammenfassungen & Folien-Standbilder: **[30 Tage]**
- Aufnahme-Metadaten: **[90 Tage]**
- Eine vorzeitige Löschung ist jederzeit per Chat-Widerspruch (`no` / `opt out`) oder Löschanfrage möglich.

### 6. Ihre Rechte (Art. 15–22 DSGVO) und Live-Steuerung
- **Sofortiger Widerspruch im Gespräch:** Schreiben Sie jederzeit `no` oder `opt out` in den Meeting-Chat, um die Erfassung Ihrer Stimme und Folien sofort zu stoppen und bereits erfasste Beiträge zu löschen.
- **Off-the-Record-Pause:** Schreiben Sie `#pause` in den Meeting-Chat (`#weiter` / `#resume` zum Fortsetzen).
- **Gesetzliche Rechte:** Sie haben das Recht auf Auskunft (Art. 15), Berichtigung (Art. 16), Löschung (Art. 17), Einschränkung der Verarbeitung (Art. 18), Datenübertragbarkeit (Art. 20), Widerspruch (Art. 21) sowie jederzeitigen Widerruf einer Einwilligung mit Wirkung für die Zukunft (Art. 7 Abs. 3). Zudem besteht ein Beschwerderecht bei einer Datenschutz-Aufsichtsbehörde (Art. 77 DSGVO).
```
