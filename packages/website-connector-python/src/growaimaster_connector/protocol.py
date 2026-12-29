from __future__ import annotations

from typing import Any, Dict, List, Mapping, Tuple

from .router import ConnectorRouter, _base_headers, _extract_subroute
from .sanitize import sanitize_html, sanitize_slug
from .signer import (
    BASE_PATH,
    CONNECTOR_NAME,
    LEGACY_BASE_PATH,
    LEGACY_CONNECTOR_NAME,
    PROTOCOL_VERSION,
    SCHEMA_VERSION,
    SDK_VERSION,
    SUPPORTED_BASE_PATHS,
)

SUPPORTED_ARTICLE_STATUSES: Tuple[str, ...] = ("draft", "published", "scheduled")

PROTOCOL_ENDPOINTS: Tuple[str, ...] = (
    "/health",
    "/capabilities",
    "/schema",
    "/models",
    "/mapping/validate",
    "/mapping/preview",
    "/cache/revalidate",
    "/sitemap",
    "/articles",
    "/test-draft",
    "/articles/{externalArticleId}",
    "/operations/{operationId}",
    "/media/{filename}",
)


class ProtocolValidationError(ValueError):
    """Raised when an incoming Protocol v1 payload violates structural requirements."""

    def __init__(self, code: str, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def extract_subroute(path: str) -> str:
    """Normalize `/api/growaimaster/v1/*` and `/api/growwithai/v1/*` URL paths to their sub-route."""
    return _extract_subroute(path)


def build_protocol_headers() -> Dict[str, str]:
    """Return standard GrowAImaster Protocol v1 response headers."""
    return _base_headers()


def validate_article_payload(payload: Mapping[str, Any]) -> Dict[str, Any]:
    """Validate and normalize a Protocol v1 article creation payload."""
    if not isinstance(payload, Mapping):
        raise ProtocolValidationError("VALIDATION_ERROR", "Article payload must be a JSON object.")

    ext_id = str(payload.get("externalArticleId") or "").strip()
    title = str(payload.get("title") or "").strip()
    content_html = str(payload.get("contentHtml") or "").strip()
    if not ext_id or not title or not content_html:
        raise ProtocolValidationError(
            "VALIDATION_ERROR",
            "externalArticleId, title, and contentHtml are required.",
        )

    raw_status = str(payload.get("status") or "draft").strip().lower()
    status = raw_status if raw_status in SUPPORTED_ARTICLE_STATUSES else "draft"

    normalized = dict(payload)
    normalized["externalArticleId"] = ext_id
    normalized["title"] = title
    normalized["slug"] = sanitize_slug(str(payload.get("slug") or title))
    normalized["contentHtml"] = content_html
    normalized["sanitizedHtml"] = sanitize_html(content_html)
    normalized["status"] = status
    return normalized


def validate_patch_payload(payload: Mapping[str, Any]) -> Dict[str, Any]:
    """Validate and sanitize a Protocol v1 article update/patch payload."""
    if not isinstance(payload, Mapping) or not payload:
        raise ProtocolValidationError("VALIDATION_ERROR", "Patch payload required.")

    normalized = dict(payload)
    if "slug" in normalized and normalized["slug"]:
        normalized["slug"] = sanitize_slug(str(normalized["slug"]))
    if "contentHtml" in normalized and normalized["contentHtml"]:
        normalized["sanitizedHtml"] = sanitize_html(str(normalized["contentHtml"]))
    if "status" in normalized:
        raw_status = str(normalized["status"] or "").strip().lower()
        normalized["status"] = raw_status if raw_status in SUPPORTED_ARTICLE_STATUSES else "draft"
    return normalized


def supported_endpoints_for_prefix(prefix: str = BASE_PATH) -> List[str]:
    base = "/" + prefix.strip("/")
    return [f"{base}{route}" for route in PROTOCOL_ENDPOINTS]


__all__ = [
    "BASE_PATH",
    "CONNECTOR_NAME",
    "LEGACY_BASE_PATH",
    "LEGACY_CONNECTOR_NAME",
    "PROTOCOL_ENDPOINTS",
    "PROTOCOL_VERSION",
    "SCHEMA_VERSION",
    "SDK_VERSION",
    "SUPPORTED_ARTICLE_STATUSES",
    "SUPPORTED_BASE_PATHS",
    "ConnectorRouter",
    "ProtocolValidationError",
    "build_protocol_headers",
    "extract_subroute",
    "supported_endpoints_for_prefix",
    "validate_article_payload",
    "validate_patch_payload",
]
