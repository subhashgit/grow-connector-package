# `growwithai-website-connector` (Python, FastAPI & Django SDK)

Official Python SDK for **GrowWithAI Website Publishing Protocol v1** (`/api/growwithai/v1`).

Includes:
- Canonical HMAC-SHA256 verification with dual-key rotation grace window and persistent replay nonce guards
- Strict HTML sanitization & SSRF-safe featured image validation/download
- SQLite (`SqliteConnectorStore`), Django ORM (`DjangoOrmAdapter`), and SQLAlchemy adapters
- FastAPI router (`create_fastapi_router`) and Django view/URL factories (`create_django_urlpatterns`)
