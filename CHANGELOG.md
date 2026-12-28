# Changelog

All notable changes to the **GrowWithAI Universal Website Connector SDK Ecosystem** are documented here.

## [1.0.0] - 2026-12-28

### Added
- **Protocol v1 (`@growwithai/website-connector-protocol`):**
  - Canonical HMAC-SHA256 signing specification (`/api/growwithai/v1`), SHA-256 request content digest verification, 300s timestamp skew check, atomic nonce replay prevention, and idempotent article delivery (`2026-01` schema).
  - Cross-language cryptographic vector fixture (`vectors/protocol-v1-vectors.json`) validated across TypeScript, PHP, and Python.
- **Node.js / TypeScript Core & Framework SDK (`@growwithai/website-connector-core`, `@growwithai/website-connector`):**
  - Built-in framework adapters for Next.js App Router (`createNextAppRouterHandler`), Express (`createExpressMiddleware`), and Node HTTP (`createNodeHttpHandler`).
  - Dual ESM + CJS builds with `.d.ts` type definitions.
  - Persistent `NodeSqliteConnectorStore` (`node:sqlite`), `createPgPoolConnectorStore`, `createPrismaConnectorAdapter`, HTML/CSS sanitizer, SSRF-safe featured image downloader, dual-key rotation grace window, and HTTP `202` async operation support.
- **Conformance Suite (`@growwithai/website-connector-testing`):**
  - Live HTTP protocol compliance runner (`runProtocolConformanceSuite`) covering auth, tampering, replay, XSS stripping, image download, `PATCH` update, idempotency, and dual-key rotation.
- **PHP & Laravel SDK (`growwithai/website-connector`):**
  - `ConnectorRouter`, `CanonicalSigner`, `HtmlSanitizer`, `MediaDownloader`, `PdoConnectorStore`, `LaravelEloquentAdapter`, service provider, middleware, controller, routes, config, and database migration.
- **Python SDK (`growwithai-website-connector`):**
  - `ConnectorRouter`, `ConnectorCredentials.from_env()`, `SqliteConnectorStore`, `CustomCallbackAdapter`, `create_fastapi_router`, and `create_django_urlpatterns`.
- **Six Reference Framework Examples (`examples/`):**
  - Runnable examples for `nextjs`, `express`, `laravel`, `php`, `fastapi`, and `django`.
