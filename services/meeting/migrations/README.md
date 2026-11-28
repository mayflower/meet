# Alembic Migrations Environment (`services/meeting/migrations`)

## Overview
Alembic online migration runner configured by `../alembic.ini` (`script_location = %(here)s/migrations`, `prepend_sys_path = %(here)s/src`). Connects to PostgreSQL via `wortlaut.database.get_engine()` and executes the ordered revision scripts in `./versions/README.md` against `wortlaut.models.Base.metadata`.

## Interface
- `[env.py]`: Alembic entrypoint wiring `get_engine()` and `Base.metadata` into `alembic.context.configure(...)` and running `context.run_migrations()` inside a single transaction.
- Subdirectories:
  - `./versions/README.md` — Linear Alembic schema revisions `0001` through `0031`.

## Invariants
- **Online execution only**: `[env.py]` checks `context.is_offline_mode()` and raises `RuntimeError("Run wortlaut migrations against the configured PostgreSQL database")` if offline SQL generation is attempted.
- **Transactional execution**: Migrations run inside `context.begin_transaction()` on a live connection from `wortlaut.database.get_engine()`.

## Side Effects
- Opens a PostgreSQL connection using `WORTLAUT_DATABASE_URL` (via `wortlaut.database.get_engine()`), creates/updates the `alembic_version` table, and applies DDL/DML from `./versions/README.md`.

## Verification
- Run: `uv run --directory services/meeting pytest`
