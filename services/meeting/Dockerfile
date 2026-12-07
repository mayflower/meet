FROM --platform=$BUILDPLATFORM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS sdk
WORKDIR /worker
COPY worker/package.json worker/package-lock.json ./
RUN npm ci
COPY worker/ ./
RUN npm run build

FROM python:3.14-slim-trixie@sha256:f57c4c23b985d95deea5bc5249e2f9c8a512b4cc9d5d3fd31900cbd2f5f0a604
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ARG MEET_FETCH_EMBEDDING_MODEL=1
RUN if [ "$MEET_FETCH_EMBEDDING_MODEL" = "1" ]; then \
      /usr/local/bin/python3 -c "$(printf '%s\n' \
        'import hashlib, pathlib, shutil, urllib.request' \
        'base = "https://huggingface.co/Snowflake/snowflake-arctic-embed-m-v2.0/resolve/95c2741480856aa9666782eb4afe11959938017f"' \
        'out = pathlib.Path("/app/models/arctic-embed-m-v2-int8")' \
        'out.mkdir(parents=True, exist_ok=True)' \
        'files = [' \
        '    ("onnx/model_quantized.onnx", "model_quantized.onnx", "03d923bb1850ebdccb068e2f3abd8aa43fe81c50d07d037ef103fe3d0fb78e3b"),' \
        '    ("tokenizer.json", "tokenizer.json", "f1cc44ad7faaeec47241864835473fd5403f2da94673f3f764a77ebcb0a803ec"),' \
        ']' \
        'for src, name, expected in files:' \
        '    dst = out / name' \
        '    req = urllib.request.Request(f"{base}/{src}", headers={"User-Agent": "meet-docker-build/1.0"})' \
        '    with urllib.request.urlopen(req, timeout=300) as resp, dst.open("wb") as fh:' \
        '        shutil.copyfileobj(resp, fh)' \
        '    with dst.open("rb") as fh:' \
        '        actual = hashlib.file_digest(fh, "sha256").hexdigest()' \
        '    if actual != expected:' \
        '        raise RuntimeError(f"SHA-256 mismatch for {name}: {actual}")')" \
      && chmod -R a+rX /app/models/arctic-embed-m-v2-int8; \
    fi
COPY --from=ghcr.io/astral-sh/uv:0.13.9 /uv /usr/local/bin/uv
COPY services/meeting/pyproject.toml services/meeting/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project --no-cache
COPY services/meeting/ ./
RUN uv sync --frozen --no-dev --no-cache \
    && rm -rf /usr/local/bin/uv /usr/local/bin/pip* /usr/local/lib/python3.14/ensurepip /usr/local/lib/python3.14/site-packages/pip* \
    && useradd --uid 10001 --create-home meet
COPY --from=sdk /worker/dist ./sdk
COPY site ./site
ENV PATH="/app/.venv/bin:$PATH" PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS=2
USER 10001
EXPOSE 8000
CMD ["sh", "-c", "alembic upgrade head && uvicorn meet.app:app --host 0.0.0.0 --port 8000 --workers 1"]
