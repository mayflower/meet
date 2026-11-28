# Meeting Service Source Tree (`services/meeting/src`)

## Overview
Python `src`-layout package root configured in `../pyproject.toml` (`[tool.hatch.build.targets.wheel] packages = ["src/wortlaut"]`) and prepended to `sys.path` by `../alembic.ini`. Contains the installable `wortlaut` package implementing the meeting service.

## Subdirectories & Boundaries
- `wortlaut`: [./wortlaut/README.md](./wortlaut/README.md) - FastAPI HTTP/WebSocket API, PostgreSQL ORM models, worker controller & runtime backends, per-source audio/keyframe ingest, Silero VAD segmentation, ASR/LLM/RAG pipelines, OIDC & MCP OAuth 2.1 server, calendar sync, SMTP delivery, embedded UI, telemetry, and retention.
