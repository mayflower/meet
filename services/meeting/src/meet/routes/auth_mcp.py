"""Web UI, Privacy, OIDC auth, MCP Streamable HTTP, OAuth 2.1, and Glossary routes."""

import json
import uuid
from typing import Annotated, Any, Literal
from urllib.parse import parse_qs

from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from meet.glossary import (
    GlossaryScopeInput,
    delete_glossary_entry,
    get_glossary_overview,
    upsert_glossary_entries,
)
from meet.mcp_oauth import (
    authorization_server_metadata,
    cors_oauth_headers,
    exchange_oauth_token,
    extract_client_ip,
    handle_mcp_oidc_callback,
    is_mcp_oidc_callback,
    list_user_mcp_grants,
    oauth_error_json,
    protected_resource_metadata,
    public_origin,
    register_oauth_client,
    revoke_oauth_token,
    revoke_user_mcp_grant,
    select_mcp_oidc_provider,
    start_oauth_authorization,
    submit_oauth_consent,
)
from meet.mcp_server import (
    handle_mcp_delete,
    handle_mcp_get,
    handle_mcp_post,
    mcp_cors_headers,
    validate_mcp_origin,
)
from meet.oidc import (
    AuthProviderId,
    exchange_oidc_code,
    get_configured_auth_providers,
    get_provider_authorization_endpoint,
    provider_extra_auth_params,
)
from meet.passwordless_auth import (
    begin_passkey_login,
    begin_passkey_registration,
    delete_user_passkey,
    finish_passkey_login,
    finish_passkey_registration,
    list_user_passkeys,
    start_email_auth,
    verify_email_auth,
)
from meet.routes.deps import AuthPrincipal, Db, current_engine
from meet.ui import render_privacy, render_ui

router = APIRouter()


class OidcExchangeRequest(BaseModel):
    code: str = Field(min_length=1, max_length=2048)
    code_verifier: str = Field(min_length=43, max_length=256)
    redirect_uri: str = Field(min_length=1, max_length=1024)
    nonce: str | None = Field(default=None, max_length=256)
    provider: AuthProviderId = "oidc"


