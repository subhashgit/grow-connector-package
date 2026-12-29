from __future__ import annotations

import importlib.util
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Mapping, Optional, Tuple

from .auth import redact_secret
from .signer import CONNECTOR_NAME, PROTOCOL_VERSION, SCHEMA_VERSION, SDK_VERSION, ConnectorCredentials

_REQUIRED_ENV_GROUPS: Tuple[Tuple[str, str], ...] = (
    ("GROWAIMASTER_SITE_ID", "GROWWITHAI_SITE_ID"),
    ("GROWAIMASTER_KEY_ID", "GROWWITHAI_KEY_ID"),
    ("GROWAIMASTER_SIGNING_SECRET", "GROWWITHAI_SIGNING_SECRET"),
)


def _read_dotenv_flags(cwd: Path) -> Dict[str, bool]:
    flags: Dict[str, bool] = {}
    for fname in (".env.local", ".env"):
        fpath = cwd / fname
        if not fpath.is_file():
            continue
        for line in fpath.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            key, val = stripped.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if not val:
                continue
            for primary, legacy in _REQUIRED_ENV_GROUPS:
                if key in (primary, legacy):
                    flags[primary] = True
    return flags


def build_website_info(
    credentials: ConnectorCredentials,
    adapter: Any,
    *,
    framework: str = "python",
    cache_revalidator: Any = None,
) -> Dict[str, Any]:
    """Return Protocol v1 website capabilities and non-secret connection metadata."""
    caps = adapter.capabilities() if callable(getattr(adapter, "capabilities", None)) else {}
    return {
        "ok": True,
        "connector": CONNECTOR_NAME,
        "connectorVersion": SDK_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "schemaVersion": SCHEMA_VERSION,
        "siteId": credentials.site_id,
        "siteUrl": getattr(adapter, "site_url", None),
        "blogBasePath": getattr(adapter, "blog_base_path", "/blog"),
        "framework": framework,
        "storageMode": getattr(adapter, "storage_mode", "connector_fallback"),
        "databaseType": getattr(adapter, "database_type", "unknown"),
        "ormAdapter": getattr(adapter, "orm_adapter", None),
        "capabilities": {
            **caps,
            "schemaDiscovery": callable(getattr(adapter, "discover_schema", None)),
            "nativeMapping": callable(getattr(adapter, "validate_mapping", None)),
            "cacheRevalidation": callable(cache_revalidator) or callable(getattr(adapter, "revalidate_cache", None)),
            "sitemapUpdate": callable(getattr(adapter, "update_sitemap", None)),
        },
    }


def build_health_payload(
    credentials: ConnectorCredentials,
    adapter: Any,
    *,
    framework: str = "python",
    cache_revalidator: Any = None,
) -> Tuple[int, Dict[str, Any]]:
    """Evaluate database & credential readiness and return (http_status, health_json)."""
    if not credentials.has_hmac_credentials() and not credentials.has_bearer_credential():
        return (
            503,
            {
                "ok": False,
                "status": "unconfigured",
                "connector": CONNECTOR_NAME,
                "connectorVersion": SDK_VERSION,
                "protocolVersion": PROTOCOL_VERSION,
                "authenticationReady": False,
                "databaseAdapterReady": False,
                "error": {
                    "code": "CREDENTIALS_NOT_CONFIGURED",
                    "message": (
                        "GrowAImaster Connector is mounted, but GROWAIMASTER_SITE_ID / "
                        "GROWAIMASTER_KEY_ID / GROWAIMASTER_SIGNING_SECRET are not configured."
                    ),
                },
            },
        )

    db_ok = bool(adapter.health_check()) if callable(getattr(adapter, "health_check", None)) else False
    info = build_website_info(credentials, adapter, framework=framework, cache_revalidator=cache_revalidator)
    payload = {
        **info,
        "ok": db_ok,
        "status": "healthy" if db_ok else "error",
        "authenticationReady": True,
        "databaseAdapterReady": db_ok,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    return (200 if db_ok else 503), payload


def doctor_report(
    env: Optional[Mapping[str, str]] = None,
    *,
    cwd: Optional[Path] = None,
    adapter: Any = None,
) -> Dict[str, Any]:
    """Produce a secret-free diagnostic report safe for CLI output and admin logs."""
    resolved_env = os.environ if env is None else env
    creds = ConnectorCredentials.from_env(resolved_env)
    dotenv_flags = _read_dotenv_flags(cwd or Path.cwd()) if env is None else {}

    site_ok = bool(creds.site_id) or dotenv_flags.get("GROWAIMASTER_SITE_ID", False)
    key_ok = bool(creds.key_id) or dotenv_flags.get("GROWAIMASTER_KEY_ID", False)
    secret_ok = bool(creds.signing_secret) or dotenv_flags.get("GROWAIMASTER_SIGNING_SECRET", False)
    db_ready = bool(adapter.health_check()) if adapter is not None and callable(getattr(adapter, "health_check", None)) else None

    return {
        "ok": site_ok and key_ok and secret_ok,
        "sdk": CONNECTOR_NAME,
        "importPackage": "growaimaster_connector",
        "sdkVersion": SDK_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "siteIdConfigured": site_ok,
        "siteIdPreview": redact_secret(creds.site_id, visible_prefix=8),
        "keyIdConfigured": key_ok,
        "keyIdPreview": redact_secret(creds.key_id, visible_prefix=8),
        "signingSecretConfigured": secret_ok,
        "secondaryKeyConfigured": bool(creds.secondary_key_id and creds.secondary_signing_secret),
        "databaseAdapterReady": db_ready,
        "detectedFrameworks": [f for f in ("fastapi", "flask", "django") if importlib.util.find_spec(f) is not None],
        "detectedDrivers": [o for o in ("sqlalchemy", "pymongo", "psycopg", "pymysql") if importlib.util.find_spec(o) is not None],
    }


__all__ = [
    "build_health_payload",
    "build_website_info",
    "doctor_report",
]
