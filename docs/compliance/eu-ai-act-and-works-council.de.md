# EU-AI-Act-Einordnung & Betriebsrat-/Personalrat-Paket — mAIstack meet

**[English](eu-ai-act-and-works-council.md) · Deutsch** · [Compliance-Übersicht](README.de.md)

*Technisch-regulatorische Einordnung, prüfbares Garantieblatt und Muster-Paragrafen für eine Betriebs- bzw. Dienstvereinbarung bei selbstgehostetem Einsatz von **mAIstack meet**. Unterstützt KI-Governance, Rechtsabteilung, Datenschutzbeauftragte (DSB) sowie Betriebs- und Personalräte.*

---

## 1. Einordnung nach EU AI Act (Verordnung (EU) 2024/1689)

| Regelungsbereich | Einordnung für selbstgehostetes mAIstack meet | Technischer & organisatorischer Nachweis |
| :--- | :--- | :--- |
| **Rolle der betreibenden Organisation (Art. 3 Nr. 3–4, Art. 25)** | **Betreiber (*Deployer*)**, solange Open-Weight-Modelle (`Qwen3-ASR`, `Parakeet TDT v3 ONNX`, lokales `Ollama`) intern auf eigener Infrastruktur genutzt werden, ohne ein modifiziertes KI-System unter eigenem Namen in Verkehr zu bringen oder die Zweckbestimmung wesentlich in einen Hochrisiko-Anwendungsfall umzuwidmen. | Lokale Inferenz in [`services/asr/app.py`](../../services/asr/app.py) und [`services/meeting/src/meet/llm.py`](../../services/meeting/src/meet/llm.py); kein Fine-Tuning auf Beschäftigtendaten. |
| **Verbotene KI-Praktiken (Art. 5 — anwendbar seit 2. Februar 2025)** | **Nicht einschlägig / technisch ausgeschlossen.** mAIstack meet betreibt **keine** Emotionserkennung am Arbeitsplatz (Art. 5 Abs. 1 lit. f), **keine** biometrische Kategorisierung (Art. 5 Abs. 1 lit. g), **kein** Social Scoring (Art. 5 Abs. 1 lit. c) und **kein** ungezieltes Auslesen von Gesichtsbildern (Art. 5 Abs. 1 lit. e). | Reine Wortprotokollierung + optionale sachliche Zusammenfassung; keinerlei Emotions-/Stimmungs-Klassifikatoren, keine Voiceprints, fail-closed Kamera-Ausschluss ([`keyframes.ts`](../../worker/src/keyframes.ts)). |
| **Abgrenzung zu Hochrisiko-KI (Art. 6 & Anhang III Nr. 4 — Beschäftigung / HR)** | **Kein Hochrisiko-System nach Anhang III** bei regulärer Besprechungsprotokollierung, Projektdokumentation und Wissenssuche — **unter der zwingenden Bedingung**, dass Betreiber Transkripte oder Zusammenfassungen nicht für automatisiertes Bewerber-Screening, Beförderungs-/Kündigungsentscheidungen, Arbeitszuweisung oder Leistungs-/Verhaltensbewertung zweckentfremden. | Klare Zweckbindung und Beweisverwertungsverbot in interner Richtlinie bzw. Betriebs-/Dienstvereinbarung verankern (siehe [Abschnitt 3](#3-muster-eckpunkte-für-eine-betriebs--bzw-dienstvereinbarung)). |
| **Transparenzpflichten (Art. 50 — anwendbar ab 2. August 2026)** | **Durch Technikgestaltung unterstützt:**<br/>• **Art. 50 Abs. 1 (Hinweis auf KI-Interaktion):** Alle Teilnehmenden werden vor und während der gesamten Aufnahme sichtbar über die Anwesenheit des KI-Protokollassistenten informiert.<br/>• **Art. 50 Abs. 2 / Abs. 4 (Kennzeichnung KI-generierter Inhalte):** KI-Zusammenfassungen und Ask-AI-Antworten sind eindeutig gekennzeichnet und visuell von wörtlichen Transkriptzitaten und eigenen Notizen getrennt — inkl. klickbarer `[HH:MM:SS]`-Quellenanker. | Sichtbarer Teilnehmer (`mAIstack meet (<Einladende Person>)`), Live-`1280×720`-Videokachel ([`video-tile.ts`](../../worker/runtime/video-tile.ts)), lokalisierter Chat-Hinweis ([`routes/attempts.py`](../../services/meeting/src/meet/routes/attempts.py)), dynamische `/privacy`-Seite in 30 Sprachen ([`ui.py`](../../services/meeting/src/meet/ui.py)), getrennte UI-/Markdown-Abschnitte für KI-Zusammenfassung und Wortprotokoll. |
| **KI-Kompetenz (Art. 4 — anwendbar seit 2. Februar 2025)** | **Organisatorische Betreiberpflicht:** Sicherstellen, dass Organisator:innen und Beschäftigte wissen, was mAIstack meet leistet (und nicht leistet), wie Zitate über `[HH:MM:SS]`-Anker und 24-h-Hörproben gegengeprüft werden, welche ASR-/LLM-Fehlergrenzen bestehen und wie `no` / `opt out` sowie `#pause` / `#resume` genutzt werden. | Integriertes 2-Schritte-UI-Onboarding, lokalisierte `/privacy`-Anleitung (30 Sprachen) und [Vorlagen für Teilnehmenden-Hinweise](gdpr-dpia-toms.de.md#4-kopierfertige-datenschutzhinweise-für-teilnehmende-art-13--14-dsgvo). |
| **Open-Weight- & GPAI-Kontext (Art. 53 Abs. 2)** | Lokale Sprachmodelle (`Qwen3-ASR 1.7B` Apache-2.0, `Parakeet TDT 0.6B v3 ONNX` CC-BY-4.0) und optionales lokales `Ollama` laufen ausschließlich auf eigener Infrastruktur mit gepinnten Modellrevisionen (`MEET_ASR_MODEL_REVISION`). Wird ein kommerzielles externes LLM-Gateway (`MEET_OPENAI_BASE_URL`) aktiviert, sind Art.-53-Konformität und AVV des Anbieters zu prüfen. | [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md), [`services/asr/app.py`](../../services/asr/app.py), [`docs/configuration.md`](../configuration.md). |

---

## 2. Kurzblatt für Betriebsrat / Personalrat (*Was mAIstack meet technisch garantiert NICHT tut*)

Vorbereitet für Mitbestimmungsgespräche nach **§ 87 Abs. 1 Nr. 6 BetrVG**, **§ 80 BPersVG** bzw. den Landespersonalvertretungsgesetzen. Jede Garantie ist im offenen Quellcode (GNU AGPL-3.0) unmittelbar nachprüfbar:

| Nr. | Typische Frage aus dem Gremium | Technische Garantie in mAIstack meet | Prüfpunkt im Quellcode / Manifest |
| :--- | :--- | :--- | :--- |
| **1** | **„Hört das Tool heimlich oder unsichtbar mit?“** | **Nein.** mAIstack meet tritt sichtbar als eigener Teilnehmer mit dem Namen der einladenden Person bei (`mAIstack meet (<Name>)`), wartet im Warteraum auf Einlass, zeigt eine `1280×720`-Status- und Befehlskachel und postet einen lokalisierten Chat-Hinweis inkl. `/privacy`-Link. | [`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts), [`routes/attempts.py`](../../services/meeting/src/meet/routes/attempts.py) |
| **2** | **„Werden Gesichter oder Teilnehmerkameras aufgezeichnet?“** | **Nein.** Teilnehmerkameras werden niemals aufgezeichnet. Selbst bei aktivierten Folien-Standbildern (`MEET_ENABLE_KEYFRAMES=true`) prüft der Sampler fail-closed ausschließlich auf verifizierte Bildschirmfreigabe-Spuren und verwirft Kamera-Feeds sowie die eigene Kachel. | [`worker/src/keyframes.ts`](../../worker/src/keyframes.ts) |
| **3** | **„Werden biometrische Stimmprofile (Voiceprints) angelegt?“** | **Nein.** Die Sprecherzuordnung erfolgt ausschließlich über physisch getrennte Pre-Mix-WebRTC-Empfangsspuren der Konferenzsitzung — niemals über Voiceprints, biometrische Stimm-Embeddings oder Mischton-Diarisierung. Fehlt eine Sitzungsbindung, weist mAIstack meet transparent `attribution_unknown: true` aus. | [`worker/src/capture.ts`](../../worker/src/capture.ts), [`exports.py`](../../services/meeting/src/meet/exports.py) |
| **4** | **„Kann jede Person einzeln im laufenden Call widersprechen?“** | **Ja, sofort und ohne das Meeting zu verlassen.** Ein kurzes `no` oder `opt out` (oder `stop` / `widerspruch`) im Meeting-Chat stoppt Audio- und Folien-Erfassung dieser Person auf der Stelle und löscht bereits gespeicherte Segmente, Audioschnipsel, Folien und RAG-Chunks aus PostgreSQL und S3. | [`worker/src/meet-page.ts`](../../worker/src/meet-page.ts), [`processing.py`](../../services/meeting/src/meet/processing.py) |
| **5** | **„Können vertrauliche Abschnitte pausiert werden?“** | **Ja.** `#pause` im Chat nullt laufendes PCM-Audio unmittelbar im Arbeitsspeicher des Workers, stoppt Folien-Snapshots und färbt die Videokachel gut sichtbar bernsteinfarben (**OFF THE RECORD**), bis `#resume` oder `#weiter` geschrieben wird. | [`worker/src/capture.ts`](../../worker/src/capture.ts), [`worker/runtime/video-tile.ts`](../../worker/runtime/video-tile.ts) |
| **6** | **„Fließt Beschäftigten-Audio in US-KI-Clouds oder Modelltraining?“** | **Nein (im lokalen Betrieb).** Spracherkennung (`Qwen3-ASR` / `Parakeet ONNX`), Hybrid-RAG-Embeddings (CPU-ONNX) und optionale Zusammenfassungen (`Ollama`) laufen zu 100 % auf eigener Infrastruktur ohne externe KI-Cloud und ohne Modelltraining. Ein optionales externes LLM-Gateway wird automatisch auf `/privacy` ausgewiesen. | [`services/asr/app.py`](../../services/asr/app.py), [`networkpolicies.yaml`](../../charts/meet/templates/networkpolicies.yaml), [`ui.py`](../../services/meeting/src/meet/ui.py) |
| **7** | **„Bleiben Roh-Audioaufnahmen dauerhaft liegen?“** | **Nein.** Roh-Audioschnipsel dienen ausschließlich der asynchronen Transkription und 24-Stunden-Gegenprüfung und werden standardmäßig nach **24 Stunden** automatisch und unwiderruflich gelöscht (`MEET_AUDIO_RETENTION_HOURS=24`). Transkripte/Keyframes verfallen standardmäßig nach **30 Tagen** (`retention_pass`) und lassen sich jederzeit sofort löschen (`DELETE /v1/recordings/{id}`). | [`retention.py`](../../services/meeting/src/meet/retention.py), [`routes/recordings.py`](../../services/meeting/src/meet/routes/recordings.py) |
| **8** | **„Gibt es Mitarbeiter-Scores, Emotionserkennung oder Verhaltensanalysen?“** | **Nein.** mAIstack meet erstellt ausschließlich sachliche Gesprächsprotokolle (Wortprotokoll, optional Zusammenfassung/Beschlüsse/Aufgaben). Es gibt **keinerlei** Stimmungs-, Emotions-, Engagement- oder Produktivitäts-Scores und kein personenbezogenes Auswertungs-Dashboard über Meetings hinweg. | [`summary.py`](../../services/meeting/src/meet/summary.py), [`exports.py`](../../services/meeting/src/meet/exports.py) |
| **9** | **„Können Vorgesetzte oder KI-Agenten fremde Meetings mitlesen?“** | **Nein.** Die aufnahmebezogene Zugriffskontrolle (`can_access_recording`) beschränkt Sichtbarkeit strikt auf Organisator:in und eingeladene Teilnehmende. Externe MCP-Agenten erfordern eine individuelle OAuth-2.1-Freigabe, starten im Lesemodus (`mcp:read`), sehen nur die eigenen Meetings der angemeldeten Person und sind per 1 Klick unter `/ui#view=mcp` widerrufbar. | [`oidc.py`](../../services/meeting/src/meet/oidc.py), [`mcp_oauth.py`](../../services/meeting/src/meet/mcp_oauth.py), [`mcp_server.py`](../../services/meeting/src/meet/mcp_server.py) |
| **10** | **„Kann das Gremium diese Zusagen eigenständig nachprüfen?“** | **Ja.** Der gesamte Quellcode ist unter GNU AGPL-3.0 offen einsehbar; Container-Images und Helm-Charts tragen verifizierbare **SLSA-Provenance**, **CycloneDX-SBOMs** und **Sigstore-Cosign**-Signaturen; strukturierte `meet.audit`-Logs und Kubernetes-`NetworkPolicy`-Manifeste ermöglichen wiederholbare technische Audits. | [`SECURITY.md`](../../SECURITY.md), [`audit.py`](../../services/meeting/src/meet/audit.py), [`docs/operations.md`](../operations.md) |

---

## 3. Muster-Eckpunkte für eine Betriebs- bzw. Dienstvereinbarung

*Anpassbare Regelungsbausteine für eine Betriebsvereinbarung (BV) nach § 87 Abs. 1 Nr. 6 BetrVG bzw. Dienstvereinbarung (DV) zum Einsatz von **mAIstack meet**.*

### § 1 Geltungsbereich und Zweckbindung
1. Diese Vereinbarung regelt Betrieb und Nutzung des selbstgehosteten Transkriptions- und Protokollsystems **mAIstack meet** für `[Unternehmen / Dienststelle / Standorte]`.
2. mAIstack meet dient ausschließlich der sachlichen Dokumentation von dienstlichen Besprechungen (Wortprotokolle, optionale strukturierte Zusammenfassungen, Beschlüsse, Aufgaben sowie optionale Bildschirmfreigabe-Standbilder) und der berechtigungsgeprüften internen Protokollsuche.
3. Jede Verarbeitung zu anderen Zwecken — insbesondere Personalbeurteilung, Bewerberauswahl oder arbeitsrechtliche Maßnahmen — ist unzulässig.

### § 2 Ausschluss der Leistungs- und Verhaltenskontrolle & Beweisverwertungsverbot
1. Daten aus mAIstack meet (Transkripte, Zusammenfassungen, Redeanteile, Audio-Hörproben, Folien, Metadaten oder Audit-Logs) dürfen **nicht** zur Leistungs-, Produktivitäts-, Verhaltens- oder Emotionskontrolle von Beschäftigten ausgewertet werden.
2. Daten, die unter Verstoß gegen Absatz 1 erhoben oder ausgewertet wurden, unterliegen einem strikten **Beweisverwertungsverbot** und dürfen nicht zur Begründung personeller Einzelmaßnahmen (z. B. Abmahnung, Versetzung, Kündigung, Zielerreichung) herangezogen werden.

### § 3 Transparenz und Freiwilligkeit
1. Eine verdeckte Aufzeichnung ist unzulässig. mAIstack meet darf nur mit aktiver Live-Status-Videokachel und automatischem Chat-Hinweis samt Link auf `/privacy` eingesetzt werden.
2. Die einladende Person weist bereits in der Kalendereinladung sowie mündlich zu Beginn der Besprechung auf den Einsatz von mAIstack meet hin.
3. Private Termine, vertrauliche Personalgespräche, Betriebs-/Personalratssitzungen, Gespräche mit Schwerbehindertenvertretung/Betriebsarzt sowie 1:1-Feedbackgespräche sind von einer automatischen Teilnahme ausgenommen (`auto-join` bleibt für 1:1- und Privattermine deaktiviert).

### § 4 Widerspruchsrecht im Gespräch (`no` / `opt out`) & Off-the-Record (`#pause`)
1. Jede beschäftigte oder externe Person kann der Protokollierung vor oder jederzeit während eines Gesprächs ohne Angabe von Gründen und ohne Nachteile widersprechen.
2. Mit der Eingabe von `no` oder `opt out` (bzw. `widerspruch`) im Meeting-Chat wird die Person sofort ausgeschlossen; bereits erfasste Audioschnipsel, Transkriptsegmente, geteilte Folien und Suchindex-Einträge dieser Person werden automatisch gelöscht.
3. Jede teilnehmende Person kann jederzeit per `#pause` im Chat den Modus *Off the Record* aktivieren; die Fortsetzung per `#resume` / `#weiter` erfolgt erst nach Abstimmung in der Runde.

### § 5 Verbot biometrischer Auswertung und Kameraaufzeichnung
1. Biometrische Stimmprofile (Voiceprints), Mischton-Diarisierung, Gesichtserkennung sowie Emotions- oder Stimmungsanalysen sind technisch ausgeschlossen und bleiben dauerhaft untersagt.
2. Teilnehmerkameras dürfen zu keinem Zeitpunkt aufgezeichnet werden. Soweit Bildschirmfreigabe-Standbilder (`MEET_ENABLE_KEYFRAMES=true`) aktiviert sind, werden ausschließlich statische Snapshots verifizierter Präsentationsspuren gespeichert; Einzelfolien können jederzeit gelöscht werden.

### § 6 Betriebsort, KI-Verarbeitung und Löschfristen
1. Spracherkennung (`Qwen3-ASR` / `Parakeet ONNX`), Suchindex, Datenbank und Objektspeicher werden ausschließlich auf `[eigener Infrastruktur in Deutschland / der EU]` betrieben.
2. Optionale KI-Zusammenfassungen und Ask-AI-Abfragen erfolgen über `[selbstbetriebenes Ollama / das in Anlage A freigegebene LLM-Gateway]`. Ein Wechsel zu einem externen KI-Anbieter bedarf der vorherigen Mitbestimmung und schriftlichen Zustimmung des Betriebsrats/Personalrats.
3. Folgende Höchstspeicherfristen werden technisch automatisiert durchgesetzt:
   - Isolierte Roh-Audioschnipsel zur Gegenprüfung: **`24 Stunden`** (`MEET_AUDIO_RETENTION_HOURS=24`)
   - Transkripte, Zusammenfassungen, RAG-Chunks & Folien-Standbilder: **`[30] Tage`** (`MEET_TRANSCRIPT_RETENTION_DAYS=30`)
   - Aufnahme-Metadaten: **`[90] Tage`** (`MEET_METADATA_RETENTION_DAYS=90`)

### § 7 Zugriffsrechte, Teilen und MCP-Anbindung
1. Zugriff auf Aufnahmen und Protokolle erhalten ausschließlich Organisator:in und eingeladene Teilnehmende per Unternehmens-SSO (`OIDC` / `Entra ID`). Systemadministratoren greifen nur bei dokumentierten Wartungs- oder Störungsfällen auf Produktivdaten zu.
2. Schreibgeschützte Lese-Links (`meet-read-…`) dürfen nur an Personen mit berechtigtem dienstlichem Anlass weitergegeben werden.
3. Die Anbindung von KI-Clients über den OAuth-2.1-MCP-Server (`/mcp`) ist freiwillig, erfordert eine persönliche Freigabe, startet im Lesemodus (`mcp:read`) und bleibt strikt auf die eigenen Besprechungen der angemeldeten Person beschränkt.

### § 8 Protokollierung, Audits und Kontrollrechte des Gremiums
1. Sicherheitsrelevante Vorgänge werden strukturiert im `meet.audit`-Log protokolliert — ohne Klartext-Transkripte, Ask-AI-Fragen oder Zugangsdaten.
2. Der Betriebsrat/Personalrat hat das Recht, die produktive Konfiguration (`charts/meet`-Values, `NetworkPolicy`, Löschfristen, aktiver LLM-Status auf `/privacy`) einzusehen, Audit-Auswertungen anzufordern und bei Bedarf Sachverständige gem. § 80 Abs. 3 BetrVG hinzuzuziehen.

### § 9 Unterrichtung und KI-Kompetenz (Art. 4 EU AI Act)
1. Vor Produktivstart erhalten alle Beschäftigten eine kompakte Einweisung zu Funktionsweise, technischen Grenzen (mögliche ASR-/LLM-Ungenauigkeiten, Prüfmöglichkeit über `[HH:MM:SS]`-Belege) sowie zur Nutzung von `no` / `opt out` und `#pause`.

### § 10 Inkrafttreten, Evaluation und Kündigung
1. Diese Vereinbarung tritt am `[Datum]` in Kraft.
2. Nach `[6 / 12] Monaten` evaluieren Arbeitgeber/Dienststelle und Gremium gemeinsam den Praxiseinsatz.
3. Die Vereinbarung kann mit einer Frist von `[3 Monaten]` gekündigt werden; die gesetzliche Nachwirkung bleibt unberührt, soweit zwingend vorgeschrieben.

---

## 4. Checkliste für das Mitbestimmungs- & Rollout-Verfahren

- [ ] **1. Prüfdossier zusammenstellen:** Dieses Paket gemeinsam mit dem [DSGVO-Paket (VVT, TOMs, DSFA)](gdpr-dpia-toms.de.md) und dem [Security Threat Model](../security-threat-model.md) an DSB und Betriebs-/Personalrat übergeben.
- [ ] **2. Live-Demo vorbereiten:** Sichtbaren Warteraum-Beitritt, `1280×720`-Horizon-Videokachel, Live-`#pause` (bernsteinfarbener *Off-the-Record*-Modus), Live-`no`/`opt out`-Sofortlöschung und `/privacy`-Seite vorführen.
- [ ] **3. Anlage A (Konfigurationssteckbrief) beifügen:** Konkrete Werte für `MEET_ASR_BACKEND`, `MEET_ENABLE_LLM_SUMMARY`, `MEET_OLLAMA_URL` / `MEET_OPENAI_BASE_URL`, `MEET_ENABLE_KEYFRAMES`, Löschfristen und `NetworkPolicy`-Status dokumentieren.
- [ ] **4. Lieferketten-Nachweis optional beilegen:** Ausgabe von `cosign verify` und `gh attestation verify` für das eingesetzte Release-Tag zur Akte nehmen.
- [ ] **5. Art.-4-Unterweisung ausrollen:** Kurzanleitung und [Einladungshinweis-Vorlagen](gdpr-dpia-toms.de.md#4-kopierfertige-datenschutzhinweise-für-teilnehmende-art-13--14-dsgvo) vor Aktivierung der Kalender-Synchronisation verteilen.
