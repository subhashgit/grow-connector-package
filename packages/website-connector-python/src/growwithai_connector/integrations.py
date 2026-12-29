import json
import os
import threading
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from .adapters import SqliteConnectorStore
from .router import ConnectorRouter
from .signer import ConnectorCredentials, PROTOCOL_VERSION, SDK_VERSION

_store_lock = threading.Lock()
_default_stores: Dict[str, SqliteConnectorStore] = {}
_custom_connector_override: Optional[Any] = None


def configure_connector(connector_or_factory: Any) -> None:
    """Optionally register a custom ConnectorRouter (or callable returning one) for auto-mounted framework integrations."""
    global _custom_connector_override
    _custom_connector_override = connector_or_factory


def close_default_stores() -> None:
    """Close and clear cached default SQLite stores (useful for clean shutdown and tests)."""
    with _store_lock:
        for store in _default_stores.values():
            try:
                store.close()
            except Exception:
                pass
        _default_stores.clear()


def _is_loopback_host(host: str) -> bool:
    clean = host.lower().split(":", 1)[0].strip("[]")
    return clean in ("localhost", "127.0.0.1", "::1")


def _resolve_origin(
    headers: Mapping[str, str],
    scheme: str = "http",
    host: str = "localhost:8000",
    site_url_override: Optional[str] = None,
) -> str:
    env_site = (site_url_override or os.environ.get("SITE_URL") or os.environ.get("PUBLIC_SITE_URL") or "").strip()
    if env_site:
        return env_site.rstrip("/")
    norm = {k.lower(): str(v).strip() for k, v in headers.items()}
    fwd_proto = norm.get("x-forwarded-proto", scheme).split(",")[0].strip().lower() or scheme
    fwd_host = norm.get("x-forwarded-host", norm.get("host", host)).split(",")[0].strip() or host
    return f"{fwd_proto}://{fwd_host}".rstrip("/")


def get_default_connector_store(site_url: Optional[str] = None) -> SqliteConnectorStore:
    resolved_site = (
        site_url
        or os.environ.get("SITE_URL")
        or os.environ.get("PUBLIC_SITE_URL")
        or "http://localhost:8000"
    ).rstrip("/")
    blog_base = (os.environ.get("GROWWITHAI_BLOG_BASE_PATH") or "/blog").strip() or "/blog"
    db_path = (os.environ.get("GROWWITHAI_SQLITE_PATH") or os.environ.get("GWA_SQLITE_PATH") or "").strip()
    if not db_path:
        db_path = str(Path.cwd() / ".data" / "growwithai" / "connector.sqlite")
    media_dir = (os.environ.get("GROWWITHAI_MEDIA_DIR") or "").strip() or str(
        Path(db_path).resolve().parent / "media"
    )
    cache_key = f"{Path(db_path).resolve()}|{resolved_site}|{blog_base}|{media_dir}"
    with _store_lock:
        existing = _default_stores.get(cache_key)
        if existing is not None:
            return existing
        store = SqliteConnectorStore(
            db_path=db_path,
            site_url=resolved_site,
            blog_base_path=blog_base,
            media_output_dir=media_dir,
            media_public_prefix="/api/growwithai/v1/media",
        )
        _default_stores[cache_key] = store
        return store


def get_default_connector(
    *,
    framework: str = "python",
    site_url: Optional[str] = None,
    require_https: Optional[bool] = None,
) -> ConnectorRouter:
    if _custom_connector_override is not None:
        return _custom_connector_override() if callable(_custom_connector_override) else _custom_connector_override
    store = get_default_connector_store(site_url=site_url)
    credentials = ConnectorCredentials.from_env(os.environ)
    env_require = os.environ.get("GWA_REQUIRE_HTTPS")
    resolved_https = (
        require_https
        if require_https is not None
        else (False if env_require == "false" else os.environ.get("ENV", os.environ.get("APP_ENV", "production")).lower() == "production")
    )
    return ConnectorRouter(
        credentials=credentials,
        adapter=store,
        nonce_store=store,
        idempotency_store=store,
        framework=framework,
        require_https=resolved_https,
        allow_ephemeral_nonce_store=False,
        skip_media_fetch_ssrf_in_tests=os.environ.get("GWA_ALLOW_LOCAL_MEDIA_FETCH", "").lower() == "true",
        media_public_serve_dir=store.media_output_dir,
    )


def list_published_articles(site_url: Optional[str] = None) -> List[Dict[str, Any]]:
    """Convenience blog index reader backed by the default connector SQLite store."""
    try:
        return get_default_connector_store(site_url=site_url).list_public_articles()
    except Exception:
        return []


