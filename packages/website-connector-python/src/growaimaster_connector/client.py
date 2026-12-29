from __future__ import annotations

import os
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple, Union

from .adapters import SqliteConnectorStore
from .auth import ConnectorAuthenticator, ConnectorCredentials
from .health import build_health_payload, build_website_info, doctor_report
from .integrations import get_default_connector_store, register_growaimaster
from .native_schema import SqliteNativeBlogAdapter
from .publishing import ContentPublisher
from .router import ConnectorRouter


class GrowAImasterConfigError(RuntimeError):
    """Raised when GrowAImaster client credentials or adapters are misconfigured."""


class GrowAImasterClient:
    """
    Unified Python entry point for GrowAImaster Website Connector Protocol v1.

    Supports both:
    - Zero-config SQLite store or custom Native Schema adapters (`SqliteNativeBlogAdapter`, `SqlAlchemyNativeBlogAdapter`, etc.)
    - Both `GROWAIMASTER_*` and backward-compatible `GROWWITHAI_*` environment variables
    - Both `/api/growaimaster/v1/*` and `/api/growwithai/v1/*` endpoints
    """

    def __init__(
        self,
        *,
        credentials: ConnectorCredentials,
        adapter: Any,
        nonce_store: Any = None,
        idempotency_store: Any = None,
        framework: str = "python",
        require_https: bool = True,
        allow_ephemeral_nonce_store: bool = False,
        skip_media_fetch_ssrf_in_tests: bool = False,
        custom_media_fetcher: Optional[Callable[[str], Tuple[bytes, str]]] = None,
    ) -> None:
        resolved_nonce = nonce_store or adapter
        self.credentials = credentials
        self.adapter = adapter
        self.framework = framework
        self.authenticator = ConnectorAuthenticator(
            credentials=credentials,
            nonce_store=resolved_nonce,
            require_https=require_https,
            allow_ephemeral_nonce_store=allow_ephemeral_nonce_store,
        )
        self.publisher = ContentPublisher(
            adapter=adapter,
            skip_media_fetch_ssrf_in_tests=skip_media_fetch_ssrf_in_tests,
            custom_media_fetcher=custom_media_fetcher,
        )
        self.router = ConnectorRouter(
            credentials=credentials,
            adapter=adapter,
            nonce_store=resolved_nonce,
            idempotency_store=idempotency_store,
            framework=framework,
            require_https=require_https,
            allow_ephemeral_nonce_store=allow_ephemeral_nonce_store,
            skip_media_fetch_ssrf_in_tests=skip_media_fetch_ssrf_in_tests,
            custom_media_fetcher=custom_media_fetcher,
        )

    @classmethod
    def from_env(
        cls,
        *,
        env: Optional[Mapping[str, str]] = None,
        adapter: Any = None,
        sqlite_path: Optional[str] = None,
        native_db_path: Optional[str] = None,
        site_url: Optional[str] = None,
        blog_base_path: str = "/blog",
        framework: str = "python",
        require_https: Optional[bool] = None,
        strict: bool = False,
        skip_media_fetch_ssrf_in_tests: bool = False,
        custom_media_fetcher: Optional[Callable[[str], Tuple[bytes, str]]] = None,
    ) -> "GrowAImasterClient":
        resolved_env = os.environ if env is None else env
        creds = ConnectorCredentials.from_env(resolved_env)
        if strict and not creds.has_hmac_credentials() and not creds.has_bearer_credential():
            raise GrowAImasterConfigError(
                "Missing GrowAImaster credentials. Configure GROWAIMASTER_SITE_ID, GROWAIMASTER_KEY_ID, and GROWAIMASTER_SIGNING_SECRET."
            )

        resolved_url = (
            site_url
            or resolved_env.get("SITE_URL")
            or resolved_env.get("PUBLIC_SITE_URL")
            or "http://localhost:8000"
        ).strip()
        if adapter is not None:
            active_adapter = adapter
        elif native_db_path:
            active_adapter = SqliteNativeBlogAdapter(
                db_path=native_db_path,
                site_url=resolved_url,
                blog_base_path=blog_base_path,
            )
        elif sqlite_path:
            active_adapter = SqliteConnectorStore(
                db_path=sqlite_path,
                site_url=resolved_url,
                blog_base_path=blog_base_path,
            )
        else:
            active_adapter = get_default_connector_store(site_url=resolved_url)

        env_req_https = resolved_env.get("GROWAIMASTER_REQUIRE_HTTPS") or resolved_env.get("GWA_REQUIRE_HTTPS")
        if require_https is not None:
            resolved_https = require_https
        elif env_req_https is not None:
            resolved_https = env_req_https.lower() != "false"
        else:
            resolved_https = (resolved_env.get("ENV") or resolved_env.get("APP_ENV") or "production").lower() == "production"

        return cls(
            credentials=creds,
            adapter=active_adapter,
            nonce_store=active_adapter,
            idempotency_store=active_adapter if hasattr(active_adapter, "get_idempotency_record") else None,
            framework=framework,
            require_https=resolved_https,
            skip_media_fetch_ssrf_in_tests=skip_media_fetch_ssrf_in_tests,
            custom_media_fetcher=custom_media_fetcher,
        )

    def doctor(self) -> Dict[str, Any]:
        return doctor_report(adapter=self.adapter)

    def health(self) -> Tuple[int, Dict[str, Any]]:
        return build_health_payload(self.credentials, self.adapter, framework=self.framework)

    def website_info(self) -> Dict[str, Any]:
        return build_website_info(self.credentials, self.adapter, framework=self.framework)

    def discover_schema(self) -> Dict[str, Any]:
        disc = getattr(self.adapter, "discover_schema", None)
        if not callable(disc):
            return {"ok": True, "storageMode": "connector_fallback", "candidateModels": [], "recommendedModel": None}
        return disc()

    def validate_mapping(self, config: Mapping[str, Any]) -> Dict[str, Any]:
        fn = getattr(self.adapter, "validate_mapping", None)
        if not callable(fn):
            raise GrowAImasterConfigError("Connected adapter does not implement native validate_mapping().")
        return fn(dict(config))

    def create_draft(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        draft = dict(payload)
        draft["status"] = "draft"
        return self.publisher.create_article(draft)

    def publish_article(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        return self.publisher.publish_article(payload)

    def update_article(self, external_article_id: str, patch: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
        return self.publisher.update_article(external_article_id, patch)

    def get_article_status(self, external_article_id: str) -> Optional[Dict[str, Any]]:
        return self.publisher.get_status(external_article_id)

    def delete_article(self, external_article_id: str) -> bool:
        return self.publisher.delete_article(external_article_id)

    def verify_public_url(
        self,
        external_article_id: str,
        *,
        allow_private_in_tests: bool = False,
        custom_fetcher: Optional[Callable[[str], Tuple[int, str]]] = None,
    ) -> Dict[str, Any]:
        return self.publisher.verify_published_url(
            external_article_id,
            allow_private_in_tests=allow_private_in_tests,
            custom_fetcher=custom_fetcher,
        )

    def list_published_articles(self) -> List[Dict[str, Any]]:
        fn = getattr(self.adapter, "list_public_articles", None)
        return fn() if callable(fn) else []

    def get_published_article_by_slug(self, slug: str) -> Optional[Dict[str, Any]]:
        fn = getattr(self.adapter, "get_public_article_by_slug", None)
        return fn(slug) if callable(fn) else None

    def sign_request(
        self,
        method: str,
        path: str,
        *,
        raw_body: bytes | str = b"",
        idempotency_key: str = "",
        timestamp_sec: Optional[int] = None,
        nonce: Optional[str] = None,
    ) -> Dict[str, str]:
        return self.authenticator.sign(
            method,
            path,
            raw_body=raw_body,
            idempotency_key=idempotency_key,
            timestamp_sec=timestamp_sec,
            nonce=nonce,
        )

    def verify_request(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes | str = b"",
        *,
        protocol: str = "https",
        now_sec: Optional[int] = None,
    ) -> Dict[str, str]:
        return self.authenticator.verify(
            method,
            path,
            headers,
            raw_body,
            protocol=protocol,
            now_sec=now_sec,
        )

    def dispatch(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes | str = b"",
        *,
        protocol: str = "https",
    ) -> Tuple[int, Dict[str, str], Union[Dict[str, Any], bytes]]:
        return self.router.handle_http(method, path, headers, raw_body, protocol=protocol)

    def register(self, app: Any) -> Any:
        """Mount Protocol v1 routes onto a FastAPI or Flask application instance."""
        return register_growaimaster(app, self.router)


GrowWithAiClient = GrowAImasterClient

__all__ = [
    "GrowAImasterClient",
    "GrowAImasterConfigError",
    "GrowWithAiClient",
]
