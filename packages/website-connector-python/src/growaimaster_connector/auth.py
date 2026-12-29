from __future__ import annotations

import logging
import time
from typing import Any, Dict, Mapping, Optional

from .signer import (
    BASE_PATH,
    LEGACY_BASE_PATH,
    MAX_BODY_BYTES,
    MAX_SKEW_SECONDS,
    NONCE_TTL_SECONDS,
    PROTOCOL_VERSION,
    SCHEMA_VERSION,
    SDK_VERSION,
    SUPPORTED_BASE_PATHS,
    ConnectorAuthError,
    ConnectorCredentials,
    NonceStore,
    build_canonical_string,
    compute_content_sha256,
    sign_request,
    verify_request,
)

_SENSITIVE_KEY_FRAGMENTS = ("secret", "token", "password", "signature", "authorization", "key")


def get_connector_logger(name: str = "growaimaster_connector") -> logging.Logger:
    """Return a structured connector logger configured safely without duplicate handlers."""
    logger = logging.getLogger(name)
    if not logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(
            logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s")
        )
        logger.addHandler(handler)
    return logger


def redact_secret(value: Optional[str], *, visible_prefix: int = 6) -> Optional[str]:
    """Return a masked preview of an identifier or redact secrets completely."""
    if value is None:
        return None
    clean = str(value).strip()
    if not clean:
        return ""
    if len(clean) <= visible_prefix:
        return "***"
    return f"{clean[:visible_prefix]}..."


def sanitize_log_context(context: Mapping[str, Any]) -> Dict[str, Any]:
    """Strip secrets, signatures, bearer tokens, and raw signing keys before logging."""
    safe: Dict[str, Any] = {}
    for raw_k, val in context.items():
        key = str(raw_k)
        lowered = key.lower()
        if any(frag in lowered for frag in _SENSITIVE_KEY_FRAGMENTS) and lowered not in ("keyid", "key_id"):
            safe[key] = "[REDACTED]"
        elif lowered in ("keyid", "key_id", "siteid", "site_id") and isinstance(val, str):
            safe[key] = redact_secret(val, visible_prefix=8)
        else:
            safe[key] = val
    return safe


class ConnectorAuthenticator:
    """High-level Protocol v1 request signer and verifier with key-rotation and replay protection."""

    def __init__(
        self,
        credentials: ConnectorCredentials,
        nonce_store: NonceStore,
        *,
        require_https: bool = True,
        allow_ephemeral_nonce_store: bool = False,
        max_skew_seconds: int = MAX_SKEW_SECONDS,
        max_body_bytes: int = MAX_BODY_BYTES,
        logger: Optional[logging.Logger] = None,
    ) -> None:
        self.credentials = credentials
        self.nonce_store = nonce_store
        self.require_https = require_https
        self.allow_ephemeral_nonce_store = allow_ephemeral_nonce_store
        self.max_skew_seconds = max_skew_seconds
        self.max_body_bytes = max_body_bytes
        self.logger = logger or get_connector_logger()

    @classmethod
    def from_env(
        cls,
        nonce_store: NonceStore,
        *,
        env: Optional[Mapping[str, str]] = None,
        require_https: bool = True,
        allow_ephemeral_nonce_store: bool = False,
    ) -> "ConnectorAuthenticator":
        import os

        creds = ConnectorCredentials.from_env(os.environ if env is None else env)
        return cls(
            credentials=creds,
            nonce_store=nonce_store,
            require_https=require_https,
            allow_ephemeral_nonce_store=allow_ephemeral_nonce_store,
        )

    def sign(
        self,
        method: str,
        path: str,
        *,
        raw_body: bytes | str = b"",
        idempotency_key: str = "",
        timestamp_sec: Optional[int] = None,
        nonce: Optional[str] = None,
    ) -> Dict[str, str]:
        return sign_request(
            method=method,
            path=path,
            site_id=self.credentials.site_id,
            key_id=self.credentials.key_id,
            signing_secret=self.credentials.signing_secret,
            raw_body=raw_body,
            idempotency_key=idempotency_key,
            timestamp_sec=timestamp_sec,
            nonce=nonce,
        )

    def verify(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes | str = b"",
        *,
        protocol: str = "https",
        now_sec: Optional[int] = None,
    ) -> Dict[str, str]:
        try:
            auth = verify_request(
                method=method,
                path=path,
                headers=headers,
                raw_body=raw_body,
                credentials=self.credentials,
                nonce_store=self.nonce_store,
                require_https=self.require_https,
                protocol=protocol,
                allow_ephemeral_nonce_store=self.allow_ephemeral_nonce_store,
                now_sec=now_sec,
                max_skew_seconds=self.max_skew_seconds,
                max_body_bytes=self.max_body_bytes,
            )
            self.logger.debug(
                "Verified request %s",
                sanitize_log_context({"method": method, "path": path, **auth}),
            )
            return auth
        except ConnectorAuthError as exc:
            self.logger.warning(
                "Authentication failed: %s",
                sanitize_log_context({"code": exc.code, "status": exc.status_code, "method": method, "path": path}),
            )
            raise

    def is_secondary_key_active(self, now_sec: Optional[int] = None) -> bool:
        if not (self.credentials.secondary_key_id and self.credentials.secondary_signing_secret):
            return False
        if not self.credentials.secondary_expires_at:
            return True
        from datetime import datetime

        try:
            exp_dt = datetime.fromisoformat(self.credentials.secondary_expires_at.replace("Z", "+00:00"))
            current = time.time() if now_sec is None else float(now_sec)
            return exp_dt.timestamp() > current
        except ValueError:
            return False


__all__ = [
    "BASE_PATH",
    "LEGACY_BASE_PATH",
    "MAX_BODY_BYTES",
    "MAX_SKEW_SECONDS",
    "NONCE_TTL_SECONDS",
    "PROTOCOL_VERSION",
    "SCHEMA_VERSION",
    "SDK_VERSION",
    "SUPPORTED_BASE_PATHS",
    "ConnectorAuthError",
    "ConnectorAuthenticator",
    "ConnectorCredentials",
    "NonceStore",
    "build_canonical_string",
    "compute_content_sha256",
    "get_connector_logger",
    "redact_secret",
    "sanitize_log_context",
    "sign_request",
    "verify_request",
]
