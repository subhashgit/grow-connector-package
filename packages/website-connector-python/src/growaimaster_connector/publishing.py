from __future__ import annotations

import ipaddress
import socket
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple
from urllib.parse import urlparse

from .auth import get_connector_logger, sanitize_log_context
from .media import ConnectorMediaError, download_safe_featured_image
from .protocol import ProtocolValidationError, validate_article_payload, validate_patch_payload
from .sanitize import sanitize_slug

_SOFT_404_MARKERS = (
    "post not found",
    "article not found",
    "page not found",
    "404 not found",
)


@dataclass
class ValidationResult:
    valid: bool
    errors: List[str] = field(default_factory=list)
    normalized_payload: Dict[str, Any] = field(default_factory=dict)
    mapping_report: Optional[Dict[str, Any]] = None


def validate_content_before_publish(
    payload: Mapping[str, Any],
    adapter: Any = None,
) -> ValidationResult:
    """Validate article structure, sanitize HTML/slugs, and run native mapping checks if configured."""
    try:
        normalized = validate_article_payload(payload)
    except ProtocolValidationError as exc:
        return ValidationResult(valid=False, errors=[exc.message])

    mapping_report: Optional[Dict[str, Any]] = None
    val_fn = getattr(adapter, "validate_mapping", None) if adapter is not None else None
    native_mapping = payload.get("nativeMapping")
    if callable(val_fn) and isinstance(native_mapping, Mapping):
        mapping_report = val_fn(dict(native_mapping))
        if isinstance(mapping_report, Mapping) and not mapping_report.get("valid", False):
            missing = mapping_report.get("requiredMissing") or []
            errs = [f"Unmapped required database column: {col}" for col in missing] or [
                str(mapping_report.get("message") or "Native schema mapping validation failed.")
            ]
            return ValidationResult(
                valid=False,
                errors=errs,
                normalized_payload=normalized,
                mapping_report=dict(mapping_report),
            )

    return ValidationResult(
        valid=True,
        errors=[],
        normalized_payload=normalized,
        mapping_report=dict(mapping_report) if isinstance(mapping_report, Mapping) else None,
    )


