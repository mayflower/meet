# EU AI Act Mapping & Works Council (*Betriebsrat* / *Personalrat*) Brief — mAIstack meet

---

## 1. EU AI Act (Regulation (EU) 2024/1689) Classification

| Aspect | Classification for Self-Hosted mAIstack meet | Technical Evidence in mAIstack meet |
| :--- | :--- | :--- |
| **Role of the operating organization** | **Deployer** when running open-weight local models (Qwen3-ASR, Parakeet ONNX, Ollama) on own infrastructure without placing a modified AI system on the market under own name. | Local inference in [`services/asr/app.py`](../../services/asr/app.py) and [`services/meeting/src/meet/llm.py`](../../services/meeting/src/meet/llm.py). |
| **Prohibited practices (Art. 5)** | **Not applicable / technically excluded.** mAIstack meet performs **no** emotion recognition in the workplace, **no** biometric categorization, and **no** social scoring. | Pure verbatim speech-to-text + optional neutral meeting summary; zero sentiment/emotion classifiers or biometric voiceprints. |
| **High-risk AI (Annex III)** | **Out of scope** for general meeting minutes/protocols — **provided** operators do not repurpose transcripts for automated HR recruitment screening, performance evaluation, or employee monitoring. | Recommend anchoring purpose limitation (*Zweckbindung*) in internal usage policy / *Betriebsvereinbarung*. |
| **Transparency obligations (Art. 50)** | **Supported by design:** participants are explicitly notified before and throughout recording that an AI transcription assistant is present, and AI-generated summaries are clearly separated from verbatim transcript quotes and user notes. | Live `1280×720` video tile ([`video-tile.ts`](../../worker/runtime/video-tile.ts)), localized chat intro ([`routes/attempts.py`](../../services/meeting/src/meet/routes/attempts.py)), `/privacy` notice ([`ui.py`](../../services/meeting/src/meet/ui.py)), distinct UI/export sections for verbatim transcript vs. AI summary. |
| **AI literacy (Art. 4)** | Operator organizational duty: inform staff about how mAIstack meet works, how to verify citations (clickable timestamps + 24h audio snippet playback), and how to use `no` / `opt out` and `#pause` / `#resume`. | Built-in interactive 2-step onboarding + `/privacy` guide in 30 languages. |

---

## 2. Kurzblatt für Betriebsrat / Personalrat (*Was mAIstack meet technisch garantiert NICHT tut*)

Dieses Kurzblatt fasst die prüfbaren technischen Leitplanken für Mitbestimmungsgespräche (z. B. § 87 Abs. 1 Nr. 6 BetrVG) zusammen:

| Frage aus dem Gremium | Technische Garantie in mAIstack meet | Prüfpunkt im Quellcode |
| :--- | :--- | :--- |
| **„Hört das Tool heimlich oder unsichtbar mit?“** | **Nein.** mAIstack meet tritt sichtbar als eigener Teilnehmer mit dem Namen der einladenden Person bei (z. B. `mAIstack meet (Name)`), wartet im Warteraum auf Einlass, zeigt eine `1280×720`-Status-Kachel und postet einen Chat-Hinweis inkl. `/privacy`-Link. | [`video-tile.ts`](../../worker/runtime/video-tile.ts), [`routes/attempts.py`](../../services/meeting/src/meet/routes/attempts.py) |
| **„Werden Gesichter oder Kameras aufgezeichnet?“** | **Nein.** Teilnehmer-Kameras werden niemals aufgezeichnet. Selbst bei aktivierten Folien-Snapshots (`MEET_ENABLE_KEYFRAMES=true`) prüft der Sampler fail-closed ausschließlich auf echte Bildschirmfreigaben; Kamera-Feeds werden verworfen. | [`keyframe-sampler.ts`](../../worker/src/keyframe-sampler.ts) |
| **„Werden biometrische Stimmprofile angelegt?“** | **Nein.** Sprecher werden ausschließlich über getrennte WebRTC-Empfangsspuren der Konferenzsitzung zugeordnet — niemals über Voiceprints oder biometrische Stimm-Embeddings. Fehlt eine Sitzungszuordnung, weist mAIstack meet transparent `attribution_unknown: true` aus, statt zu raten. | [`capture.ts`](../../worker/src/capture.ts), [`exports.py`](../../services/meeting/src/meet/exports.py) |
| **„Kann jede Person einzeln widersprechen?“** | **Ja, sofort im laufenden Gespräch.** Ein kurzes `no` oder `opt out` im Meeting-Chat stoppt Audio- und Folien-Erfassung dieser Person sofort und löscht bereits erfasste Segmente, Audioschnipsel und Folien dieser Person aus Datenbank und Objektspeicher. | [`meet-page.ts`](../../worker/src/meet-page.ts), [`processing.py`](../../services/meeting/src/meet/processing.py) |
| **„Können vertrauliche Abschnitte pausiert werden?“** | **Ja.** `#pause` im Chat nullt das Audio unmittelbar im Arbeitsspeicher des Workers, stoppt Folien-Snapshots und färbt die Videokachel gut sichtbar bernsteinfarben (**OFF THE RECORD**), bis `#resume` geschrieben wird. | [`capture.ts`](../../worker/src/capture.ts), [`video-tile.ts`](../../worker/runtime/video-tile.ts) |
| **„Fließen Daten in US-KI-Clouds oder Modelltraining?“** | **Nein.** Spracherkennung (Qwen3-ASR / Parakeet ONNX) und optionale Zusammenfassung (Ollama) laufen vollständig auf der eigenen Infrastruktur; kein Training mit Gesprächsdaten. | [`services/asr/app.py`](../../services/asr/app.py), [`networkpolicies.yaml`](../../charts/meet/templates/networkpolicies.yaml) |
| **„Bleiben Roh-Audioaufnahmen dauerhaft liegen?“** | **Nein.** Roh-Audio wird standardmäßig nach **24 Stunden** automatisch und unwiderruflich gelöscht (`MEET_AUDIO_RETENTION_HOURS=24`); Protokolle und Metadaten unterliegen konfigurierbaren Löschfristen (`retention_pass`) und können jederzeit manuell gelöscht werden (`DELETE /v1/recordings/{id}`). | [`retention.py`](../../services/meeting/src/meet/retention.py), [`routes/recordings.py`](../../services/meeting/src/meet/routes/recordings.py) |
| **„Gibt es Mitarbeiter-Scores, Emotionserkennung oder Verhaltensanalysen?“** | **Nein.** mAIstack meet erstellt ausschließlich sachliche Gesprächsprotokolle (Transkript, optional Zusammenfassung/Beschlüsse/Aufgaben) und berechnet keinerlei Produktivitäts-, Stimmungs- oder Leistungsbewertungen. | [`summary.py`](../../services/meeting/src/meet/summary.py), [`exports.py`](../../services/meeting/src/meet/exports.py) |
