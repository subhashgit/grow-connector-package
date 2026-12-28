from __future__ import annotations

import ipaddress
import socket
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable, Dict, Optional, Tuple

MAX_IMAGE_BYTES = 10 * 1024 * 1024
ALLOWED_IMAGE_MIMES = {"image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"}


class ConnectorMediaError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def _is_public_ip(raw_ip: str) -> bool:
    try:
        ip_obj = ipaddress.ip_address(raw_ip.strip("[]"))
        return not (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        )
    except ValueError:
        return False


def assert_safe_public_media_url(raw_url: str) -> str:
    parsed = urllib.parse.urlparse(raw_url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ConnectorMediaError("UNSAFE_MEDIA_URL", "Featured image URL must use HTTP or HTTPS.")
    host = parsed.hostname.lower().strip("[]")
    if host in ("localhost",) or host.endswith(".localhost") or host.endswith(".local"):
        raise ConnectorMediaError("SSRF_BLOCKED", "Local featured image hosts are blocked.")
    try:
        ipaddress.ip_address(host)
        if not _is_public_ip(host):
            raise ConnectorMediaError("SSRF_BLOCKED", "Private/metadata image IP addresses are blocked.")
        return raw_url
    except ValueError:
        pass

    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror as exc:
        raise ConnectorMediaError("DNS_RESOLUTION_FAILED", f"Could not resolve image hostname {host}.") from exc
    if not infos:
        raise ConnectorMediaError("DNS_RESOLUTION_FAILED", f"No DNS records for {host}.")
    for info in infos:
        addr = info[4][0]
        if not _is_public_ip(addr):
            raise ConnectorMediaError("SSRF_BLOCKED", "Featured image hostname resolved to a private/reserved IP.")
    return raw_url


def detect_image_mime(data: bytes) -> Optional[str]:
    if len(data) < 12:
        return None
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[4:8] == b"ftyp":
        return "image/avif"
    return None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


def download_safe_featured_image(
    url: str,
    *,
    skip_ssrf_in_tests: bool = False,
    custom_fetcher: Optional[Callable[[str], Tuple[bytes, str]]] = None,
    max_bytes: int = MAX_IMAGE_BYTES,
) -> Tuple[bytes, str, str]:
    if custom_fetcher is not None:
        raw_bytes, declared_mime = custom_fetcher(url)
        if not raw_bytes or len(raw_bytes) > max_bytes:
            raise ConnectorMediaError("IMAGE_SIZE_INVALID", "Image size exceeds allowed limit.")
        detected = detect_image_mime(raw_bytes) or declared_mime
        if detected not in ALLOWED_IMAGE_MIMES:
            raise ConnectorMediaError("INVALID_IMAGE_TYPE", f"Unsupported image MIME type: {detected}")
        ext = detected.split("/")[1].replace("jpeg", "jpg")
        return raw_bytes, detected, ext

    current = url if skip_ssrf_in_tests else assert_safe_public_media_url(url)
    opener = urllib.request.build_opener(_NoRedirectHandler())
    raw_bytes = b""
    for _ in range(4):
        req = urllib.request.Request(current, headers={"Accept": "image/*"})
        try:
            with opener.open(req, timeout=15) as resp:
                raw_bytes = resp.read(max_bytes + 1)
                break
        except urllib.error.HTTPError as err:
            if 300 <= err.code < 400 and err.headers.get("Location"):
                next_url = urllib.parse.urljoin(current, err.headers["Location"])
                current = next_url if skip_ssrf_in_tests else assert_safe_public_media_url(next_url)
                continue
            raise ConnectorMediaError("IMAGE_DOWNLOAD_FAILED", f"Failed to fetch image (HTTP {err.code}).", 502) from err
    if not raw_bytes or len(raw_bytes) > max_bytes:
        raise ConnectorMediaError("IMAGE_SIZE_INVALID", "Image empty or exceeds size limit.")
    mime = detect_image_mime(raw_bytes)
    if mime not in ALLOWED_IMAGE_MIMES:
        raise ConnectorMediaError("INVALID_IMAGE_BYTES", "Downloaded featured image failed magic-byte verification.")
    ext = mime.split("/")[1].replace("jpeg", "jpg")
    return raw_bytes, mime, ext