def _assert_safe_public_web_url(raw_url: str, *, allow_private_in_tests: bool = False) -> str:
    parsed = urlparse(raw_url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError(f"Unsupported public URL: {raw_url}")
    if not allow_private_in_tests:
        host = parsed.hostname.lower()
        if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
            raise ValueError(f"Blocked internal hostname during URL verification: {host}")
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
            for _fam, _type, _proto, _canon, sockaddr in infos:
                ip = ipaddress.ip_address(sockaddr[0].split("%", 1)[0])
                if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                    raise ValueError(f"Blocked non-public IP address during URL verification: {ip}")
        except socket.gaierror as exc:
            raise ValueError(f"Unable to resolve hostname '{host}': {exc}") from exc
    return parsed.geturl()


def verify_public_url(
    url: str,
    *,
    expected_title: Optional[str] = None,
    timeout: float = 5.0,
    allow_private_in_tests: bool = False,
    custom_fetcher: Optional[Callable[[str], Tuple[int, str]]] = None,
) -> Dict[str, Any]:
    """Verify a published article URL resolves over HTTP 2xx cleanly and is not a Soft-404."""
    if custom_fetcher is not None:
        status, html_text = custom_fetcher(url)
    else:
        safe_url = _assert_safe_public_web_url(url, allow_private_in_tests=allow_private_in_tests)
        req = urllib.request.Request(
            safe_url,
            method="GET",
            headers={"User-Agent": "GrowAImaster-Python-SDK/1.0 (+https://growaimaster.com)"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = int(getattr(resp, "status", 200))
                html_text = resp.read(256 * 1024).decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            status = int(exc.code)
            html_text = exc.read(64 * 1024).decode("utf-8", errors="replace")

    lowered = html_text.lower()
    soft_404 = status == 200 and any(marker in lowered for marker in _SOFT_404_MARKERS)
    title_found = True if not expected_title else expected_title.lower() in lowered
    ok = (200 <= status < 300) and not soft_404

    return {
        "ok": ok,
        "url": url,
        "httpStatus": status,
        "soft404": soft_404,
        "titleMatched": title_found,
    }


class ContentPublisher:
    """High-level article creation, update, status lookup, deletion, and public URL verification."""

    def __init__(
        self,
        adapter: Any,
        *,
        skip_media_fetch_ssrf_in_tests: bool = False,
        custom_media_fetcher: Optional[Callable[[str], Tuple[bytes, str]]] = None,
    ) -> None:
        self.adapter = adapter
        self.skip_media_fetch_ssrf_in_tests = skip_media_fetch_ssrf_in_tests
        self.custom_media_fetcher = custom_media_fetcher
        self.logger = get_connector_logger()

    def _maybe_store_media(self, payload: Mapping[str, Any], ext_id: str) -> Optional[str]:
        feat = payload.get("featuredImage")
        if not isinstance(feat, Mapping) or not feat.get("url"):
            return None
        img_bytes, mime_type, ext = download_safe_featured_image(
            str(feat["url"]),
            skip_ssrf_in_tests=self.skip_media_fetch_ssrf_in_tests,
            custom_fetcher=self.custom_media_fetcher,
        )
        if callable(getattr(self.adapter, "store_featured_image", None)):
            slug = sanitize_slug(str(payload.get("slug") or payload.get("title") or ext_id))
            return self.adapter.store_featured_image(
                external_article_id=ext_id,
                slug=slug,
                source_url=str(feat["url"]),
                raw_bytes=img_bytes,
                mime_type=mime_type,
                filename=f"{slug}.{ext}",
                alt_text=str(feat.get("altText") or ""),
            )
        return str(feat["url"])

    def create_article(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        validation = validate_content_before_publish(payload, self.adapter)
        if not validation.valid:
            raise ProtocolValidationError("VALIDATION_ERROR", "; ".join(validation.errors))

        clean = dict(validation.normalized_payload)
        existing = self.adapter.find_article_by_external_id(clean["externalArticleId"])
        if existing:
            return {**existing, "ok": True, "deduplicated": True}

        stored_img = self._maybe_store_media(clean, clean["externalArticleId"])
        clean["storedFeaturedImageUrl"] = stored_img
        created = self.adapter.create_article(clean)
        self.logger.info(
            "Created article %s",
            sanitize_log_context({"externalArticleId": created.get("externalArticleId"), "status": created.get("status")}),
        )
        return {**created, "ok": True, "deduplicated": False}

    def publish_article(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        pub_payload = dict(payload)
        pub_payload["status"] = "published"
        return self.create_article(pub_payload)

    def update_article(self, external_article_id: str, patch: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
        clean = validate_patch_payload(patch)
        try:
            stored_img = self._maybe_store_media(clean, external_article_id)
            if stored_img is not None:
                clean["storedFeaturedImageUrl"] = stored_img
        except ConnectorMediaError:
            raise
        return self.adapter.update_article(external_article_id, clean)

    def get_status(self, external_article_id: str) -> Optional[Dict[str, Any]]:
        record = self.adapter.find_article_by_external_id(external_article_id)
        if not record:
            return None
        return {
            "ok": True,
            "externalArticleId": record["externalArticleId"],
            "customerArticleId": record["customerArticleId"],
            "slug": record["slug"],
            "status": record["status"],
            "publishedUrl": record["publishedUrl"],
            "updatedAt": record["updatedAt"],
        }

    def delete_article(self, external_article_id: str) -> bool:
        deleter = getattr(self.adapter, "delete_article", None)
        if not callable(deleter):
            raise NotImplementedError("Connected database adapter does not implement delete_article().")
        return bool(deleter(external_article_id))

    def verify_published_url(
        self,
        external_article_id: str,
        *,
        allow_private_in_tests: bool = False,
        custom_fetcher: Optional[Callable[[str], Tuple[int, str]]] = None,
    ) -> Dict[str, Any]:
        record = self.adapter.find_article_by_external_id(external_article_id)
        if not record or not record.get("publishedUrl"):
            return {"ok": False, "reason": "ARTICLE_OR_URL_NOT_FOUND"}
        return verify_public_url(
            str(record["publishedUrl"]),
            expected_title=str(record.get("title") or "") or None,
            allow_private_in_tests=allow_private_in_tests,
            custom_fetcher=custom_fetcher,
        )


__all__ = [
    "ContentPublisher",
    "ValidationResult",
    "validate_content_before_publish",
    "verify_public_url",
]
