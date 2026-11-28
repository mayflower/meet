# Backend Services (`services`)

## Overview
Backend Python 3.14 microservices powering `wortlaut`. Splits stateful coordination, ingestion, scheduling, APIs, and persistence (`meeting`) from dedicated compute-intensive speech-to-text inference (`asr`). End-to-end integration verification runs via `make test-local`.

## Subdirectories & Boundaries
- `asr`: [./asr/README.md](./asr/README.md) - Shared local FastAPI ASR inference service (`POST /v1/transcribe`, `/health/live`, `/health/ready`) hosting either Qwen3-ASR (PyTorch/Transformers) or Parakeet TDT ONNX (`onnx-asr`) in GPU (`Dockerfile`) or CPU (`Dockerfile.cpu`) container images.
- `meeting`: [./meeting/README.md](./meeting/README.md) - FastAPI meeting control plane, PostgreSQL/Alembic schema (`0001`–`0031`), S3 audio/keyframe ingest, Silero VAD segmentation, ASR/LLM/RAG orchestration, OIDC & MCP OAuth 2.1 server, calendar sync, SMTP delivery, embedded UI, and retention.
- `worker`: [./worker/Dockerfile](./worker/Dockerfile) - Multi-stage Playwright/Chromium container build recipe packaging the TypeScript browser worker from [../worker/README.md](../worker/README.md) (contains no source code files).
