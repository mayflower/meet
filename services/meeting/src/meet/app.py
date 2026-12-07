"""FastAPI composition root: background processing lifespan, static mounts, routers, and health."""

import asyncio
import logging
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from sqlalchemy.exc import DataError as SQLAlchemyDataError
from starlette.concurrency import run_in_threadpool

from meet import database as database_mod
from meet.asr import inference_pass
from meet.calendar import imap_pass
from meet.calendar_oauth import calendar_oauth_pass
from meet.controller import controller_pass
from meet.finalization import finalize_processing, keyframe_context_pass
from meet.mail import smtp_pass
from meet.processing import segmentation_pass
from meet.rag import rag_index_pass
from meet.recurrence import recurrence_pass
from meet.retention import retention_pass
from meet.routes.attempts import router as attempts_router
from meet.routes.auth_mcp import router as auth_mcp_router
from meet.routes.calendar_templates import router as calendar_templates_router
from meet.routes.recordings import router as recordings_router
from meet.settings import get_settings
from meet.storage import get_storage


async def processing_loop(stop: asyncio.Event, operation, interval=2):
    while not stop.is_set():
        try:
            worked = await run_in_threadpool(operation, database_mod.get_engine())
            if worked is True:
                # Yield to shutdown/status tasks, then claim the next ready job without idle delay.
                await asyncio.sleep(0)
                continue
        except Exception as error:
            # Third-party exception messages may include URLs or credentials.
            logging.getLogger("meet").error(
                "%s_failed type=%s", operation.__name__, type(error).__name__
            )
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=interval)


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    if settings.encryption_key is None and (
        settings.google_calendar_client_id or settings.microsoft_calendar_client_id
    ):
        logging.getLogger("meet").warning(
            "encryption_key_fallback calendar_oauth_enabled=true "
            "hint='Set dedicated MEET_ENCRYPTION_KEY to decouple OAuth token encryption "
            "from MEET_API_TOKEN rotation'"
        )
    stop = asyncio.Event()
    tasks = (
        [
            asyncio.create_task(processing_loop(stop, operation, interval))
            for operation, interval in (
                (segmentation_pass, 2),
                (inference_pass, 2),
                (keyframe_context_pass, 5),
                (finalize_processing, 2),
                (rag_index_pass, 5),
                (retention_pass, 60),
            )
        ]
        if get_settings().enable_processing
        else []
    )
    if get_settings().enable_controller:
        tasks.append(asyncio.create_task(processing_loop(stop, recurrence_pass, 60)))
        tasks.append(asyncio.create_task(processing_loop(stop, controller_pass, 5)))
        if get_settings().enable_calendar_oauth_sync:
            tasks.append(asyncio.create_task(processing_loop(stop, calendar_oauth_pass, 60)))
    if get_settings().enable_imap:
        tasks.append(asyncio.create_task(processing_loop(stop, imap_pass, 30)))
    if get_settings().enable_smtp:
        tasks.append(asyncio.create_task(processing_loop(stop, smtp_pass, 15)))
    try:
        yield
    finally:
        stop.set()
        await asyncio.gather(*tasks)


app = FastAPI(
    title="meet",
    version="0.1.0",
    description=(
        "Self-hosted, pre-mix WebRTC speaker-isolated meeting transcription and protocol API "
        "for Google Meet, Microsoft Teams, Cisco Webex, and Zoom — including OAuth2 calendar "
        "sync & writeback, settled screen-share keyframes, live in-call chat controls "
        "(`no` / `opt out`, `#pause` / `#resume`), and an authenticated OAuth 2.1 "
        "Model Context Protocol (MCP) Streamable HTTP server at `/mcp`."
    ),
    lifespan=lifespan,
)


class _CachedStaticFiles(StaticFiles):
    """Serve versioned or chunked UI assets with immutable browser caching."""

    async def get_response(self, path: str, scope):
        is_versioned_prefix = False
        if path.startswith("ui/v/"):
            parts = path.split("/", 3)
            if len(parts) == 4 and parts[2] and parts[3]:
                path = f"ui/{parts[3]}"
                is_versioned_prefix = True
        response = await super().get_response(path, scope)
        if response.status_code == 200 and "cache-control" not in response.headers:
            query = (scope.get("query_string") or b"").decode("latin-1", "ignore")
            is_immutable = is_versioned_prefix or "v=" in query
            response.headers["Cache-Control"] = (
                "public, max-age=31536000, immutable" if is_immutable else "public, max-age=300"
            )
        return response


if get_settings().sdk_directory.is_dir():
    app.mount(
        "/sdk",
        _CachedStaticFiles(directory=get_settings().sdk_directory, html=True),
        name="sdk",
    )
if get_settings().site_directory.is_dir():
    app.mount("/site", StaticFiles(directory=get_settings().site_directory, html=True), name="site")

app.include_router(auth_mcp_router)
app.include_router(calendar_templates_router)
app.include_router(attempts_router)
app.include_router(recordings_router)


@app.exception_handler(SQLAlchemyDataError)
def handle_sqlalchemy_data_error(_request: Request, exc: SQLAlchemyDataError):
    orig = str(getattr(exc, "orig", "") or "")
    if "NUL" in orig or "0x00" in orig:
        return JSONResponse(
            status_code=422,
            content={"detail": "Input cannot contain NUL (0x00) bytes."},
        )
    raise exc


@app.get("/health/live")
def live():
    return {"status": "ok"}


@app.get("/health/ready")
def ready():
    with database_mod.get_engine().connect() as connection:
        connection.execute(text("SELECT 1"))
    if get_settings().s3_access_key:
        storage = get_storage()
        storage.client.head_bucket(Bucket=storage.bucket)
    return {"status": "ready"}


@app.get("/.well-known/security.txt", include_in_schema=False)
def security_txt():
    base = (get_settings().api_url or "").strip().rstrip("/")
    canonical = (
        f"{base}/.well-known/security.txt"
        if base.startswith(("https://", "http://"))
        else "https://mayflower.github.io/meet/.well-known/security.txt"
    )
    body = (
        "Contact: https://github.com/mayflower/meet/security/advisories/new\n"
        "Expires: 2027-12-07T00:00:00.000Z\n"
        "Preferred-Languages: de, en\n"
        f"Canonical: {canonical}\n"
        "Policy: https://github.com/mayflower/meet/blob/main/SECURITY.md\n"
    )
    return Response(
        body,
        media_type="text/plain; charset=utf-8",
        headers={"Cache-Control": "public, max-age=3600"},
    )
