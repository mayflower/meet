# Third-Party Software & AI Model Notices (mAIstack meet)

**mAIstack meet** is licensed under the **GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)** — see [`LICENSE`](LICENSE).

Complete, machine-readable **CycloneDX SBOMs** (`sbom-meet-{meeting,worker,asr,asr-cpu}.cdx.json`) enumerating every OS package, Python wheel, and npm dependency are generated automatically for every published container image, attached as GitHub Artifact Attestations, and included as downloadable assets on every tagged [GitHub Release](https://github.com/mayflower/meet/releases).

## Core Runtime & Infrastructure Components

| Component | Usage in mAIstack meet | Upstream License |
| :--- | :--- | :--- |
| **Python 3.14 / FastAPI / Starlette / Pydantic / SQLAlchemy / Alembic** | Meeting API, scheduler, controller, exports, MCP server (`services/meeting`) | PSF / MIT |
| **Model Context Protocol Python SDK (`mcp`)** | Authenticated OAuth 2.1 Streamable HTTP `/mcp` server | MIT |
| **Node.js 26 / TypeScript / Playwright / Chromium** | Ephemeral conference browser worker (`worker`) | MIT / Apache-2.0 / BSD-3-Clause |
| **React / TanStack Query / Tailwind CSS / Lucide / Astryx** | Embedded Web-UI (`worker/src/ui`) | MIT / ISC |
| **libsamplerate-js** | Browser-side PCM16 16 kHz resampling AudioWorklet | BSD-2-Clause |
| **Webex Meetings Web SDK (`@webex/webrtc-core` / `webex`)** | Optional Cisco Webex Service App SDK mode | MIT / Cisco SDK terms |
| **PostgreSQL 17** | System of record & optional `pgvector` RAG store | PostgreSQL License |
| **RustFS / S3-compatible object storage** | Short-lived raw audio chunks (24h) and screen-share keyframes | Apache-2.0 |

## Speech Recognition & Embedding Models (Self-Hosted)

Models are downloaded at runtime into the operator's own cache volume (never bundled inside the repository) and remain governed by their respective upstream licenses:

| Model | Role | Default Identifier | Upstream License |
| :--- | :--- | :--- | :--- |
| **Qwen3-ASR 1.7B** | Default GPU speech-to-text backend (30 languages) | `Qwen/Qwen3-ASR-1.7B-hf` | Apache-2.0 |
| **NVIDIA Parakeet TDT 0.6B v3 (ONNX)** | Fast CPU & GPU speech-to-text backend (25 European languages, via `onnx-asr`) | `istupakov/parakeet-tdt-0.6b-v3-onnx` | CC-BY-4.0 (model weights) / MIT (`onnx-asr`) |
| **Silero VAD** | Voice activity detection for segmentation (`services/meeting`) | Bundled via `silero-vad` / ONNX | MIT |
| **Multilingual E5 Small** *(optional)* | Local hybrid-RAG embeddings (`MEET_RAG_EMBEDDING_MODEL`) | `intfloat/multilingual-e5-small` | MIT |
| **Ollama / OpenAI-compatible LLM** *(optional)* | Local meeting summaries & stateless Ask AI Q&A | Operator-configured | Depends on operator-selected model |

## License Policy in CI

Pull requests are checked automatically by GitHub's `dependency-review-action` (`.github/workflows/security.yml`), which blocks high-severity vulnerabilities and non-OSS source-available licenses (`SSPL-1.0`, `BUSL-1.1`).
