# Enterprise Compliance- & Datenschutz-Paket — mAIstack meet

**[English](README.md) · Deutsch**

> [!NOTE]
> Dieses Compliance-Paket stellt prüfbare technische Nachweise, gesetzlich strukturierte Vorlagen und Muster-Bausteine bereit, um Prüfungen durch **Datenschutzbeauftragte (DSB)**, **Informationssicherheit (CISO / InfoSec)**, **Rechtsabteilung** sowie **Betriebs- bzw. Personalräte** zu beschleunigen.
> Es handelt sich um technische und organisatorische Arbeitsvorlagen — keine Rechtsberatung — und sollte vor Produktivbetrieb an die jeweilige Rechtsgrundlage, interne Richtlinien und geltendes Mitbestimmungsrecht angepasst werden.

---

## Dokumente in diesem Paket (Zweisprachig DE / EN)

| Dokument (Deutsch) | Document (English) | Zielgruppe | Inhalt & Rechtsrahmen |
| :--- | :--- | :--- | :--- |
| **[DSGVO-Paket: VVT, TOMs, DSFA & Hinweise](gdpr-dpia-toms.de.md)** | **[GDPR Pack: RoPA, TOMs, DPIA & Notices](gdpr-dpia-toms.md)** | DSB, Recht, InfoSec | Kopierfertiger **Art.-30-VVT**-Eintrag, vollständiger **Art.-32-TOM-Katalog** (nach Standard-Datenschutzmodell SDM) mit Quellcode- & Helm-Referenzen, vollständige **Art.-35-DSFA-Vorlage** (Datenflussdiagramm, Erforderlichkeit & Alternativenprüfung, Betroffenenrechte Art. 12–22, 10-Szenarien-Risikomatrix, Freigabeblock) sowie **Art.-13/14-Musterhinweise** (Kalendereinladung, mündliche Ansage, Intranet-Volltext). |
| **[EU-AI-Act & Betriebsrat-/Personalrat-Paket](eu-ai-act-and-works-council.de.md)** | **[EU AI Act & Works Council Brief](eu-ai-act-and-works-council.md)** | Recht, KI-Governance, Betriebsrat / Personalrat | Vollständige Einordnung nach **VO (EU) 2024/1689 (EU AI Act)** (Rollen, Art. 4, 5, 6, Anhang III, Art. 50, Art. 53 Abs. 2), 10-Punkte-Garantieblatt (*„Was mAIstack meet technisch garantiert NICHT tut“*) sowie 10 kopierfertige **Muster-Paragrafen für eine Betriebs- bzw. Dienstvereinbarung** (§ 87 Abs. 1 Nr. 6 BetrVG / BPersVG). |
| **[Security Threat Model](../security-threat-model.md)** *(EN)* | **[Security Threat Model](../security-threat-model.md)** | CISO, AppSec, Red Team | 7-Schichten-CSA/OWASP-MAESTRO-Architekturmapping, OWASP Agentic AI Threats (T1–T15), schichtübergreifende Angriffsketten und OWASP-AIVSS-v0.8-Risikoregister. |
| **[Produktionsbetrieb & Zero-Egress](../operations.md)** *(EN)* | **[Production Operations & Zero-Egress](../operations.md)** | SRE, Plattform-Betrieb | PostgreSQL-/S3-Backup & Restore, Schlüsselrotation (`MEET_ENCRYPTION_KEY`, `MEET_API_TOKEN`), Alembic-Sicherheit und Kubernetes-`NetworkPolicy`-Zero-Egress-Profile. |
| **[Drittanbieter- & KI-Modell-Hinweise](../../THIRD_PARTY_NOTICES.md)** *(EN)* | **[Third-Party & AI Model Notices](../../THIRD_PARTY_NOTICES.md)** | Recht, OSPO, Einkauf | Lizenzübersicht aller Laufzeit- und KI-Modell-Komponenten (AGPL-3.0, Apache-2.0, MIT, CC-BY-4.0), CycloneDX-SBOM-Attestierungen und CI-Lizenzprüfung. |
| **[Security Policy & Artefakt-Verifikation](../../SECURITY.md)** *(EN + RFC 9116)* | **[Security Policy & Artifact Verification](../../SECURITY.md)** | InfoSec, SOC, Audit | Koordinierte Schwachstellenmeldung, `/.well-known/security.txt`, Sigstore Cosign, SLSA Build Provenance und `gh attestation verify`-Prüfbefehle. |

