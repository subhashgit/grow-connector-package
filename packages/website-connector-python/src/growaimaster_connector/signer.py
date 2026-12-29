from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Dict, List, Mapping, Optional, Protocol

PROTOCOL_VERSION = "1.0"
SCHEMA_VERSION = "2026-01"
SDK_VERSION = "1.0.0"
BASE_PATH = "/api/growaimaster/v1"
LEGACY_BASE_PATH = "/api/growwithai/v1"
SUPPORTED_BASE_PATHS = (BASE_PATH, LEGACY_BASE_PATH)
CONNECTOR_NAME = "growaimaster-website-connector"
LEGACY_CONNECTOR_NAME = "growwithai-website-connector"
MAX_SKEW_SECONDS = 300
NONCE_TTL_SECONDS = 600
MAX_BODY_BYTES = 2 * 1024 * 1024


class ConnectorAuthError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 401) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


@dataclass
class ConnectorCredentials:
    site_id: str
    key_id: str
    signing_secret: str
    secondary_key_id: Optional[str] = None
    secondary_signing_secret: Optional[str] = None
    secondary_expires_at: Optional[str] = None
    revoked_key_ids: List[str] = field(default_factory=list)
    bearer_token: Optional[str] = None

    @classmethod
    def from_env(cls, env: Mapping[str, str] = os.environ) -> "ConnectorCredentials":
        revoked_raw = (env.get("GROWAIMASTER_REVOKED_KEY_IDS") or env.get("GROWWITHAI_REVOKED_KEY_IDS") or "").strip()
        revoked = [r.strip() for r in revoked_raw.split(",") if r.strip()] if revoked_raw else []
        return cls(
            site_id=(env.get("GROWAIMASTER_SITE_ID") or env.get("GROWWITHAI_SITE_ID") or "").strip(),
            key_id=(env.get("GROWAIMASTER_KEY_ID") or env.get("GROWWITHAI_KEY_ID") or "").strip(),
            signing_secret=(env.get("GROWAIMASTER_SIGNING_SECRET") or env.get("GROWWITHAI_SIGNING_SECRET") or "").strip(),
            secondary_key_id=(env.get("GROWAIMASTER_SECONDARY_KEY_ID") or env.get("GROWWITHAI_SECONDARY_KEY_ID") or "").strip() or None,
            secondary_signing_secret=(env.get("GROWAIMASTER_SECONDARY_SIGNING_SECRET") or env.get("GROWWITHAI_SECONDARY_SIGNING_SECRET") or "").strip() or None,
            secondary_expires_at=(env.get("GROWAIMASTER_SECONDARY_EXPIRES_AT") or env.get("GROWWITHAI_SECONDARY_EXPIRES_AT") or "").strip() or None,
            revoked_key_ids=revoked,
            bearer_token=(env.get("GROWAIMASTER_API_KEY") or env.get("GROWWITHAI_API_KEY") or "").strip() or None,
        )

    def has_hmac_credentials(self) -> bool:
        return bool(self.site_id.strip() and self.key_id.strip() and self.signing_secret.strip())

    def has_bearer_credential(self) -> bool:
        return bool(self.site_id.strip() and (self.bearer_token or "").strip())


class NonceStore(Protocol):
    is_ephemeral: bool

    def reserve_nonce(
        self,
        site_id: str,
        nonce: str,
        timestamp_sec: int,
        ttl_seconds: int = NONCE_TTL_SECONDS,
        now_sec: Optional[int] = None,
    ) -> bool:
        ...


def compute_content_sha256(raw_body: bytes) -> str:
    return hashlib.sha256(raw_body).hexdigest().lower()


def build_canonical_string(
    method: str,
    path: str,
    timestamp: int | str,
    nonce: str,
    content_sha256: str,
    idempotency_key: str = "",
) -> str:
    return (
        f"{method.strip().upper()}\n"
        f"{path.strip() or '/'}\n"
        f"{str(timestamp).strip()}\n"
        f"{nonce.strip()}\n"
        f"{content_sha256.strip().lower()}\n"
        f"{idempotency_key.strip()}"
    )