def get_published_article_by_slug(slug: str, site_url: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Convenience single-article reader backed by the default connector SQLite store."""
    try:
        return get_default_connector_store(site_url=site_url).get_public_article_by_slug(slug)
    except Exception:
        return None


def _resolve_request_router(
    explicit_connector: Optional[ConnectorRouter],
    *,
    framework: str,
    headers: Mapping[str, str],
    scheme: str,
    host: str,
) -> ConnectorRouter:
    if explicit_connector is not None:
        return explicit_connector
    if _custom_connector_override is not None:
        return _custom_connector_override() if callable(_custom_connector_override) else _custom_connector_override

    origin = _resolve_origin(headers, scheme=scheme, host=host)
    norm_hdrs = {k.lower(): str(v).strip() for k, v in headers.items()}
    req_host = norm_hdrs.get("x-forwarded-host", norm_hdrs.get("host", host)).split(",")[0].strip()
    env_require = os.environ.get("GWA_REQUIRE_HTTPS")
    if env_require is not None:
        req_https = env_require.lower() != "false"
    else:
        env_name = os.environ.get("ENV", os.environ.get("APP_ENV", os.environ.get("FLASK_ENV", "production"))).lower()
        req_https = env_name == "production" and not _is_loopback_host(req_host)

    return get_default_connector(framework=framework, site_url=origin, require_https=req_https)


def _db_error_response() -> Tuple[int, Dict[str, str], Dict[str, Any]]:
    return (
        503,
        {
            "Content-Type": "application/json; charset=utf-8",
            "X-GWA-Protocol-Version": PROTOCOL_VERSION,
            "X-GWA-SDK-Version": SDK_VERSION,
        },
        {
            "ok": False,
            "status": "error",
            "connector": "growwithai-website-connector",
            "connectorVersion": SDK_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "authenticationReady": True,
            "databaseAdapterReady": False,
            "error": {
                "code": "DATABASE_ADAPTER_NOT_CONFIGURED",
                "message": "Unable to write to default connector SQLite directory. Set GROWWITHAI_SQLITE_PATH to a writable path or register a database adapter with configure_connector().",
            },
        },
    )


def create_fastapi_router(connector: Optional[ConnectorRouter] = None) -> Any:
    """
    Returns a mounted FastAPI `APIRouter` for `/api/growwithai/v1`.
    If `connector` is omitted, reads `GROWWITHAI_*` env vars and initializes SQLite persistence automatically.
    """
    from fastapi import APIRouter, Request, Response
    from fastapi.responses import JSONResponse

    api_router = APIRouter(prefix="/api/growwithai/v1", tags=["growwithai"])

    async def _handle(request: Request) -> Any:
        raw_body = await request.body()
        full_path = request.url.path + (f"?{request.url.query}" if request.url.query else "")
        hdrs = dict(request.headers)
        try:
            active_router = _resolve_request_router(
                connector,
                framework="fastapi",
                headers=hdrs,
                scheme=request.url.scheme,
                host=request.url.netloc or "localhost:8000",
            )
        except OSError:
            st, rh, err_payload = _db_error_response()
            return JSONResponse(status_code=st, content=err_payload, headers=rh)

        status, res_headers, payload = active_router.handle_http(
            request.method,
            full_path,
            hdrs,
            raw_body,
            protocol=request.url.scheme,
        )
        if isinstance(payload, (bytes, bytearray)):
            return Response(content=bytes(payload), status_code=status, headers=res_headers)
        return JSONResponse(status_code=status, content=payload, headers=res_headers)

    @api_router.get("")
    @api_router.get("/")
    @api_router.get("/health")
    async def health(request: Request) -> Any:
        return await _handle(request)

    @api_router.get("/capabilities")
    async def capabilities(request: Request) -> Any:
        return await _handle(request)

    @api_router.post("/articles")
    async def create_article(request: Request) -> Any:
        return await _handle(request)

    @api_router.post("/test-draft")
    async def create_test_draft(request: Request) -> Any:
        return await _handle(request)

    @api_router.get("/articles/{external_article_id}")
    async def get_article_item(request: Request, external_article_id: str) -> Any:
        return await _handle(request)

    @api_router.patch("/articles/{external_article_id}")
    async def patch_article_item(request: Request, external_article_id: str) -> Any:
        return await _handle(request)

    @api_router.put("/articles/{external_article_id}")
    async def put_article_item(request: Request, external_article_id: str) -> Any:
        return await _handle(request)

    @api_router.delete("/articles/{external_article_id}")
    async def delete_article_item(request: Request, external_article_id: str) -> Any:
        return await _handle(request)

    @api_router.get("/media/{filename}")
    async def media_item(request: Request, filename: str) -> Any:
        return await _handle(request)

    return api_router


def create_flask_blueprint(
    connector: Optional[ConnectorRouter] = None,
    *,
    name: str = "growwithai_connector",
) -> Any:
    """
    Returns a Flask `Blueprint` handling all `/api/growwithai/v1/*` routes automatically.
    Usage:
        `app.register_blueprint(create_flask_blueprint())`
    """
    from flask import Blueprint, Response, request

    bp = Blueprint(name, __name__, url_prefix="/api/growwithai/v1")

    def _dispatch(_subpath: str = "") -> Any:
        raw_body = request.get_data(cache=False, as_text=False)
        full_path = request.full_path.rstrip("?") if request.query_string else request.path
        hdrs = {k: v for k, v in request.headers.items()}
        try:
            active_router = _resolve_request_router(
                connector,
                framework="flask",
                headers=hdrs,
                scheme=request.scheme or "http",
                host=request.host or "localhost:5000",
            )
        except OSError:
            st, rh, err_payload = _db_error_response()
            return Response(json.dumps(err_payload), status=st, headers=rh, mimetype="application/json")

        status, res_headers, payload = active_router.handle_http(
            request.method,
            full_path,
            hdrs,
            raw_body,
            protocol=request.scheme or "http",
        )
        if isinstance(payload, (bytes, bytearray)):
            return Response(bytes(payload), status=status, headers=res_headers)
        return Response(json.dumps(payload), status=status, headers=res_headers, mimetype="application/json")

    bp.add_url_rule("", view_func=_dispatch, methods=["GET"], defaults={"_subpath": ""})
    bp.add_url_rule("/", view_func=_dispatch, methods=["GET"], defaults={"_subpath": ""})
    bp.add_url_rule(
        "/<path:_subpath>",
        view_func=_dispatch,
        methods=["GET", "POST", "PATCH", "PUT", "DELETE"],
    )
    return bp


def register_growwithai_fastapi(app: Any, connector: Optional[ConnectorRouter] = None) -> Any:
    """Zero-boilerplate FastAPI setup: mounts `/api/growwithai/v1/*` directly onto `app`."""
    router = create_fastapi_router(connector)
    app.include_router(router)
    return router


def register_growwithai_flask(app: Any, connector: Optional[ConnectorRouter] = None) -> Any:
    """Zero-boilerplate Flask setup: registers `/api/growwithai/v1/*` Blueprint directly onto `app`."""
    bp = create_flask_blueprint(connector)
    app.register_blueprint(bp)
    return bp


def register_growwithai(app: Any, connector: Optional[ConnectorRouter] = None) -> Any:
    """
    Universal one-line Python integration for FastAPI and Flask apps:
        `register_growwithai(app)`
    """
    if hasattr(app, "include_router"):
        return register_growwithai_fastapi(app, connector)
    if hasattr(app, "register_blueprint"):
        return register_growwithai_flask(app, connector)
    raise TypeError(
        "Unsupported web app instance passed to register_growwithai(app). "
        "Pass a FastAPI or Flask app, or use create_django_urlpatterns() for Django."
    )


def create_django_urlpatterns(connector: Optional[ConnectorRouter] = None) -> Any:
    """
    Returns Django `re_path(...)` URL patterns + CSRF-exempt views for `/api/growwithai/v1/*`.
    If `connector` is omitted, reads `GROWWITHAI_*` env vars and SQLite persistence automatically.
    """
    from django.http import HttpResponse, JsonResponse
    from django.urls import re_path
    from django.views.decorators.csrf import csrf_exempt

    @csrf_exempt
    def django_connector_view(request: Any, *_args: Any, **_kwargs: Any) -> Any:
        headers: Dict[str, str] = {}
        for meta_k, val in request.META.items():
            if meta_k.startswith("HTTP_"):
                hdr_name = meta_k[5:].replace("_", "-").lower()
                headers[hdr_name] = str(val)
            elif meta_k in ("CONTENT_TYPE", "CONTENT_LENGTH"):
                headers[meta_k.replace("_", "-").lower()] = str(val)
        proto = "https" if getattr(request, "is_secure", lambda: False)() else "http"
        host = headers.get("host") or request.META.get("HTTP_HOST", "localhost:8000")
        full_path = request.get_full_path()
        try:
            active_router = _resolve_request_router(
                connector,
                framework="django",
                headers=headers,
                scheme=proto,
                host=host,
            )
        except OSError:
            st, rh, err_payload = _db_error_response()
            resp = JsonResponse(err_payload, status=st)
            for k, v in rh.items():
                if k.lower() != "content-type":
                    resp[k] = v
            return resp

        status, res_headers, body = active_router.handle_http(
            request.method,
            full_path,
            headers,
            request.body,
            protocol=proto,
        )
        if isinstance(body, (bytes, bytearray)):
            resp = HttpResponse(bytes(body), status=status, content_type=res_headers.get("Content-Type", "image/png"))
            for k, v in res_headers.items():
                if k.lower() not in ("content-type", "content-length"):
                    resp[k] = v
            return resp

        resp = JsonResponse(body, status=status)
        for k, v in res_headers.items():
            if k.lower() != "content-type":
                resp[k] = v
        return resp

    return [
        re_path(r"^api/growwithai/v1(?:/.*)?$", django_connector_view),
    ]