---

## Prüfbare Privacy-by-Design-Garantien (im Quellcode nachweisbar)

Jede datenschutzrechtliche Aussage in diesem Paket korrespondiert direkt mit offen einsehbarem Quellcode (AGPL-3.0) und sicheren Standardwerten:

1. **100 % selbstbetriebene Sprach- & KI-Verarbeitung:** Lokales **Qwen3-ASR 1.7B** (30 Sprachen, GPU) oder **Parakeet TDT 0.6B v3 ONNX** (25 europäische Sprachen, CPU/GPU) in [`services/asr/app.py`](../../services/asr/app.py), lokale CPU-INT8-ONNX-Hybrid-RAG-Embeddings in [`services/meeting/src/meet/rag.py`](../../services/meeting/src/meet/rag.py) und optionales selbstbetriebenes **Ollama** (oder ein vom Betreiber freigegebenes OpenAI-kompatibles Gateway) in [`services/meeting/src/meet/llm.py`](../../services/meeting/src/meet/llm.py).
2. **Keine biometrischen Voiceprints und keine Stimm-Diarisierung:** Die Sprecherzuordnung erfolgt ausschließlich über physisch getrennte WebRTC-Empfangsspuren (`RTCRtpReceiver`) der jeweiligen Teilnehmersitzung ([`worker/src/capture.ts`](../../worker/src/capture.ts), [`worker/src/meet-page.ts`](../../worker/src/meet-page.ts)). Fehlt eine belastbare Sitzungszuordnung, weist mAIstack meet transparent `attribution_unknown: true` aus, statt Namen zu raten.
3. **Fail-closed Kamera-Ausschluss:** Selbst bei aktivierten Bildschirmfreigabe-Standbildern (`MEET_ENABLE_KEYFRAMES=true`) werden Teilnehmerkameras sowie die eigene Videokachel strikt fail-closed verworfen ([`worker/src/keyframes.ts`](../../worker/src/keyframes.ts)); ausgehender Mikrofonzugriff des Workers wird browserseitig blockiert.
4. **Sichtbare Präsenz & dynamische `/privacy`-Seite in 30 Sprachen:** mAIstack meet tritt sichtbar als benannter Teilnehmer (`mAIstack meet (<Einladende Person>)`) bei, sendet eine `1280×720`-Live-Status-/Befehlskachel ([`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts)) und postet einen lokalisierten Chat-Hinweis mit direktem Link auf die dynamisch generierte `/privacy`-Seite ([`services/meeting/src/meet/ui.py`](../../services/meeting/src/meet/ui.py)), die automatisch aktive Löschfristen, Folienmodus und ggf. konfigurierte externe LLM-Endpunkte ausweist.
5. **Sofortiger Widerspruch (`no` / `opt out`) & Off-the-Record-Pause (`#pause`):** Ein kurzes `no` oder `opt out` im Meeting-Chat stoppt die Erfassung der betreffenden Person unmittelbar und löscht bereits gespeicherte Segmente, Audioschnipsel, Folien-Keyframes und RAG-Chunks aus PostgreSQL und S3. `#pause` nullt laufendes PCM-Audio im Arbeitsspeicher des Workers, pausiert die Folienerfassung und schaltet die Videokachel deutlich sichtbar bernsteinfarben auf **OFF THE RECORD**, bis `#resume` / `#weiter` erfolgt.
6. **Kurze automatische Löschfristen & 1-Klick-Löschung:** Roh-Audioschnipsel verfallen standardmäßig nach **24 Stunden** (`MEET_AUDIO_RETENTION_HOURS=24`), Transkripte und Folien-Keyframes nach **30 Tagen** (`MEET_TRANSCRIPT_RETENTION_DAYS=30`) und Metadaten nach **90 Tagen** (`MEET_METADATA_RETENTION_DAYS=90`) — automatisch durchgesetzt über [`retention_pass`](../../services/meeting/src/meet/retention.py) sowie jederzeit manuell via `DELETE /v1/recordings/{id}`.
7. **Kryptografisch prüfbare Lieferkette:** Alle Container-Images (`ghcr.io/mayflower/meet-*`) und das OCI-Helm-Chart (`oci://ghcr.io/mayflower/charts/meet`) sind schlüssellos mit **Sigstore Cosign** signiert, tragen **SLSA-Build-Provenance**- sowie **CycloneDX-SBOM**-Attestierungen und werden fortlaufend durch CodeQL, Semgrep, Trivy, Gitleaks, Zizmor, Schemathesis und OpenSSF Scorecard geprüft.

---

## Rollout-Checkliste für Betreiber vor dem Produktivbetrieb

Vor der produktiven Freigabe von mAIstack meet sollten Betreiber diese 10 Punkte abhaken:

- [ ] **1. Rechtsgrundlage & VVT:** [Art.-30-VVT-Vorlage](gdpr-dpia-toms.de.md#1-verarbeitungsverzeichnis-baustein-vvt--art-30-dsgvo) mit Angaben zum Verantwortlichen und DSB vervollständigen.
- [ ] **2. DSFA & DSB-Stellungnahme:** [Art.-35-DSFA](gdpr-dpia-toms.de.md#3-datenschutz-folgenabschätzung-dsfa--art-35-dsgvo) prüfen und gemeinsam mit dem DSB dokumentiert freigeben (im Beschäftigtenkontext regelmäßig erforderlich).
- [ ] **3. Beteiligung Betriebsrat / Personalrat:** [EU-AI-Act- & Betriebsrats-Paket](eu-ai-act-and-works-council.de.md) übergeben und Muster-Bausteine der Betriebs-/Dienstvereinbarung (§ 87 Abs. 1 Nr. 6 BetrVG / BPersVG) vor Rollout abstimmen.
- [ ] **4. Eigener Verschlüsselungsschlüssel:** Dedizierten `MEET_ENCRYPTION_KEY` (getrennt von `MEET_API_TOKEN`) zur Verschlüsselung von OAuth2-Kalendertokens setzen.
- [ ] **5. Authentifizierung & Domain-Allowlist:** OIDC / Microsoft Entra ID / Google Sign-In mit expliziter `MEET_OIDC_ALLOWED_DOMAINS`-Beschränkung (und `MEET_ENTRA_AUTH_TENANT_ID` im Single-Tenant-Modus) aktivieren.
- [ ] **6. Löschfristen abstimmen:** `MEET_AUDIO_RETENTION_HOURS` (Standard `24`), `MEET_TRANSCRIPT_RETENTION_DAYS` (Standard `30`) und `MEET_METADATA_RETENTION_DAYS` (Standard `90`) mit internen Aufbewahrungsfristen abgleichen.
- [ ] **7. KI-Verarbeitungsgrenze festlegen:** Prüfen, ob Zusammenfassungen/Ask AI zu 100 % lokal (`MEET_OLLAMA_URL`) oder über ein AVV-abgedecktes OpenAI-kompatibles Gateway (`MEET_OPENAI_BASE_URL`) laufen — oder `MEET_ENABLE_LLM_SUMMARY=false` für reine Wortprotokolle belassen.
- [ ] **8. Netzwerkabschottung:** `networkPolicies.enabled: true` in `charts/meet` belassen und `meet-asr` nach Modell-Caching optional vollständig ohne Internet-Egress betreiben (siehe [`docs/operations.md`](../operations.md)).
- [ ] **9. Transparenzseite prüfen:** Kontrollieren, dass `https://<ihre-domain>/privacy` die reale Laufzeitkonfiguration korrekt ausweist (oder `MEET_PRIVACY_URL` auf das eigene Datenschutzportal setzen).
- [ ] **10. KI-Kompetenz & Teilnehmerhinweis (EU AI Act Art. 4 & Art. 50):** [Einladungs- und Ansage-Vorlagen](gdpr-dpia-toms.de.md#4-kopierfertige-datenschutzhinweise-für-teilnehmende-art-13--14-dsgvo) an Meeting-Organisatorinnen und -Organisatoren verteilen.
