# Changelog

All notable changes to **`growaimaster-website-connector`** (`growaimaster_connector`) are documented in this file.

The format adheres to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-29

### Added
- Initial public PyPI release of `growaimaster-website-connector` (`import growaimaster_connector`).
- Structured SDK modules: `auth`, `client` (`GrowAImasterClient`), `protocol`, `publishing` (`ContentPublisher`, `verify_public_url`), `health` (`doctor_report`, `build_health_payload`), `signer`, `router`, `adapters`, `native_schema`, `integrations`, `media`, `sanitize`, and `cli`.
- HMAC-SHA256 canonical request signing (`X-GWA-*`), 300s timestamp window, persistent replay protection (`gwa_nonces`), idempotency caching (`gwa_idempotency`), and zero-downtime secondary key rotation.
- Zero-boilerplate integrations for FastAPI (`register_growaimaster`), Flask (`register_growaimaster`), Django (`create_django_urlpatterns`), and custom Python WSGI/HTTP apps.
- Native database schema discovery & field/relationship mapping (`SqliteNativeBlogAdapter`, `SqlAlchemyNativeBlogAdapter`, `DjangoOrmNativeBlogAdapter`, `MongoNativeBlogAdapter`).
- SSRF-hardened featured image downloads, public URL / soft-404 verification, and XSS HTML sanitization.
- Full backward compatibility for legacy `growwithai_connector` imports, `GROWWITHAI_*` environment variables, and `/api/growwithai/v1/*` routes.
