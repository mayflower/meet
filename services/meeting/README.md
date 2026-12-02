# Meeting Service (`services/meeting`)

## Overview
Python 3.14 (`requires-python = ">=3.14,<3.15"`) `wortlaut-meeting` service packaged with Hatchling/uv (`[pyproject.toml]`), Alembic (`[alembic.ini]`), and a multi-stage container build (`[Dockerfile]`). `[Dockerfile]` compiles the frontend/worker SDK assets from `worker/` (Node 26), optionally downloads and SHA-256-verifies the `Snowflake/snowflake-arctic-embed-m-v2.0` INT8 ONNX embedding model (256d MRL) into `/app/models/arctic-embed-m-v2-int8`, installs frozen production dependencies via `uv sync --frozen --no-dev`, runs as non-root UID `10001` on port `8000`, and executes `alembic upgrade head && uvicorn wortlaut.app:app --host 0.0.0.0 --port 8000 --workers 1`. Quality gates configured in `[pyproject.toml]` include `ruff` (target `py314`, max complexity `25`), `basedpyright`, `vulture`, and `pytest` (`uv run --directory services/meeting pytest` or `make test-local`).

## Subdirectories & Boundaries
- `migrations`: [./migrations/README.md](./migrations/README.md) - Online-only Alembic environment (`env.py`) and linear PostgreSQL schema revisions (`0001`–`0031`) in `./migrations/versions/README.md`.
- `src`: [./src/README.md](./src/README.md) - `src`-layout Python package root containing the `wortlaut` meeting service package (`./src/wortlaut/README.md`).
