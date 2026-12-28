from typing import Any, Dict

from .router import ConnectorRouter


def create_fastapi_router(connector: ConnectorRouter) -> Any:
    """
    Returns a mounted FastAPI `APIRouter` for `/api/growwithai/v1`.
    Import `fastapi` lazily so core SDK stays zero-dependency and `Request` binds cleanly without PEP 563 forward refs.
    """
    from fastapi import APIRouter, Request
    from fastapi.responses import JSONResponse

    api_router = APIRouter(prefix="/api/growwithai/v1", tags=["growwithai"])

    async def _handle(request: Request) -> Any:
        raw_body = await request.body()
        full_path = request.url.path + (f"?{request.url.query}" if request.url.query else "")
        status, headers, payload = connector.handle(
            request.method,
            full_path,
            dict(request.headers),
            raw_body,
            protocol=request.url.scheme,
        )
        return JSONResponse(status_code=status, content=payload, headers=headers)

    @api_router.get("/health")
    async def health(request: Request) -> JSONResponse:
        return await _handle(request)

    @api_router.get("/capabilities")
    async def capabilities(request: Request) -> JSONResponse:
        return await _handle(request)

    @api_router.post("/articles")
    async def create_article(request: Request) -> JSONResponse:
        return await _handle(request)

    @api_router.post("/test-draft")
    async def create_test_draft(request: Request) -> JSONResponse:
        return await _handle(request)

    @api_router.api_route("/articles/{external_article_id}", methods=["GET", "PATCH"])
    async def article_item(request: Request, external_article_id: str) -> JSONResponse:
        return await _handle(request)

    return api_router


def create_django_urlpatterns(connector: ConnectorRouter):
    """
    Returns Django `path(...)` URL patterns + CSRF-exempt views for `/api/growwithai/v1/*`.
    """
    from django.http import JsonResponse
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
        full_path = request.get_full_path()
        status, res_headers, body = connector.handle(
            request.method,
            full_path,
            headers,
            request.body,
            protocol=proto,
        )
        resp = JsonResponse(body, status=status)
        for k, v in res_headers.items():
            if k.lower() != "content-type":
                resp[k] = v
        return resp

    return [
        re_path(r"^api/growwithai/v1(?:/.*)?$", django_connector_view),
    ]