def sign_request(
    method: str,
    path: str,
    site_id: str,
    key_id: str,
    signing_secret: str,
    raw_body: bytes | str = b"",
    idempotency_key: str = "",
    timestamp_sec: Optional[int] = None,
    nonce: Optional[str] = None,
) -> Dict[str, str]:
    body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else raw_body
    ts = int(time.time()) if timestamp_sec is None else timestamp_sec
    nonce_val = nonce or secrets.token_hex(16)
    sha = compute_content_sha256(body_bytes)
    canonical = build_canonical_string(method, path, ts, nonce_val, sha, idempotency_key)
    digest = hmac.new(signing_secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest().lower()
    headers = {
        "X-GWA-Site-ID": site_id,
        "X-GWA-Key-ID": key_id,
        "X-GWA-Timestamp": str(ts),
        "X-GWA-Nonce": nonce_val,
        "X-GWA-Content-SHA256": sha,
        "X-GWA-Signature": f"v1={digest}",
    }
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    return headers


def verify_request(
    method: str,
    path: str,
    headers: Mapping[str, str],
    raw_body: bytes | str,
    credentials: ConnectorCredentials,
    nonce_store: NonceStore,
    require_https: bool = True,
    protocol: str = "https",
    allow_ephemeral_nonce_store: bool = False,
    now_sec: Optional[int] = None,
    max_skew_seconds: int = MAX_SKEW_SECONDS,
    max_body_bytes: int = MAX_BODY_BYTES,
) -> Dict[str, str]:
    body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else raw_body
    if len(body_bytes) > max_body_bytes:
        raise ConnectorAuthError("PAYLOAD_TOO_LARGE", "Request body exceeds limit.", 413)

    env_mode = os.environ.get("ENV", os.environ.get("APP_ENV", "production")).lower()
    if getattr(nonce_store, "is_ephemeral", False) and env_mode == "production" and not allow_ephemeral_nonce_store:
        raise ConnectorAuthError(
            "NONCE_STORE_NOT_PERSISTENT",
            "In-memory nonce store disallowed in production.",
            500,
        )

    norm = {k.lower(): str(v).strip() for k, v in headers.items()}
    effective_proto = norm.get("x-forwarded-proto", protocol).split(",")[0].strip().lower()
    if require_https and effective_proto and effective_proto != "https":
        raise ConnectorAuthError("HTTPS_REQUIRED", "GrowAImaster Connector requires HTTPS.", 403)

    # Distinguish active route missing server env credentials from invalid/mismatched credentials
    if not credentials.has_hmac_credentials() and not credentials.has_bearer_credential():
        raise ConnectorAuthError(
            "CREDENTIALS_NOT_CONFIGURED",
            "GrowAImaster Connector route is active, but server environment variables "
            "(GROWAIMASTER_SITE_ID, GROWAIMASTER_KEY_ID, GROWAIMASTER_SIGNING_SECRET, or legacy GROWWITHAI_* variables) are not configured.",
            503,
        )

    sig_header = norm.get("x-gwa-signature", "")
    auth_header = norm.get("authorization", "")
    if not sig_header and auth_header.startswith("Bearer ") and credentials.bearer_token:
        token = auth_header[7:].strip()
        if not hmac.compare_digest(token, credentials.bearer_token):
            raise ConnectorAuthError("INVALID_BEARER_TOKEN", "Invalid Bearer token.", 401)
        header_site = norm.get("x-gwa-site-id", "")
        if header_site and not hmac.compare_digest(header_site, credentials.site_id):
            raise ConnectorAuthError("SITE_ID_MISMATCH", "Site ID mismatch.", 401)
        return {
            "authMode": "bearer",
            "siteId": credentials.site_id,
            "keyId": credentials.key_id,
            "nonce": norm.get("x-gwa-nonce", ""),
            "idempotencyKey": norm.get("idempotency-key", ""),
        }

    site_id = norm.get("x-gwa-site-id", "")
    key_id = norm.get("x-gwa-key-id", "")
    ts_raw = norm.get("x-gwa-timestamp", "")
    nonce = norm.get("x-gwa-nonce", "")
    sha_header = norm.get("x-gwa-content-sha256", "").lower()
    idem = norm.get("idempotency-key", "")

    if not site_id or not hmac.compare_digest(site_id, credentials.site_id):
        raise ConnectorAuthError("INVALID_SITE_ID", "Missing or invalid X-GWA-Site-ID header.", 401)
    if not key_id:
        raise ConnectorAuthError("MISSING_KEY_ID", "Missing X-GWA-Key-ID header.", 401)
    if not ts_raw.isdigit():
        raise ConnectorAuthError("INVALID_TIMESTAMP", "Missing or invalid X-GWA-Timestamp header.", 401)

    ts = int(ts_raw)
    now = int(time.time()) if now_sec is None else now_sec
    if abs(now - ts) > max_skew_seconds:
        raise ConnectorAuthError("TIMESTAMP_EXPIRED", "Request timestamp expired.", 401)

    if len(nonce) < 8 or len(nonce) > 160:
        raise ConnectorAuthError("INVALID_NONCE", "Missing or invalid X-GWA-Nonce.", 401)

    if len(sha_header) != 64 or any(c not in "0123456789abcdef" for c in sha_header):
        raise ConnectorAuthError("INVALID_CONTENT_HASH", "Missing or malformed X-GWA-Content-SHA256.", 401)

    actual_sha = compute_content_sha256(body_bytes)
    if not hmac.compare_digest(actual_sha, sha_header):
        raise ConnectorAuthError("BODY_HASH_MISMATCH", "X-GWA-Content-SHA256 mismatch.", 401)

    provided_hex = sig_header[3:].lower() if sig_header.lower().startswith("v1=") else sig_header.lower()
    if len(provided_hex) != 64 or any(c not in "0123456789abcdef" for c in provided_hex):
        raise ConnectorAuthError("MISSING_SIGNATURE", "Missing or malformed X-GWA-Signature.", 401)

    if key_id in credentials.revoked_key_ids:
        raise ConnectorAuthError("KEY_REVOKED", "Key has been revoked.", 401)

    secret: Optional[str] = None
    if key_id == credentials.key_id and credentials.signing_secret:
        secret = credentials.signing_secret
    elif credentials.secondary_key_id and key_id == credentials.secondary_key_id and credentials.secondary_signing_secret:
        if credentials.secondary_expires_at:
            try:
                exp_dt = datetime.fromisoformat(credentials.secondary_expires_at.replace("Z", "+00:00"))
                if exp_dt.timestamp() <= now:
                    raise ConnectorAuthError("ROTATED_KEY_EXPIRED", "Rotated key expired.", 401)
            except ValueError as exc:
                raise ConnectorAuthError("ROTATED_KEY_EXPIRED", "Invalid secondary expiry.", 401) from exc
        secret = credentials.secondary_signing_secret

    if secret is None:
        raise ConnectorAuthError("UNKNOWN_KEY_ID", "Unknown key identifier.", 401)

    canonical = build_canonical_string(method, path, ts, nonce, actual_sha, idem)
    expected_hex = hmac.new(secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest().lower()
    if not hmac.compare_digest(expected_hex, provided_hex):
        raise ConnectorAuthError("INVALID_SIGNATURE", "HMAC signature mismatch.", 401)

    if not nonce_store.reserve_nonce(site_id, nonce, ts, NONCE_TTL_SECONDS, now):
        raise ConnectorAuthError("NONCE_REPLAYED", "Nonce has already been used.", 409)

    return {
        "authMode": "hmac_v1",
        "siteId": site_id,
        "keyId": key_id,
        "nonce": nonce,
        "idempotencyKey": idem,
    }
