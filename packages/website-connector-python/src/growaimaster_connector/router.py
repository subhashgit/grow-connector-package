from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple, Union
from urllib.parse import unquote

from .media import ConnectorMediaError, download_safe_featured_image
from .sanitize import sanitize_html, sanitize_slug
from .signer import (
    BASE_PATH,
    CONNECTOR_NAME,
    PROTOCOL_VERSION,
    SCHEMA_VERSION,
    SDK_VERSION,
    SUPPORTED_BASE_PATHS,
    ConnectorAuthError,
    ConnectorCredentials,
    verify_request,
)

_SAFE_MEDIA_RE = re.compile(r"^/media/([A-Za-z0-9][A-Za-z0-9._-]{0,140}\.(png|jpe?g|webp))$", re.IGNORECASE)


def _base_headers() -> Dict[str, str]:
    return {
        "Content-Type": "application/json; charset=utf-8",
        "X-GWA-Protocol-Version": PROTOCOL_VERSION,
        "X-GWA-SDK-Version": SDK_VERSION,
    }


def _extract_subroute(path: str) -> str:
    path_only = path.split("?", 1)[0] or "/"
    norm = path_only.rstrip("/") if path_only != "/" else "/"
    for marker in SUPPORTED_BASE_PATHS:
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
        media_public_serve_dir: Optional[str] = None,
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
        self.media_public_serve_dir = media_public_serve_dir or getattr(adapter, "media_output_dir", None)
        self.storage_mode = getattr(adapter, "storage_mode", "connector_fallback")
        self.allow_connector_fallback = False
        self.operation_store: Dict[str, Dict[str, Any]] = {}
        self.cache_revalidator = None
        self.sitemap_handler = None

    def handle(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes | str,
        protocol: str = "https",
    ) -> Tuple[int, Dict[str, str], Dict[str, Any]]:
        status, res_headers, body = self.handle_http(
            method,
            path,
            headers,
            raw_body,
            protocol=protocol,
        )
        if isinstance(body, (bytes, bytearray)):
            return status, _base_headers(), {"ok": status == 200, "binary": True}
        return status, res_headers, body

    def handle_http(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes | str,
        protocol: str = "https",
    ) -> Tuple[int, Dict[str, str], Union[Dict[str, Any], bytes]]:
        norm_method = method.strip().upper()
        hdrs = _base_headers()
        raw_str = raw_body.decode("utf-8") if isinstance(raw_body, bytes) else raw_body
        sub_route = _extract_subroute(path)

        # Public verified raster image serving when configured (`GET /api/growwithai/v1/media/<filename>`)
        media_match = _SAFE_MEDIA_RE.match(sub_route)
        if norm_method == "GET" and media_match and self.media_public_serve_dir:
            safe_name = os.path.basename(media_match.group(1))
            base_dir = Path(self.media_public_serve_dir).resolve()
            target_path = (base_dir / safe_name).resolve()
            if str(target_path).startswith(str(base_dir) + os.sep) and target_path.is_file():
                ext = media_match.group(2).lower()
                mime = "image/png" if ext == "png" else "image/webp" if ext == "webp" else "image/jpeg"
                raw_img = target_path.read_bytes()
                return (
                    200,
                    {
                        "Content-Type": mime,
                        "Content-Length": str(len(raw_img)),
                        "Cache-Control": "public, max-age=31536000, immutable",
                        "X-Content-Type-Options": "nosniff",
                        "X-GWA-Protocol-Version": PROTOCOL_VERSION,
                        "X-GWA-SDK-Version": SDK_VERSION,
                    },
                    raw_img,
                )
            return 404, hdrs, {"ok": False, "error": {"code": "MEDIA_NOT_FOUND", "message": "Featured image file not found."}}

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
            if exc.code == "CREDENTIALS_NOT_CONFIGURED":
                return (
                    503,
                    hdrs,
                    {
                        "ok": False,
                        "status": "unconfigured",
                        "connector": CONNECTOR_NAME,
                        "connectorVersion": SDK_VERSION,
                        "protocolVersion": PROTOCOL_VERSION,
                        "authenticationReady": False,
                        "error": {"code": exc.code, "message": exc.message},
                    },
                )
            return exc.status_code, hdrs, {"ok": False, "error": {"code": exc.code, "message": exc.message}}

        if norm_method == "GET" and sub_route in ("/health", "/"):
            db_ok = bool(self.adapter.health_check())
            storage_mode = getattr(self.adapter, "storage_mode", "connector_fallback")
            return (
                200 if db_ok else 503,
                hdrs,
                {
                    "ok": db_ok,
                    "status": "healthy" if db_ok else "error",
                    "connector": CONNECTOR_NAME,
                    "connectorVersion": SDK_VERSION,
                    "protocolVersion": PROTOCOL_VERSION,
                    "schemaVersion": SCHEMA_VERSION,
                    "siteId": self.credentials.site_id,
                    "framework": self.framework,
                    "authenticationReady": True,
                    "databaseAdapterReady": db_ok,
                    "storageMode": storage_mode,
                    "databaseType": getattr(self.adapter, "database_type", "unknown"),
                    "ormAdapter": getattr(self.adapter, "orm_adapter", None),
                    "capabilities": {
                        **self.adapter.capabilities(),
                        "schemaDiscovery": callable(getattr(self.adapter, "discover_schema", None)),
                        "nativeMapping": callable(getattr(self.adapter, "validate_mapping", None)),
                        "cacheRevalidation": callable(self.cache_revalidator) or callable(getattr(self.adapter, "revalidate_cache", None)),
                        "sitemapUpdate": callable(getattr(self.adapter, "update_sitemap", None)),
                    },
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
                    "storageMode": getattr(self.adapter, "storage_mode", "connector_fallback"),
                    "databaseType": getattr(self.adapter, "database_type", "unknown"),
                    "ormAdapter": getattr(self.adapter, "orm_adapter", None),
                    "capabilities": {
                        **self.adapter.capabilities(),
                        "schemaDiscovery": callable(getattr(self.adapter, "discover_schema", None)),
                        "nativeMapping": callable(getattr(self.adapter, "validate_mapping", None)),
                    },
                },
            )

        if norm_method == "GET" and sub_route in ("/schema", "/models"):
            disc_fn = getattr(self.adapter, "discover_schema", None)
            if not callable(disc_fn):
                return (
                    200,
                    hdrs,
                    {
                        "ok": True,
                        "storageMode": "connector_fallback",
                        "databaseType": "unknown",
                        "ormAdapter": None,
                        "schemaVersionHash": "fallback_static",
                        "candidateModels": [],
                        "recommendedModel": None,
                        "suggestedMapping": None,
                        "discoveredAt": datetime.now(timezone.utc).isoformat(),
                    },
                )
            schema_res = disc_fn()
            if sub_route == "/models":
                return (
                    200,
                    hdrs,
                    {
                        "ok": True,
                        "storageMode": schema_res.get("storageMode", "native"),
                        "databaseType": schema_res.get("databaseType", "unknown"),
                        "ormAdapter": schema_res.get("ormAdapter"),
                        "schemaVersionHash": schema_res.get("schemaVersionHash"),
                        "recommendedModel": schema_res.get("recommendedModel"),
                        "models": [
                            {
                                "name": m["name"],
                                "tableName": m["tableName"],
                                "confidenceScore": m["confidenceScore"],
                                "matchedSignals": m.get("matchedSignals", []),
                                "fieldCount": len(m.get("fields", [])),
                                "relationshipCount": len(m.get("relationships", [])),
                            }
                            for m in schema_res.get("candidateModels", [])
                        ],
                    },
                )
            return 200, hdrs, schema_res

        if norm_method == "POST" and sub_route in ("/mapping/validate", "/mapping/preview"):
            try:
                req_json = json.loads(raw_str or "{}")
            except json.JSONDecodeError:
                return 400, hdrs, {"ok": False, "error": {"code": "INVALID_JSON", "message": "Invalid JSON body."}}
            fn_name = "preview_mapping" if sub_route == "/mapping/preview" else "validate_mapping"
            val_fn = getattr(self.adapter, fn_name, None) or getattr(self.adapter, "validate_mapping", None)
            if not callable(val_fn):
                return 501, hdrs, {"ok": False, "error": {"code": "SCHEMA_DISCOVERY_NOT_SUPPORTED", "message": "Adapter does not support native mapping validation."}}
            report = val_fn(req_json if isinstance(req_json, dict) else {})
            return (200 if report.get("valid") else 422), hdrs, report

        if norm_method == "POST" and sub_route == "/cache/revalidate":
            try:
                req_json = json.loads(raw_str or "{}")
            except json.JSONDecodeError:
                return 400, hdrs, {"ok": False, "error": {"code": "INVALID_JSON", "message": "Invalid JSON body."}}
            fn = getattr(self.adapter, "revalidate_cache", None) or self.cache_revalidator
            if callable(fn):
                out = fn(req_json if isinstance(req_json, dict) else {})
                return 200, hdrs, {"ok": True, **(out if isinstance(out, dict) else {})}
            return 200, hdrs, {"ok": True, "revalidatedPaths": [], "revalidatedTags": [], "message": "No cache revalidator registered; dynamic reads active."}

        if norm_method in ("GET", "POST") and sub_route in ("/sitemap", "/sitemap/status"):
            if norm_method == "GET":
                fn = getattr(self.adapter, "get_sitemap_status", None)
                if callable(fn):
                    return 200, hdrs, fn()
                return 200, hdrs, {"ok": True, "supported": False, "sitemapUrl": f"{getattr(self.adapter, 'site_url', '').rstrip('/')}/sitemap.xml", "lastUpdatedAt": None}
            try:
                req_json = json.loads(raw_str or "{}")
            except json.JSONDecodeError:
                return 400, hdrs, {"ok": False, "error": {"code": "INVALID_JSON", "message": "Invalid JSON body."}}
            fn = getattr(self.adapter, "update_sitemap", None)
            if callable(fn):
                return 200, hdrs, fn(req_json)
            return 200, hdrs, {"ok": True, "supported": False, "sitemapUrl": f"{getattr(self.adapter, 'site_url', '').rstrip('/')}/sitemap.xml", "lastUpdatedAt": datetime.now(timezone.utc).isoformat()}

        if norm_method == "POST" and sub_route in ("/articles", "/test-draft"):
            if self.storage_mode == "native" and not self.allow_connector_fallback and not callable(getattr(self.adapter, "discover_schema", None)):
                return 409, hdrs, {"ok": False, "error": {"code": "NATIVE_SCHEMA_NOT_CONFIGURED", "message": "Native database mode requires an active schema discovery adapter."}}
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
                caps = self.adapter.capabilities()
                unsupported: List[str] = []
                if not caps.get("seoMetadata") and (payload.get("seoTitle") or payload.get("seoDescription")):
                    unsupported.append("seoMetadata")
                if not caps.get("categories") and payload.get("categories"):
                    unsupported.append("categories")
                if not caps.get("tags") and payload.get("tags"):
                    unsupported.append("tags")
                resp_body = {
                    "ok": True,
                    "externalArticleId": created["externalArticleId"],
                    "customerArticleId": created["customerArticleId"],
                    "slug": created["slug"],
                    "status": created["status"],
                    "publishedUrl": created["publishedUrl"],
                    "featuredImageUrl": created["featuredImageUrl"] or stored_img_url,
                    "unsupportedFields": list(dict.fromkeys(unsupported + list(created.get("unsupportedFields") or []))),
                    "updatedAt": created["updatedAt"],
                    "deduplicated": False,
                }
                if self.idempotency_store:
                    self.idempotency_store.save_idempotency_record(auth["siteId"], idem_key, 201, resp_body)
                return 201, hdrs, resp_body
            except ConnectorMediaError as exc:
                return exc.status_code, hdrs, {"ok": False, "error": {"code": exc.code, "message": exc.message}}
            except ValueError as exc:
                return 422, hdrs, {"ok": False, "error": {"code": "MAPPING_VALIDATION_FAILED", "message": str(exc)}}

        m = re.match(r"^/articles/([^/]+)$", sub_route)
        if m:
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
            if norm_method in ("PATCH", "PUT"):
                try:
                    patch = json.loads(raw_str or "{}")
                except json.JSONDecodeError:
                    return 400, hdrs, {"ok": False, "error": {"code": "INVALID_JSON", "message": "Invalid JSON body."}}
                if not isinstance(patch, dict) or not patch:
                    return 400, hdrs, {"ok": False, "error": {"code": "VALIDATION_ERROR", "message": "Patch payload required."}}
                if patch.get("contentHtml"):
                    patch["sanitizedHtml"] = sanitize_html(str(patch["contentHtml"]))
                feat = patch.get("featuredImage")
                if isinstance(feat, dict) and feat.get("url"):
                    try:
                        img_bytes, mime_type, ext = download_safe_featured_image(
                            str(feat["url"]),
                            skip_ssrf_in_tests=self.skip_media_fetch_ssrf_in_tests,
                            custom_fetcher=self.custom_media_fetcher,
                        )
                        if getattr(self.adapter, "store_featured_image", None):
                            slug = sanitize_slug(str(patch.get("slug") or ext_id))
                            patch["storedFeaturedImageUrl"] = self.adapter.store_featured_image(
                                external_article_id=ext_id,
                                slug=slug,
                                source_url=str(feat["url"]),
                                raw_bytes=img_bytes,
                                mime_type=mime_type,
                                filename=f"{slug}.{ext}",
                                alt_text=str(feat.get("altText") or ""),
                            )
                        else:
                            patch["storedFeaturedImageUrl"] = str(feat["url"])
                    except ConnectorMediaError as exc:
                        return exc.status_code, hdrs, {"ok": False, "error": {"code": exc.code, "message": exc.message}}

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
            if norm_method == "DELETE":
                deleter = getattr(self.adapter, "delete_article", None)
                if not callable(deleter):
                    return (
                        501,
                        hdrs,
                        {
                            "ok": False,
                            "error": {
                                "code": "NOT_SUPPORTED",
                                "message": "Article deletion is not implemented by this database adapter.",
                            },
                        },
                    )
                deleted = bool(deleter(ext_id))
                if not deleted:
                    return 404, hdrs, {"ok": False, "error": {"code": "ARTICLE_NOT_FOUND", "message": "Article not found."}}
                return 200, hdrs, {"ok": True, "externalArticleId": ext_id, "deleted": True}

        op_m = re.match(r"^/operations/([^/]+)$", sub_route)
        if norm_method == "GET" and op_m:
            op_id = unquote(op_m.group(1))
            op = self.operation_store.get(op_id)
            if not op:
                return 404, hdrs, {"ok": False, "error": {"code": "OPERATION_NOT_FOUND", "message": f"Operation '{op_id}' not found."}}
            return 200, hdrs, op

        return 404, hdrs, {"ok": False, "error": {"code": "NOT_FOUND", "message": f"Unsupported route {norm_method} {sub_route}"}}
