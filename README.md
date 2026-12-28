# GrowWithAI Universal Website Connector SDK

Official multi-language SDKs, protocol specification, conformance testing harness, and framework reference applications implementing **GrowWithAI Website Publishing Protocol v1** (`/api/growwithai/v1`).

## Packages

| Package | Directory | Ecosystem | Version | Purpose |
|---|---|---|---|---|
| `@growwithai/website-connector` | `packages/website-connector-node/` | npm (Node/TS) | `1.0.0` | Next.js App Router, Express, and Node HTTP handlers |
| `@growwithai/website-connector-core` | `packages/website-connector-core/` | npm (Node/TS) | `1.0.0` | Router, canonical HMAC verifier/signer, HTML sanitizer, SSRF-safe media downloader, SQLite/Prisma/PG adapters |
| `@growwithai/website-connector-protocol` | `packages/website-connector-protocol/` | npm (Node/TS) | `1.0.0` | Zod schemas, Protocol v1 constants, and shared cryptographic test vectors |
| `@growwithai/website-connector-testing` | `packages/website-connector-testing/` | npm (Node/TS) | `1.0.0` | Live HTTP Protocol v1 security, idempotency, XSS, image, and key-rotation conformance suite |
| `growwithai/website-connector` | `packages/website-connector-php/` | Composer / PHP | `1.0.0` | Generic PHP 8.1+ router, PDO SQLite adapter, and Laravel provider/middleware/Eloquent adapter |
| `growwithai-website-connector` | `packages/website-connector-python/` | Python | `1.0.0` | Core router, SQLite/callback adapters, FastAPI `APIRouter`, and Django URL patterns |

## Reference Examples

- [examples/nextjs](examples/nextjs) — Next.js App Router + `createNextAppRouterHandler` + SQLite
- [examples/express](examples/express) — Express + `createExpressMiddleware` + SQLite (supports HTTP `202` async mode)
- [examples/laravel](examples/laravel) — Laravel structure + `LaravelEloquentAdapter` + PDO SQLite
- [examples/php](examples/php) — Generic PHP 8.1+ + `PdoConnectorStore` + `ConnectorRouter`
- [examples/fastapi](examples/fastapi) — FastAPI + `create_fastapi_router` + `SqliteConnectorStore`
- [examples/django](examples/django) — Django + `create_django_urlpatterns` + `SqliteConnectorStore`

## Installation

> **Note:** Until packages are published to public registries (npm, Packagist, PyPI), install directly from a checkout of this repository using pnpm/Composer/pip paths as shown below.

### Node.js / Next.js / Express
```bash
# Once published on npm:
npm install @growwithai/website-connector

# From this repository checkout:
pnpm install
pnpm build
```

### PHP / Laravel
```bash
# Once published on Packagist:
composer require growwithai/website-connector

# From this repository checkout (using Composer path repository):
composer install --working-dir=packages/website-connector-php
```

### Python / FastAPI / Django
```bash
# Once published on PyPI:
pip install "growwithai-website-connector[fastapi]"
pip install "growwithai-website-connector[django]"

# From this repository checkout:
pip install ./packages/website-connector-python
```

## Quick Start (Next.js App Router)

```ts
// app/api/growwithai/v1/[[...slug]]/route.ts
import {
  createNextAppRouterHandler,
  createNodeSqliteConnectorStore,
  loadConnectorCredentialsFromEnv,
} from "@growwithai/website-connector";

const store = createNodeSqliteConnectorStore({
  dbPath: process.env.GWA_SQLITE_PATH || "./data/growwithai-blog.db",
  siteUrl: process.env.SITE_URL || "https://yourwebsite.com",
  blogBasePath: "/blog",
});

export const { GET, POST, PATCH } = createNextAppRouterHandler({
  credentials: loadConnectorCredentialsFromEnv(),
  adapter: store,
  nonceStore: store,
  idempotencyStore: store,
  operationStore: store,
  framework: "nextjs",
  requireHttps: process.env.NODE_ENV === "production",
});
```

## Documentation & Specifications

- [Protocol v1 Specification](docs/PROTOCOL_V1_SPEC.md)
- [Framework & Database Installation Guide](docs/INSTALLATION.md)
- [Changelog](CHANGELOG.md)

## Running Tests

```bash
# Build TS packages and run Node/Protocol conformance tests
pnpm install
pnpm build
pnpm test

# Run PHP connector tests against shared protocol vectors
composer install --working-dir=packages/website-connector-php
pnpm test:php

# Run Python connector tests against shared protocol vectors
pnpm test:python
```

## License

MIT — see [LICENSE](LICENSE).