class EmailAuthStartRequest(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    locale: str | None = Field(default=None, max_length=32)


class EmailAuthVerifyRequest(BaseModel):
    challenge_id: str = Field(min_length=1, max_length=64)
    code: str | None = Field(default=None, max_length=32)
    token: str | None = Field(default=None, max_length=256)


class PasskeyVerifyRequest(BaseModel):
    challenge_id: str = Field(min_length=1, max_length=64)
    credential: dict[str, Any]
    device_label: str | None = Field(default=None, max_length=120)


class GlossaryUpsertRequest(BaseModel):
    scope: GlossaryScopeInput = "auto"
    term: str | None = Field(default=None, max_length=200)
    aliases: (
        Annotated[list[Annotated[str, Field(max_length=120)]], Field(max_length=64)]
        | Annotated[str, Field(max_length=2048)]
        | None
    ) = None
    raw_text: str | None = Field(default=None, max_length=16384)
    replace_aliases: bool = False
    previous_term_key: str | None = Field(default=None, max_length=120)


@router.get("/", response_class=HTMLResponse)
@router.get("/ui", response_class=HTMLResponse)
@router.get("/auth/email", response_class=HTMLResponse)
def web_ui():
    return HTMLResponse(render_ui(), headers={"Cache-Control": "no-store"})


@router.get("/auth/callback")
def auth_callback_page(request: Request):
    if is_mcp_oidc_callback(request):
        with Session(current_engine()) as db:
            return handle_mcp_oidc_callback(request, db)
    return HTMLResponse(render_ui(), headers={"Cache-Control": "no-store"})


async def _read_oauth_params(request: Request) -> dict[str, list[str]]:
    raw = await request.body()
    if len(raw) > 65536:
        raise ValueError("Request body exceeds maximum size")
    if not raw:
        return {}
    ctype = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if ctype == "application/json":
        parsed = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("Expected JSON object")
        out: dict[str, list[str]] = {}
        for k, v in parsed.items():
            if v is None:
                continue
            if isinstance(v, list):
                out[str(k)] = [str(item) for item in v if item is not None]
            else:
                out[str(k)] = [str(v)]
        return out
    return parse_qs(raw.decode("utf-8"), keep_blank_values=True)


@router.options("/.well-known/oauth-protected-resource")
@router.options("/.well-known/oauth-protected-resource/mcp")
@router.options("/.well-known/oauth-authorization-server")
@router.options("/.well-known/openid-configuration")
@router.options("/oauth/register")
@router.options("/oauth/token")
@router.options("/oauth/revoke")
def oauth_cors_preflight():
    return Response(status_code=204, headers=cors_oauth_headers())


@router.get("/.well-known/oauth-protected-resource")
@router.get("/.well-known/oauth-protected-resource/mcp")
def oauth_protected_resource_endpoint(request: Request):
    return JSONResponse(protected_resource_metadata(request), headers=cors_oauth_headers())


@router.get("/.well-known/oauth-authorization-server")
@router.get("/.well-known/openid-configuration")
def oauth_authorization_server_endpoint(request: Request):
    return JSONResponse(authorization_server_metadata(request), headers=cors_oauth_headers())


@router.post("/oauth/register")
async def oauth_register_endpoint(request: Request, db: Db):
    raw = await request.body()
    if len(raw) > 65536:
        return oauth_error_json("invalid_client_metadata", "Payload too large")
    try:
        payload = json.loads(raw.decode("utf-8")) if raw else {}
    except UnicodeDecodeError, ValueError:
        return oauth_error_json("invalid_client_metadata", "Invalid JSON body")
    if not isinstance(payload, dict):
        return oauth_error_json("invalid_client_metadata", "JSON object required")
    client_ip = extract_client_ip(request)
    status_code, data = await run_in_threadpool(
        register_oauth_client, db, payload, client_ip=client_ip
    )
    return JSONResponse(data, status_code=status_code, headers=cors_oauth_headers())


@router.get("/oauth/authorize")
def oauth_authorize_endpoint(
    request: Request,
    db: Db,
    response_type: str | None = None,
    client_id: str | None = None,
    redirect_uri: str | None = None,
    code_challenge: str | None = None,
    code_challenge_method: str | None = None,
    state: str | None = None,
    scope: str | None = None,
    resource: str | None = None,
):
    return start_oauth_authorization(
        request,
        db,
        response_type=response_type,
        client_id=client_id,
        redirect_uri=redirect_uri,
        code_challenge=code_challenge,
        code_challenge_method=code_challenge_method,
        state=state,
        scope=scope,
        resource=resource,
    )


@router.get("/oauth/login")
def oauth_login_provider_endpoint(
    request: Request,
    db: Db,
    auth_id: str,
    provider: AuthProviderId | Literal["email"],
):
    return select_mcp_oidc_provider(request, db, auth_id_raw=auth_id, provider_id=provider)


@router.post("/oauth/consent")
async def oauth_consent_endpoint(request: Request, db: Db):
    try:
        multi = await _read_oauth_params(request)
    except (UnicodeDecodeError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from None
    auth_id_raw = (multi.get("auth_id") or [""])[0]
    csrf_token = (multi.get("csrf_token") or [""])[0]
    decision = (multi.get("decision") or ["deny"])[0]
    scopes = multi.get("scopes") or []
    operator_token = (multi.get("operator_token") or [None])[0]
    return await run_in_threadpool(
        submit_oauth_consent,
        request,
        db,
        auth_id_raw=auth_id_raw,
        csrf_token=csrf_token,
        decision=decision,
        selected_scopes=scopes,
        operator_token=operator_token,
    )


@router.post("/oauth/token")
async def oauth_token_endpoint(request: Request, db: Db):
    try:
        multi = await _read_oauth_params(request)
    except UnicodeDecodeError, ValueError:
        return oauth_error_json("invalid_request", "Malformed token request payload")
    flat = {k: vals[0] for k, vals in multi.items() if vals}
    return await run_in_threadpool(exchange_oauth_token, request, db, flat)


@router.post("/oauth/revoke")
async def oauth_revoke_endpoint(request: Request, db: Db):
    try:
        multi = await _read_oauth_params(request)
    except UnicodeDecodeError, ValueError:
        return oauth_error_json("invalid_request", "Malformed revocation payload")
    flat = {k: vals[0] for k, vals in multi.items() if vals}
    return await run_in_threadpool(revoke_oauth_token, request, db, flat)


@router.options("/mcp")
def mcp_options_endpoint(request: Request):
    validate_mcp_origin(request)
    return Response(status_code=204, headers=mcp_cors_headers(request))


@router.post("/mcp")
async def mcp_post_endpoint(
    request: Request,
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    raw_body = await request.body()
    if len(raw_body) > 1_048_576:
        raise HTTPException(413, "MCP request payload exceeds 1 MiB")
    return await run_in_threadpool(handle_mcp_post, request, db, raw_body, authorization)


@router.get("/mcp")
def mcp_get_endpoint(
    request: Request,
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    return handle_mcp_get(request, db, authorization)


@router.delete("/mcp")
def mcp_delete_endpoint(
    request: Request,
    db: Db,
    authorization: Annotated[str | None, Header()] = None,
):
    return handle_mcp_delete(request, db, authorization)


@router.get("/v1/mcp/grants")
def list_mcp_grants_endpoint(request: Request, db: Db, principal: AuthPrincipal):
    origin = public_origin(request)
    return {
        "endpoint": f"{origin}/mcp",
        "grants": list_user_mcp_grants(db, principal),
    }


@router.delete("/v1/mcp/grants/{grant_id}")
def revoke_mcp_grant_endpoint(grant_id: uuid.UUID, db: Db, principal: AuthPrincipal):
    if not revoke_user_mcp_grant(db, principal, grant_id):
        raise HTTPException(404, "MCP grant not found")
    return {"revoked": True, "id": str(grant_id)}


@router.get("/privacy", response_class=HTMLResponse)
def privacy_page(request: Request, lang: str | None = None):
    return HTMLResponse(
        render_privacy(lang=lang, accept_language=request.headers.get("accept-language")),
        headers={"Cache-Control": "no-store"},
    )


@router.get("/v1/auth/oidc/config")
def oidc_config_endpoint(response: Response):
    response.headers["Cache-Control"] = "no-store"
    providers = get_configured_auth_providers()
    if not providers:
        return {
            "enabled": False,
            "authorization_endpoint": "",
            "client_id": "",
            "providers": [],
        }
    items = [
        {
            "id": p.id,
            "label": p.label,
            "issuer": p.issuer,
            "authorization_endpoint": get_provider_authorization_endpoint(p),
            "client_id": p.client_id,
            "scope": "openid profile email",
            "extra_params": provider_extra_auth_params(p),
        }
        for p in providers
    ]
    primary = items[0]
    return {
        "enabled": True,
        "issuer": primary["issuer"],
        "authorization_endpoint": primary["authorization_endpoint"],
        "client_id": primary["client_id"],
        "providers": items,
    }


@router.post("/v1/auth/oidc/exchange")
def oidc_exchange(body: OidcExchangeRequest, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return exchange_oidc_code(
        code=body.code,
        code_verifier=body.code_verifier,
        redirect_uri=body.redirect_uri,
        nonce=body.nonce,
        provider_id=body.provider,
    )


@router.post("/v1/auth/email/start")
async def email_auth_start_endpoint(
    body: EmailAuthStartRequest,
    request: Request,
    db: Db,
    response: Response,
):
    response.headers["Cache-Control"] = "no-store"
    return await run_in_threadpool(
        start_email_auth,
        db,
        email=body.email,
        locale=body.locale,
        origin=public_origin(request),
        client_ip=extract_client_ip(request),
    )


@router.post("/v1/auth/email/verify")
def email_auth_verify_endpoint(
    body: EmailAuthVerifyRequest,
    request: Request,
    db: Db,
    response: Response,
):
    response.headers["Cache-Control"] = "no-store"
    return verify_email_auth(
        db,
        challenge_id=body.challenge_id,
        code=body.code,
        token=body.token,
        client_ip=extract_client_ip(request),
    )


@router.post("/v1/auth/passkeys/login/options")
def passkey_login_options_endpoint(
    request: Request,
    db: Db,
    response: Response,
):
    response.headers["Cache-Control"] = "no-store"
    return begin_passkey_login(
        db,
        origin=public_origin(request),
        client_ip=extract_client_ip(request),
    )


@router.post("/v1/auth/passkeys/login/verify")
def passkey_login_verify_endpoint(
    body: PasskeyVerifyRequest,
    request: Request,
    db: Db,
    response: Response,
):
    response.headers["Cache-Control"] = "no-store"
    return finish_passkey_login(
        db,
        challenge_id=body.challenge_id,
        credential=body.credential,
        origin=public_origin(request),
        client_ip=extract_client_ip(request),
    )


@router.post("/v1/auth/passkeys/register/options")
def passkey_register_options_endpoint(
    request: Request,
    db: Db,
    response: Response,
    principal: AuthPrincipal,
):
    response.headers["Cache-Control"] = "no-store"
    return begin_passkey_registration(
        db,
        principal,
        origin=public_origin(request),
    )


@router.post("/v1/auth/passkeys/register/verify")
def passkey_register_verify_endpoint(
    body: PasskeyVerifyRequest,
    request: Request,
    db: Db,
    response: Response,
    principal: AuthPrincipal,
):
    response.headers["Cache-Control"] = "no-store"
    return finish_passkey_registration(
        db,
        principal,
        challenge_id=body.challenge_id,
        credential=body.credential,
        device_label=body.device_label,
        origin=public_origin(request),
    )


@router.get("/v1/auth/passkeys")
def list_passkeys_endpoint(
    db: Db,
    response: Response,
    principal: AuthPrincipal,
):
    response.headers["Cache-Control"] = "no-store"
    return {"passkeys": list_user_passkeys(db, principal)}


@router.delete("/v1/auth/passkeys/{passkey_id}")
def delete_passkey_endpoint(
    passkey_id: uuid.UUID,
    db: Db,
    response: Response,
    principal: AuthPrincipal,
):
    response.headers["Cache-Control"] = "no-store"
    if not delete_user_passkey(db, principal, passkey_id):
        raise HTTPException(404, "Passkey not found")
    return {"deleted": True, "id": str(passkey_id)}


@router.get("/v1/auth/me")
def auth_me(principal: AuthPrincipal):
    return {
        "kind": principal.kind,
        "sub": principal.sub,
        "email": principal.email,
        "name": principal.name,
        "is_admin": principal.is_admin,
    }


@router.get("/v1/glossary")
def get_glossary_endpoint(db: Db, response: Response, principal: AuthPrincipal):
    response.headers["Cache-Control"] = "no-store"
    return get_glossary_overview(db, principal)


@router.post("/v1/glossary/entries")
def upsert_glossary_endpoint(
    body: GlossaryUpsertRequest,
    db: Db,
    response: Response,
    principal: AuthPrincipal,
):
    response.headers["Cache-Control"] = "no-store"
    return upsert_glossary_entries(
        db,
        principal,
        scope=body.scope,
        term=body.term,
        aliases=body.aliases,
        raw_text=body.raw_text,
        replace_aliases=body.replace_aliases,
        previous_term_key=body.previous_term_key,
    )


@router.delete("/v1/glossary/entries")
def delete_glossary_endpoint(
    db: Db,
    response: Response,
    principal: AuthPrincipal,
    term_key: Annotated[str, Query(min_length=1, max_length=120)],
    scope: GlossaryScopeInput = "auto",
):
    response.headers["Cache-Control"] = "no-store"
    return delete_glossary_entry(db, principal, term_key=term_key, scope=scope)
