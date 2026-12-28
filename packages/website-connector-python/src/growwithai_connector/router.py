from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Mapping, Optional, Tuple

from .media import ConnectorMediaError, download_safe_featured_image
from .sanitize import sanitize_html, sanitize_slug
from .signer import (
    PROTOCOL_VERSION,
    SCHEMA_VERSION,
    SDK_VERSION,
    ConnectorAuthError,
    ConnectorCredentials,
    verify_request,
)


def _base_headers() -> Dict[str, str]:
    return {
        "Content-Type": "application/json; charset=utf-8",
        "X-GWA-Protocol-Version": PROTOCOL_VERSION,
        "X-GWA-SDK-Version": SDK_VERSION,
    }


def _extract_subroute(path: str) -> str:
    path_only = path.split("?", 1)[0] or "/"
    norm = path_only.rstrip("/") if path_only != "/" else "/"
    marker = "/api/growwithai/v1"
    idx = norm.find(marker)
    if idx != -1:
        sub = norm[idx + len(marker) :]
        return sub or "/"
    return norm


class ConnectorRouter:
    def __init__(
        self,
        *,
        credentials: ConnectorCredentials,
        adapter: Any,
        nonce_store: Any,
        idempotency_store: Any = None,
        framework: str = "python",
        require_https: bool = True,
        allow_ephemeral_nonce_store: bool = False,
        now_sec_fn: Optional[Callable[[], int]] = None,
        skip_media_fetch_ssrf_in_tests: bool = False,
        custom_media_fetcher: Optional[Callable[[str], Tuple[bytes, str]]] = None,
    ) -> None:
        self.credentials = credentials
        self.adapter = adapter
        self.nonce_store = nonce_store
        self.idempotency_store = idempotency_store or (
            adapter if hasattr(adapter, "get_idempotency_record") else None
        )
        self.framework = framework
        self.require_https = require_https
        self.allow_ephemeral_nonce_store = allow_ephemeral_nonce_store
        self.now_sec_fn = now_sec_fn
        self.skip_media_fetch_ssrf_in_tests = skip_media_fetch_ssrf_in_tests
        self.custom_media_fetcher = custom_media_fetcher

    def handle(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes | str,
        protocol: str = "https",
    ) -> Tuple[int, Dict[str, str], Dict[str, Any]]:
        norm_method = method.strip().upper()
        hdrs = _base_headers()
        raw_str = raw_body.decode("utf-8") if isinstance(raw_body, bytes) else raw_body

        try:
            auth = verify_request(
                norm_method,
                path,
                headers,
                raw_body,
                self.credentials,
                self.nonce_store,
                require_https=self.require_https,
                protocol=protocol,
                allow_ephemeral_nonce_store=self.allow_ephemeral_nonce_store,
                now_sec=self.now_sec_fn() if self.now_sec_fn else None,
            )
        except ConnectorAuthError as exc:
            return exc.status_code, hdrs, {"ok": False, "error": {"code": exc.code, "message": exc.message}}

        sub_route = _extract_subroute(path)
        if norm_method == "GET" and sub_route in ("/health", "/"):
            db_ok = bool(self.adapter.health_check())
            return (
                200 if db_ok else 503,
                hdrs,
                {
                    "ok": db_ok,
                    "status": "healthy" if db_ok else "error",
                    "connector": "growwithai-website-connector",
                    "connectorVersion": SDK_VERSION,
                    "protocolVersion": PROTOCOL_VERSION,
                    "schemaVersion": SCHEMA_VERSION,
                    "siteId": self.credentials.site_id,
                    "framework": self.framework,
                    "authenticationReady": True,
                    "databaseAdapterReady": db_ok,
                    "capabilities": self.adapter.capabilities(),
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                },
            )

        if norm_method == "GET" and sub_route == "/capabilities":
            return (
                200,
                hdrs,
                {
                    "ok": True,
                    "protocolVersion": PROTOCOL_VERSION,
                    "connectorVersion": SDK_VERSION,
                    "siteId": self.credentials.site_id,
                    "capabilities": self.adapter.capabilities(),
                },
            )

        if norm_method == "POST" and sub_route in ("/articles", "/test-draft"):
            try:
                payload = json.loads(raw_str or "{}")
            except json.JSONDecodeError:
                return 400, hdrs, {"ok": False, "error": {"code": "INVALID_JSON", "message": "Invalid JSON body."}}

            if not isinstance(payload, dict) or not payload.get("externalArticleId") or not payload.get("title") or not payload.get("contentHtml"):
                return (
                    400,
                    hdrs,
                    {"ok": False, "error": {"code": "VALIDATION_ERROR", "message": "externalArticleId, title, and contentHtml are required."}},
                )

            if sub_route == "/test-draft":
                payload["status"] = "draft"
                payload["isTestArticle"] = True

            status = payload.get("status", "draft")
            if status not in ("draft", "published", "scheduled"):
                status = "draft"
            payload["status"] = status

            idem_key = auth["idempotencyKey"] or f"ext:{payload['externalArticleId']}:{status}"
            if self.idempotency_store:
                cached = self.idempotency_store.get_idempotency_record(auth["siteId"], idem_key)
                if cached:
                    cached["body"]["deduplicated"] = True
                    return cached["statusCode"], hdrs, cached["body"]

            existing = self.adapter.find_article_by_external_id(str(payload["externalArticleId"]))
            if existing:
                dup_body = {
                    "ok": True,
                    "externalArticleId": existing["externalArticleId"],
                    "customerArticleId": existing["customerArticleId"],
                    "slug": existing["slug"],
                    "status": existing["status"],
                    "publishedUrl": existing["publishedUrl"],
                    "featuredImageUrl": existing["featuredImageUrl"],
                    "unsupportedFields": [],
                    "updatedAt": existing["updatedAt"],
                    "deduplicated": True,
                }
                if self.idempotency_store:
                    self.idempotency_store.save_idempotency_record(auth["siteId"], idem_key, 200, dup_body)
                return 200, hdrs, dup_body

            try:
                stored_img_url = None
                feat = payload.get("featuredImage")
                if isinstance(feat, dict) and feat.get("url"):
                    img_bytes, mime_type, ext = download_safe_featured_image(
                        str(feat["url"]),
                        skip_ssrf_in_tests=self.skip_media_fetch_ssrf_in_tests,
                        custom_fetcher=self.custom_media_fetcher,
                    )
                    if getattr(self.adapter, "store_featured_image", None):
                        slug = sanitize_slug(str(payload.get("slug") or payload["title"]))
                        stored_img_url = self.adapter.store_featured_image(
                            external_article_id=str(payload["externalArticleId"]),
                            slug=slug,
                            source_url=str(feat["url"]),
                            raw_bytes=img_bytes,
                            mime_type=mime_type,
                            filename=f"{slug}.{ext}",
                            alt_text=str(feat.get("altText") or ""),
                        )
                    else:
                        stored_img_url = str(feat["url"])

                payload["sanitizedHtml"] = sanitize_html(str(payload["contentHtml"]))
                payload["storedFeaturedImageUrl"] = stored_img_url
                created = self.adapter.create_article(payload)
                resp_body = {
                    "ok": True,
                    "externalArticleId": created["externalArticleId"],
                    "customerArticleId": created["customerArticleId"],
                    "slug": created["slug"],
                    "status": created["status"],
                    "publishedUrl": created["publishedUrl"],
                    "featuredImageUrl": created["featuredImageUrl"] or stored_img_url,
                    "unsupportedFields": [],
                    "updatedAt": created["updatedAt"],
                    "deduplicated": False,
                }
                if self.idempotency_store:
                    self.idempotency_store.save_idempotency_record(auth["siteId"], idem_key, 201, resp_body)
                return 201, hdrs, resp_body
            except ConnectorMediaError as exc:
                return exc.status_code, hdrs, {"ok": False, "error": {"code": exc.code, "message": exc.message}}

        m = re.match(r"^/articles/([^/]+)$", sub_route)
        if m:
            from urllib.parse import unquote

            ext_id = unquote(m.group(1))
            if norm_method == "GET":
                record = self.adapter.find_article_by_external_id(ext_id)
                if not record:
                    return 404, hdrs, {"ok": False, "error": {"code": "ARTICLE_NOT_FOUND", "message": "Article not found."}}
                return (
                    200,
                    hdrs,
                    {
                        "ok": True,
                        "externalArticleId": record["externalArticleId"],
                        "customerArticleId": record["customerArticleId"],
                        "slug": record["slug"],
                        "status": record["status"],
                        "publishedUrl": record["publishedUrl"],
                        "featuredImageUrl": record["featuredImageUrl"],
                        "unsupportedFields": [],
                        "updatedAt": record["updatedAt"],
                        "deduplicated": False,
                    },
                )
            if norm_method == "PATCH":
                try:
                    patch = json.loads(raw_str or "{}")
                except json.JSONDecodeError:
                    return 400, hdrs, {"ok": False, "error": {"code": "INVALID_JSON", "message": "Invalid JSON body."}}
                if not isinstance(patch, dict) or not patch:
                    return 400, hdrs, {"ok": False, "error": {"code": "VALIDATION_ERROR", "message": "Patch payload required."}}
                if patch.get("contentHtml"):
                    patch["sanitizedHtml"] = sanitize_html(str(patch["contentHtml"]))
                updated = self.adapter.update_article(ext_id, patch)
                if not updated:
                    return 404, hdrs, {"ok": False, "error": {"code": "ARTICLE_NOT_FOUND", "message": "Article not found."}}
                return (
                    200,
                    hdrs,
                    {
                        "ok": True,
                        "externalArticleId": updated["externalArticleId"],
                        "customerArticleId": updated["customerArticleId"],
                        "slug": updated["slug"],
                        "status": updated["status"],
                        "publishedUrl": updated["publishedUrl"],
                        "featuredImageUrl": updated["featuredImageUrl"],
                        "unsupportedFields": [],
                        "updatedAt": updated["updatedAt"],
                        "deduplicated": False,
                    },
                )

        return 404, hdrs, {"ok": False, "error": {"code": "NOT_FOUND", "message": f"Unsupported route {norm_method} {sub_route}"}}
